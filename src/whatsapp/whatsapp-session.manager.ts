import {
  ConflictException,
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnModuleDestroy,
} from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Client, Message, RemoteAuth } from 'whatsapp-web.js';
import * as QRCode from 'qrcode';
import * as path from 'path';
import * as fs from 'fs';
import { PrismaService } from '../prisma/prisma.service';
import { SupabaseService } from '../supabase/supabase.service';
import {
  StorageRemoteAuthStore,
  waSessionObjectPath,
} from './storage-remote-auth.store';

export type SessionStatus =
  | 'idle'
  | 'initializing'
  | 'qr_ready'
  | 'authenticated'
  | 'ready'
  | 'disconnected'
  | 'error';

interface SessionState {
  client: Client;
  status: SessionStatus;
  qrDataUrl?: string;
  phoneNumber?: string;
  lastError?: string;
  initializeTimeout?: NodeJS.Timeout;
  readyTimeout?: NodeJS.Timeout;
}

/**
 * tenantId sentinel de la sesión de la plataforma (el número de Lynko). Vive
 * aquí, y no en platform-messaging, para que el manager pueda priorizarla al
 * restaurar sin importar hacia arriba (platform-messaging ya depende de este
 * módulo; al revés sería un ciclo).
 */
export const PLATFORM_SESSION_TENANT_ID = '__platform__';

/**
 * Un mensaje que pasó por una sesión, entrante o saliente.
 *
 * Se publica por `EventEmitter2` y no se atiende aquí: este manager es el motor
 * de sesión y debe poder seguir existiendo sin agente. Quien quiera responder
 * se suscribe, y decide por sí mismo si esa sesión le incumbe —la de la
 * plataforma o la de un tenant, que son mundos distintos—.
 */
export interface WhatsAppMessageEvent {
  tenantId: string;
  branchId: string;
  /** Chat de la conversación: siempre el del interlocutor, no el nuestro. */
  chatId: string;
  /**
   * Celular del interlocutor, en dígitos, cuando se pudo resolver.
   *
   * No sale siempre del `chatId`: WhatsApp ya entrega muchas conversaciones con
   * un identificador oculto (`…@lid`) cuyo número NO es el teléfono. Ahí hay
   * que preguntárselo a la librería, y por eso este campo existe en vez de
   * dejar que cada consumidor parta el `chatId` por su cuenta y se equivoque.
   */
  phone: string | null;
  body: string;
  /** Salió de nuestra cuenta (incluido lo escrito a mano desde el celular). */
  fromMe: boolean;
  /** 'chat', 'image', 'audio'… Solo se sabe responder texto. */
  type: string;
  /** Id del mensaje en WhatsApp, para no procesar dos veces el mismo. */
  messageId?: string;
  hasMedia?: boolean;
  /**
   * Descarga el adjunto (imagen, PDF…) en base64. Solo existe si el mensaje
   * trae uno. Es una función y no el archivo para que nadie pague la descarga
   * de cada foto que pasa por la sesión, solo quien de verdad la necesita.
   */
  downloadMedia?: () => Promise<{
    mimetype: string;
    data: string;
    filename?: string | null;
  } | null>;
}

const sessionKey = (tenantId: string, branchId: string) => `${tenantId}:${branchId}`;

const safeClientId = (tenantId: string, branchId: string) =>
  `${tenantId}_${branchId}`.replace(/[^a-zA-Z0-9_-]/g, '_');

@Injectable()
export class WhatsAppSessionManager
  implements OnModuleDestroy, OnApplicationBootstrap
{
  private readonly logger = new Logger(WhatsAppSessionManager.name);
  private readonly sessions = new Map<string, SessionState>();
  private readonly dataPath = process.env.WA_SESSION_DIR
    ? path.resolve(process.env.WA_SESSION_DIR)
    : path.resolve(process.cwd(), '.wa-sessions');
  // Versión de WhatsApp Web servida al Chromium. Ver el comentario del `Client`
  // en pair(): es la causa número uno de "Execution context was destroyed".
  private readonly webVersion =
    process.env.WA_WEB_VERSION ?? '2.3000.1054966512-alpha';
  private readonly pairTimeoutMs = Number(process.env.WA_PAIR_TIMEOUT_MS ?? 60000);
  private readonly readyTimeoutMs = Number(process.env.WA_READY_TIMEOUT_MS ?? 120000);
  private readonly maxActiveSessions = Number(process.env.WA_MAX_ACTIVE_SESSIONS ?? 2);
  // Respaldo periódico de la sesión a Storage (RemoteAuth). Mínimo permitido: 60s.
  private readonly backupSyncIntervalMs = Math.max(
    60000,
    Number(process.env.WA_BACKUP_SYNC_MS ?? 1800000),
  );
  // Restaurar la sesión al arrancar descarga ~30MB del bucket. En dev, con
  // hot-reload, eso se repite en cada guardado y quema la cuota de egress del
  // proyecto, así que por defecto solo se restaura en producción.
  private readonly restoreOnBoot =
    process.env.WA_RESTORE_ON_BOOT !== undefined
      ? process.env.WA_RESTORE_ON_BOOT === 'true'
      : process.env.NODE_ENV === 'production';
  // En un deploy la plataforma mantiene vivo el contenedor viejo hasta que el
  // nuevo pasa el healthcheck. Si restauramos de inmediato, los dos abren
  // WhatsApp Web con las mismas credenciales y uno se lleva un CONFLICT.
  // Esperar un poco deja que el viejo reciba su SIGTERM y se vaya.
  private readonly restoreDelayMs = Number(
    process.env.WA_RESTORE_DELAY_MS ?? 25000,
  );
  // Tope para el respaldo final al apagar: comprimir ~30MB y subirlos toma
  // tiempo, y la plataforma no espera para siempre entre SIGTERM y SIGKILL.
  private readonly shutdownBackupTimeoutMs = Number(
    process.env.WA_SHUTDOWN_BACKUP_TIMEOUT_MS ?? 15000,
  );

  constructor(
    private readonly events: EventEmitter2,
    private readonly prisma: PrismaService,
    private readonly supabase: SupabaseService,
  ) {}

  // Reconecta al arrancar las sesiones ya guardadas (sin QR). Así WhatsApp
  // sigue conectado tras redeploys/reinicios, en cualquier ambiente.
  //
  // Sin `await`: Nest no termina de levantar el servidor HTTP hasta que este
  // hook resuelva, y la restauración ahora espera a que el contenedor anterior
  // muera. Bloquear ahí dejaría el healthcheck sin responder.
  onApplicationBootstrap() {
    if (!this.restoreOnBoot) {
      this.logger.log(
        'Restore-on-boot de WhatsApp desactivado (WA_RESTORE_ON_BOOT=false o entorno no productivo)',
      );
      return;
    }
    void this.restoreSavedSessions();
  }

  private async restoreSavedSessions() {
    try {
      const all = await this.prisma.whatsappSession.findMany({
        where: { storagePath: { not: null } },
        select: { tenantId: true, branchId: true },
        orderBy: { updatedAt: 'desc' },
      });
      // La sesión de la PLATAFORMA (el número de Lynko) va primero: ordenar solo
      // por `updatedAt` hacía que las sesiones de tenants ocuparan los cupos y
      // el backoffice se quedara sin poder emparejar, con un 409 al conectar.
      //
      // Se ordena ANTES de recortar a los cupos. Recortando primero en la base,
      // la de plataforma quedaba fuera en cuanto había N sesiones de tenants
      // más recientes, y el orden de después ya no la podía rescatar.
      const saved = all
        .sort((a, b) =>
          a.tenantId === PLATFORM_SESSION_TENANT_ID
            ? -1
            : b.tenantId === PLATFORM_SESSION_TENANT_ID
              ? 1
              : 0,
        )
        .slice(0, this.maxActiveSessions);
      if (all.length > saved.length) {
        this.logger.warn(
          `Hay ${all.length} sesiones guardadas y solo ${this.maxActiveSessions} cupos (WA_MAX_ACTIVE_SESSIONS): ${all.length - saved.length} no se restauran`,
        );
      }
      if (saved.length > 0 && this.restoreDelayMs > 0) {
        this.logger.log(
          `Esperando ${this.restoreDelayMs}ms antes de restaurar sesiones de WhatsApp (deja morir al contenedor anterior)`,
        );
        await new Promise((r) => setTimeout(r, this.restoreDelayMs));
      }
      for (const s of saved) {
        this.logger.log(
          `Restaurando sesión WhatsApp guardada: ${s.tenantId}/${s.branchId}`,
        );
        await this.pair(s.tenantId, s.branchId, { restoring: true }).catch((err) =>
          this.logger.warn(
            `No se pudo restaurar ${s.tenantId}/${s.branchId}: ${(err as Error).message}`,
          ),
        );
      }
    } catch (err) {
      this.logger.warn(
        `Restore-on-boot de WhatsApp falló: ${(err as Error).message}`,
      );
    }
  }

  async onModuleDestroy() {
    for (const [key, state] of this.sessions) {
      // Respaldo final ANTES de matar el navegador. RemoteAuth solo sube el
      // perfil cada `backupSyncIntervalMs`, así que sin esto un deploy se lleva
      // todo lo ocurrido desde el último ciclo y el arranque siguiente restaura
      // un perfil viejo (o ninguno, si la sesión se emparejó hace minutos).
      if (state.status === 'ready') {
        await this.backupNow(key, state);
      }
      try {
        await state.client.destroy();
      } catch (err) {
        this.logger.warn(`Failed to destroy client ${key}: ${(err as Error).message}`);
      }
    }
  }

  /**
   * Fuerza un respaldo de la sesión a Storage, con tope de tiempo.
   *
   * `storeRemoteSession()` no está en los tipos públicos de whatsapp-web.js
   * pero es la API de RemoteAuth que usa su propio `setInterval`; se llama por
   * la misma puerta. Si falla o se demora, se sigue apagando: es mejor un
   * respaldo de hace unos minutos que un contenedor colgado.
   */
  private async backupNow(key: string, state: SessionState) {
    const strategy = (
      state.client as unknown as {
        authStrategy?: { storeRemoteSession?: () => Promise<void> };
      }
    ).authStrategy;
    if (typeof strategy?.storeRemoteSession !== 'function') return;
    try {
      await Promise.race([
        strategy.storeRemoteSession(),
        new Promise((_, reject) =>
          setTimeout(
            () => reject(new Error('timeout')),
            this.shutdownBackupTimeoutMs,
          ),
        ),
      ]);
      this.logger.log(`Respaldo final de la sesión ${key} completado`);
    } catch (err) {
      this.logger.warn(
        `Respaldo final de la sesión ${key} falló: ${(err as Error).message}`,
      );
    }
  }

  /**
   * Cupos de sesión. Cada sesión levanta un Chromium (~400 MB), por eso hay
   * tope. Se expone para que la consola pueda explicar por qué no puede
   * emparejar en vez de dejar al usuario mirando un botón que no hace nada.
   */
  getCapacity(): { active: number; max: number } {
    return { active: this.sessions.size, max: this.maxActiveSessions };
  }

  getStatus(tenantId: string, branchId: string) {
    const state = this.sessions.get(sessionKey(tenantId, branchId));
    if (!state) return { status: 'idle' as SessionStatus };
    return {
      status: state.status,
      qr: state.qrDataUrl,
      phoneNumber: state.phoneNumber,
      error: state.lastError,
    };
  }

  getDiagnostics(tenantId: string, branchId: string) {
    const key = sessionKey(tenantId, branchId);
    const sessionDir = this.getSessionDir(tenantId, branchId);
    let dataPathWritable = false;
    try {
      fs.mkdirSync(this.dataPath, { recursive: true });
      fs.accessSync(this.dataPath, fs.constants.W_OK);
      dataPathWritable = true;
    } catch (err) {
      this.logger.warn(`WA session directory is not writable: ${(err as Error).message}`);
    }

    return {
      tenantId,
      branchId,
      key,
      status: this.getStatus(tenantId, branchId),
      activeInMemory: this.sessions.has(key),
      dataPath: this.dataPath,
      dataPathExists: fs.existsSync(this.dataPath),
      dataPathWritable,
      sessionDir,
      sessionDirExists: fs.existsSync(sessionDir),
      webVersion: this.webVersion,
      chromiumExecutablePath: process.env.PUPPETEER_EXECUTABLE_PATH,
      headless: (process.env.WA_PUPPETEER_HEADLESS ?? 'true') !== 'false',
      pairTimeoutMs: this.pairTimeoutMs,
      readyTimeoutMs: this.readyTimeoutMs,
      maxActiveSessions: this.maxActiveSessions,
      activeSessions: this.sessions.size,
      memory: process.memoryUsage(),
    };
  }

  async isReady(tenantId: string, branchId: string): Promise<boolean> {
    return this.sessions.get(sessionKey(tenantId, branchId))?.status === 'ready';
  }

  getClient(tenantId: string, branchId: string): Client | undefined {
    return this.sessions.get(sessionKey(tenantId, branchId))?.client;
  }

  /**
   * `restoring`: la llamada viene del arranque, no de una persona frente a la
   * pantalla. Si en ese caso WhatsApp pide QR, el respaldo ya no sirve y nadie
   * lo va a escanear; ver el handler de `qr`.
   */
  async pair(
    tenantId: string,
    branchId: string,
    options: { restoring?: boolean } = {},
  ): Promise<{ status: SessionStatus }> {
    const key = sessionKey(tenantId, branchId);
    const existing = this.sessions.get(key);
    if (
      existing &&
      ['initializing', 'qr_ready', 'authenticated', 'ready'].includes(existing.status)
    ) {
      return { status: existing.status };
    }

    if (existing) {
      await this.destroyClient(key, existing);
    }

    if (this.sessions.size >= this.maxActiveSessions) {
      throw new ConflictException(
        `WhatsApp pairing is already active for another tenant/branch. Max active sessions: ${this.maxActiveSessions}`,
      );
    }

    fs.mkdirSync(this.dataPath, { recursive: true });

    const headless = (process.env.WA_PUPPETEER_HEADLESS ?? 'true') !== 'false';
    const clientId = safeClientId(tenantId, branchId);
    const client = new Client({
      // WhatsApp publica versiones nuevas de WhatsApp Web que rompen la
      // inyección de whatsapp-web.js (síntoma: "Execution context was
      // destroyed" en initialize()). Por defecto la librería no fija ninguna
      // —su webVersion default no está en el cache local— y acaba usando la
      // última en vivo. Fijamos una versión conocida buena, servida desde el
      // archivo remoto para que funcione igual en local y en prod sin depender
      // de .wwebjs_cache. Si WhatsApp la retira (expiran ~2 meses), basta con
      // mover WA_WEB_VERSION a otra sin redeploy de código.
      //
      // Fijada el 17-nov-2026; caduca el 17-ene-2027 (la anterior caducó el 11-nov-2026
      // y dejó la sesión en "authenticated" sin llegar a "ready"). Las vigentes y su fecha
      // de caducidad están en versions.json del mismo repo: cuando esta expire,
      // copia el `currentVersion` de ahí a WA_WEB_VERSION. El valor en uso se
      // expone en /whatsapp/session/diagnostics para no tener que adivinarlo.
      webVersion: this.webVersion,
      webVersionCache: {
        type: 'remote',
        remotePath:
          process.env.WA_WEB_VERSION_PATH ??
          'https://raw.githubusercontent.com/wppconnect-team/wa-version/main/html/{version}.html',
      },
      // Durante un deploy los dos contenedores se solapan unos segundos y
      // WhatsApp le manda CONFLICT al que pierde la carrera. Con esto el
      // cliente reclama la sesión en vez de rendirse, y —más importante—
      // whatsapp-web.js mete CONFLICT en su lista de estados aceptados, así que
      // deja de tratarlo como una desconexión que hay que limpiar.
      takeoverOnConflict: true,
      takeoverTimeoutMs: Number(process.env.WA_TAKEOVER_TIMEOUT_MS ?? 10000),
      // Sesión persistida en Storage (sobrevive redeploys, igual en local/prod).
      authStrategy: new RemoteAuth({
        clientId,
        dataPath: this.dataPath,
        backupSyncIntervalMs: this.backupSyncIntervalMs,
        store: new StorageRemoteAuthStore(
          this.prisma,
          this.supabase,
          clientId,
          tenantId,
          branchId,
        ),
      }),
      puppeteer: {
        headless,
        executablePath: process.env.PUPPETEER_EXECUTABLE_PATH,
        timeout: Number(process.env.WA_PUPPETEER_TIMEOUT_MS ?? 60000),
        args: [
          '--no-sandbox',
          '--disable-setuid-sandbox',
          '--disable-dev-shm-usage',
          '--disable-accelerated-2d-canvas',
          '--disable-gpu',
          '--disable-extensions',
          '--disable-background-networking',
          '--disable-default-apps',
          '--disable-sync',
          '--no-first-run',
          '--no-zygote',
          '--renderer-process-limit=1',
          '--disable-features=Translate,BackForwardCache,AcceptCHFrame,MediaRouter,OptimizationHints,site-per-process',
        ],
      },
    });

    const state: SessionState = { client, status: 'initializing' };
    this.sessions.set(key, state);
    this.logger.log(
      `[wa-lifecycle] init ${key} (${options.restoring ? 'restore' : 'pair'})`,
    );
    this.emit(tenantId, branchId, state);

    state.initializeTimeout = setTimeout(() => {
      if (state.status !== 'initializing') return;
      this.logger.warn(`Pairing timed out for ${key} after ${this.pairTimeoutMs}ms`);
      state.status = 'error';
      state.lastError =
        'WhatsApp pairing timed out before a QR code was emitted. Check Chromium/Render logs and retry.';
      this.emit(tenantId, branchId, state);
      void this.destroyClient(key, state, { remove: false });
    }, this.pairTimeoutMs);

    client.on('loading_screen', (percent, message) => {
      this.logger.debug(`WhatsApp loading ${key}: ${percent}% ${message}`);
    });

    client.on('change_state', (status) => {
      // CONFLICT, UNPAIRED, etc. llegan aquí antes que `disconnected`; en log
      // normal porque son justo los estados que explican una reconexión.
      this.logger.log(`[wa-lifecycle] change_state ${key}: ${status}`);
    });

    client.on('qr', async (qr) => {
      // En un restore nadie está mirando la pantalla: un QR ahí significa que
      // el respaldo fue rechazado. Dejarlo vivo ocupaba un cupo y un Chromium
      // (~400 MB) indefinidamente —el timeout de pareo solo cubre
      // `initializing`— y con WA_MAX_ACTIVE_SESSIONS=1 bloqueaba cualquier
      // emparejamiento. Se cierra y se avisa; el respaldo NO se borra (puede
      // ser un rechazo transitorio) y la UI pedirá emparejar de nuevo.
      if (options.restoring && state.status === 'initializing') {
        this.clearInitializeTimeout(state);
        this.logger.warn(
          `[wa-lifecycle] restore_needs_qr ${key}: el respaldo no se aceptó; se cierra el cliente sin mostrar QR`,
        );
        state.status = 'error';
        state.lastError =
          'La sesión guardada ya no es válida. Vuelve a emparejar escaneando el QR.';
        this.emit(tenantId, branchId, state);
        void this.destroyClient(key, state, { remove: true });
        return;
      }
      try {
        this.clearInitializeTimeout(state);
        state.qrDataUrl = await QRCode.toDataURL(qr);
        state.status = 'qr_ready';
        this.emit(tenantId, branchId, state);
      } catch (err) {
        this.clearInitializeTimeout(state);
        state.status = 'error';
        state.lastError = (err as Error).message;
        this.emit(tenantId, branchId, state);
      }
    });

    client.on('authenticated', () => {
      this.clearInitializeTimeout(state);
      this.startReadyTimeout(key, tenantId, branchId, state);
      state.status = 'authenticated';
      state.qrDataUrl = undefined;
      this.emit(tenantId, branchId, state);
    });

    client.on('ready', () => {
      this.clearTimeouts(state);
      state.status = 'ready';
      state.phoneNumber = client.info?.wid?.user;
      this.logger.log(
        `[wa-lifecycle] ready ${key} (${options.restoring ? 'restore' : 'pair'})`,
      );
      this.emit(tenantId, branchId, state);
      // Guarda el número (best-effort). Va como upsert y no como update porque
      // en el PRIMER emparejamiento la fila todavía no existe: la crea el store
      // en su primer backup, que RemoteAuth dispara 60s DESPUÉS de `ready`. Con
      // un update el número se perdía en silencio y la consola mostraba la
      // sesión conectada sin saber de qué número era.
      if (state.phoneNumber) {
        this.prisma.whatsappSession
          .upsert({
            where: { clientId },
            create: {
              clientId,
              tenantId,
              branchId,
              phoneNumber: state.phoneNumber,
            },
            update: { phoneNumber: state.phoneNumber },
          })
          .catch(() => undefined);
      }
    });

    // `message_create` y no `message`: el primero incluye TAMBIÉN lo que sale de
    // nuestra cuenta, incluido lo que alguien escribe a mano desde el celular.
    // Esa es la señal que necesita el agente para callarse cuando una persona
    // toma el chat; con `message` no habría forma de enterarse.
    client.on('message_create', (message: Message) => {
      void this.publishMessage(tenantId, branchId, key, client, message);
    });

    client.on('remote_session_saved', () => {
      this.logger.debug(`WhatsApp session persisted to Storage for ${key}`);
    });

    client.on('auth_failure', (msg) => {
      this.logger.warn(`[wa-lifecycle] auth_failure ${key}: ${msg}`);
      this.clearTimeouts(state);
      state.status = 'error';
      state.lastError = msg;
      this.emit(tenantId, branchId, state);
    });

    client.on('disconnected', (reason) => {
      // Línea fija y buscable: es la métrica para saber si la sesión es estable
      // (cuántas desconexiones por día y por qué motivo).
      this.logger.warn(`[wa-lifecycle] disconnected ${key}: ${String(reason)}`);
      this.clearTimeouts(state);
      state.status = 'disconnected';
      state.lastError = String(reason);
      this.emit(tenantId, branchId, state);

      // Si el usuario desvinculó el dispositivo DESDE EL CELULAR (logout/unpaired),
      // la sesión murió: se limpia la persistencia en DB para no intentar
      // reconectarla al arrancar y para que la UI pida un QR nuevo.
      //
      // CONFLICT NO va en esta lista: significa "otro cliente tomó la sesión",
      // y en cada deploy ese otro cliente somos nosotros mismos —el contenedor
      // nuevo restaurando mientras el viejo aún respira—. Tratarlo como
      // terminal borraba el respaldo en cada despliegue y obligaba a escanear
      // el QR otra vez. La sesión sigue siendo válida; solo la perdió ESTE
      // proceso.
      const terminal = ['LOGOUT', 'UNPAIRED', 'UNPAIRED_IDLE'];
      const isTerminal = terminal.includes(String(reason).toUpperCase());
      void this.destroyClient(key, state, { remove: true }).then(() => {
        if (isTerminal) {
          void this.purgePersistedSession(clientId);
          for (const dir of this.localSessionDirs(clientId)) {
            if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
          }
          this.events.emit('wa.status', { tenantId, branchId, status: 'idle' });
        }
      });
    });

    setImmediate(() => {
      client.initialize().catch((err) => {
        this.clearTimeouts(state);
        this.logger.error(`initialize() failed for ${key}: ${(err as Error).message}`);
        state.status = 'error';
        state.lastError = (err as Error).message;
        this.emit(tenantId, branchId, state);
        // Sin esto el Chromium queda vivo: se fuga ~400 MB por intento fallido
        // y el perfil sigue bloqueado, así que el reintento también falla.
        void this.destroyClient(key, state, { remove: false });
      });
    });

    return { status: state.status };
  }

  /**
   * Cierra los clientes en memoria de un negocio que se va a borrar. A propósito
   * no toca Storage ni hace logout: la fila de whatsapp_sessions se va con el
   * negocio, y desde local el bucket es el de producción.
   */
  async releaseTenant(tenantId: string): Promise<void> {
    for (const [key, state] of [...this.sessions]) {
      if (key.startsWith(`${tenantId}:`)) await this.destroyClient(key, state);
    }
  }

  async disconnect(tenantId: string, branchId: string): Promise<void> {
    const key = sessionKey(tenantId, branchId);
    const state = this.sessions.get(key);
    if (state) {
      await this.destroyClient(key, state, { logout: true });
    }

    // Borra la sesión persistida (idempotente) + carpetas temporales locales.
    const clientId = safeClientId(tenantId, branchId);
    await this.purgePersistedSession(clientId);
    for (const dir of this.localSessionDirs(clientId)) {
      if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
    }
    this.events.emit('wa.status', { tenantId, branchId, status: 'idle' });
  }

  // Elimina la sesión persistida: el zip en el bucket privado + la fila índice.
  // Idempotente: se llama en desvinculaciones y en logout desde el celular.
  private async purgePersistedSession(clientId: string) {
    await this.supabase
      .deletePrivateFile(waSessionObjectPath(clientId))
      .catch((err: Error) =>
        this.logger.warn(
          `No se pudo borrar el zip de sesión de ${clientId}: ${err.message}`,
        ),
      );
    await this.prisma.whatsappSession
      .delete({ where: { clientId } })
      .catch(() => undefined);
  }

  // Carpetas de trabajo locales de RemoteAuth (efímeras; la fuente real es Storage).
  private localSessionDirs(clientId: string): string[] {
    return [
      path.join(this.dataPath, `RemoteAuth-${clientId}`),
      path.join(this.dataPath, `wwebjs_temp_session_${clientId}`),
    ];
  }

  private getSessionDir(tenantId: string, branchId: string) {
    return path.join(this.dataPath, `RemoteAuth-${safeClientId(tenantId, branchId)}`);
  }

  /**
   * Publica un mensaje que pasó por la sesión, con el teléfono ya resuelto.
   *
   * El `chatId` no siempre contiene el número. WhatsApp está migrando las
   * conversaciones a identificadores ocultos (`123…@lid`), donde esos dígitos
   * NO son un celular: partir el chatId daría un número inventado, y quien lo
   * use para identificar a alguien se equivocaría en silencio. Cuando el id es
   * un LID se le pregunta a la librería por el teléfono real; si no se puede,
   * el campo va nulo y el consumidor decide qué hacer, que es mejor que un dato
   * falso.
   */
  private async publishMessage(
    tenantId: string,
    branchId: string,
    key: string,
    client: Client,
    message: Message,
  ): Promise<void> {
    try {
      const chatId = message.fromMe ? message.to : message.from;
      if (!chatId) return;
      this.events.emit('wa.message', {
        tenantId,
        branchId,
        chatId,
        phone: await this.phoneOfChat(client, chatId),
        body: typeof message.body === 'string' ? message.body : '',
        fromMe: !!message.fromMe,
        type: message.type ?? 'chat',
        messageId: message.id?._serialized,
        hasMedia: !!message.hasMedia,
        downloadMedia: message.hasMedia
          ? async () => {
              const media = await message.downloadMedia();
              return media
                ? {
                    mimetype: media.mimetype,
                    data: media.data,
                    filename: media.filename ?? null,
                  }
                : null;
            }
          : undefined,
      } satisfies WhatsAppMessageEvent);
    } catch (err) {
      // Un mensaje mal formado no puede tumbar la sesión.
      this.logger.warn(
        `No se pudo publicar un mensaje de ${key}: ${(err as Error).message}`,
      );
    }
  }

  private async phoneOfChat(
    client: Client,
    chatId: string,
  ): Promise<string | null> {
    if (chatId.endsWith('@c.us')) return chatId.split('@')[0] || null;
    if (!chatId.endsWith('@lid')) return null;
    try {
      // Existe desde whatsapp-web.js 1.34; si la versión instalada no la tiene,
      // el catch deja el teléfono en null y el mensaje se atiende igual.
      const [pair] = await client.getContactLidAndPhone([chatId]);
      return pair?.pn?.split('@')[0] || null;
    } catch (err) {
      this.logger.warn(
        `No se pudo resolver el teléfono de un LID: ${(err as Error).message}`,
      );
      return null;
    }
  }

  private emit(tenantId: string, branchId: string, state: SessionState) {
    this.events.emit('wa.status', {
      tenantId,
      branchId,
      status: state.status,
      qr: state.qrDataUrl,
      phoneNumber: state.phoneNumber,
      error: state.lastError,
    });
  }

  private clearInitializeTimeout(state: SessionState) {
    if (!state.initializeTimeout) return;
    clearTimeout(state.initializeTimeout);
    state.initializeTimeout = undefined;
  }

  private clearReadyTimeout(state: SessionState) {
    if (!state.readyTimeout) return;
    clearTimeout(state.readyTimeout);
    state.readyTimeout = undefined;
  }

  private clearTimeouts(state: SessionState) {
    this.clearInitializeTimeout(state);
    this.clearReadyTimeout(state);
  }

  private startReadyTimeout(
    key: string,
    tenantId: string,
    branchId: string,
    state: SessionState,
  ) {
    this.clearReadyTimeout(state);
    state.readyTimeout = setTimeout(() => {
      if (state.status !== 'authenticated') return;
      this.logger.warn(`Ready timed out for ${key} after ${this.readyTimeoutMs}ms`);
      state.status = 'error';
      state.lastError =
        'WhatsApp was authenticated but did not become ready before timeout. The browser was closed to avoid memory exhaustion.';
      this.emit(tenantId, branchId, state);
      void this.destroyClient(key, state, { remove: false });
    }, this.readyTimeoutMs);
  }

  private async destroyClient(
    key: string,
    state: SessionState,
    options: { logout?: boolean; remove?: boolean } = {},
  ) {
    const { logout = false, remove = true } = options;
    this.clearTimeouts(state);
    if (logout) {
      try {
        await state.client.logout();
      } catch (err) {
        this.logger.warn(`logout() failed for ${key}: ${(err as Error).message}`);
      }
    }
    try {
      await state.client.destroy();
    } catch (err) {
      this.logger.warn(`destroy() failed for ${key}: ${(err as Error).message}`);
    }
    if (remove) {
      this.sessions.delete(key);
    }
  }
}
