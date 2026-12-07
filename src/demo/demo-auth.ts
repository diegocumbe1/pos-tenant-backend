import { createHash } from 'crypto';
import { decodeJwt, jwtVerify, SignJWT } from 'jose';
import type { PrismaService } from '../prisma/prisma.service';

/**
 * Demo de la landing: cada visitante recibe un negocio sandbox propio que vence
 * a las 48 h (ver docs/PLAN_DEMO_REAL_POR_VERTICAL.md en el frontend).
 *
 * El dueño de una demo NO existe en Supabase Auth: el backend no puede firmar
 * tokens de Supabase (ES256 por JWKS), así que la demo usa un token propio,
 * HS256 con DEMO_JWT_SECRET y emisor `lynko-demo`. Ese token solo vale si el
 * usuario pertenece a un negocio demo que no ha vencido.
 */

export const DEMO_ISSUER = 'lynko-demo';
export const DEMO_AUDIENCE = 'authenticated';
export const DEMO_TTL_MS = 48 * 60 * 60 * 1000;

export const DEMO_TEMPLATES = [
  'restaurant',
  'agenda-services',
  'agenda-resources',
  'agenda-fitness',
  'retail',
] as const;
export type DemoTemplate = (typeof DEMO_TEMPLATES)[number];

export function isDemoTemplate(value: unknown): value is DemoTemplate {
  return typeof value === 'string' && (DEMO_TEMPLATES as readonly string[]).includes(value);
}

/**
 * Clave de los tokens de demo. Si no hay DEMO_JWT_SECRET, se deriva de
 * SUPABASE_JWT_SECRET (ya existe en todo despliegue): así la demo funciona sin
 * variables nuevas y nunca hay una clave escrita en el código. La derivación con
 * prefijo propio hace que un token de demo no sirva como token de Supabase.
 */
function demoSecretString(): string | null {
  const own = process.env.DEMO_JWT_SECRET;
  if (own && own.length >= 32) return own;
  const base = process.env.SUPABASE_JWT_SECRET;
  if (!base) return null;
  return createHash('sha256').update(`lynko-demo-sandbox:v1:${base}`).digest('hex');
}

function demoSecret(): Uint8Array {
  const secret = demoSecretString();
  if (!secret) throw new Error('Sin clave para la demo: falta DEMO_JWT_SECRET o SUPABASE_JWT_SECRET.');
  return new TextEncoder().encode(secret);
}

/**
 * ¿El sandbox de demo está encendido en este despliegue? Encendido por defecto;
 * DEMO_SANDBOX_ENABLED=false lo apaga.
 */
export function isDemoSandboxEnabled(): boolean {
  return process.env.DEMO_SANDBOX_ENABLED !== 'false' && demoSecretString() !== null;
}

/** Mira el emisor SIN verificar, solo para decidir con qué llave se verifica. */
export function isDemoToken(token: string): boolean {
  try {
    return decodeJwt(token).iss === DEMO_ISSUER;
  } catch {
    return false;
  }
}

export async function signDemoToken(userId: string, tenantId: string, expiresAt: Date): Promise<string> {
  return new SignJWT({ tenantId, demo: true })
    .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
    .setSubject(userId)
    .setIssuer(DEMO_ISSUER)
    .setAudience(DEMO_AUDIENCE)
    .setIssuedAt()
    .setExpirationTime(Math.floor(expiresAt.getTime() / 1000))
    .sign(demoSecret());
}

export async function verifyDemoToken(token: string): Promise<{ sub: string; tenantId: string }> {
  const { payload } = await jwtVerify(token, demoSecret(), {
    issuer: DEMO_ISSUER,
    audience: DEMO_AUDIENCE,
    algorithms: ['HS256'],
  });
  if (!payload.sub || typeof payload.tenantId !== 'string') {
    throw new Error('Token de demo incompleto');
  }
  return { sub: payload.sub, tenantId: payload.tenantId };
}

// ─── ¿El negocio demo sigue vivo? ────────────────────────────────────────────

type DemoState = { alive: boolean; until: number };
const demoStateCache = new Map<string, DemoState>();
const DEMO_STATE_TTL_MS = 30_000;
/** Última vez que se anotó `demoLastSeenAt` por negocio: a lo sumo una escritura por minuto. */
const lastSeenWritten = new Map<string, number>();

/**
 * Un token de demo solo sirve mientras su negocio exista, sea demo y no haya
 * vencido. Cachea 30 s para no consultar en cada petición, y anota la última
 * actividad (para medir "la usó" en el super-admin) como mucho una vez por minuto.
 */
export async function assertDemoTenantAlive(prisma: PrismaService, tenantId: string): Promise<void> {
  const now = Date.now();
  let state = demoStateCache.get(tenantId);
  if (!state || state.until < now) {
    const tenant = await prisma.tenant.findUnique({
      where: { id: tenantId },
      select: { demoExpiresAt: true, deletedAt: true },
    });
    const alive = !!tenant && !tenant.deletedAt && !!tenant.demoExpiresAt && tenant.demoExpiresAt.getTime() > now;
    state = { alive, until: now + DEMO_STATE_TTL_MS };
    demoStateCache.set(tenantId, state);
  }
  if (!state.alive) throw new Error('La demo venció');

  if ((lastSeenWritten.get(tenantId) ?? 0) < now - 60_000) {
    lastSeenWritten.set(tenantId, now);
    void prisma.tenant
      .update({ where: { id: tenantId }, data: { demoLastSeenAt: new Date(now) } })
      .catch(() => undefined);
  }
}

/** Para el borrado: que un token vivo en caché no siga entrando a un negocio ya borrado. */
export function forgetDemoTenant(tenantId: string): void {
  demoStateCache.delete(tenantId);
  lastSeenWritten.delete(tenantId);
}

// ─── Lo que una demo no puede tocar ──────────────────────────────────────────

/**
 * Rutas cerradas para un token de demo. Todo lo que sale de Lynko hacia afuera
 * (invitar personas por correo, WhatsApp, Google Calendar, Alexa, pagos, subir
 * archivos al storage) o toca la plataforma. `methods` vacío = todos.
 * Ruta relativa a /api/v1, sin query.
 */
const DEMO_DENIED: { pattern: RegExp; methods?: string[] }[] = [
  { pattern: /^admin(\/|$)/ },
  { pattern: /^platform(\/|$)/ },
  { pattern: /^auth\/(invite|signup-invite|resend-invitation|recover-password|reset-password|accept-invite)$/ },
  { pattern: /^auth\/businesses(\/|$)/ },
  { pattern: /^barber\/integrations(\/|$)/ },
  { pattern: /^integrations(\/|$)/ },
  { pattern: /^whatsapp(\/|$)/, methods: ['POST', 'PUT', 'PATCH', 'DELETE'] },
  { pattern: /^assets(\/|$)/, methods: ['POST', 'PUT', 'PATCH', 'DELETE'] },
  { pattern: /^barber\/services\/[^/]+\/assets(\/|$)/, methods: ['POST', 'PUT', 'PATCH', 'DELETE'] },
  { pattern: /^barber\/staff\/[^/]+\/access$/, methods: ['POST', 'PUT', 'PATCH', 'DELETE'] },
  { pattern: /^tenant\/users\/invite$/ },
  { pattern: /^tenant\/users\/[^/]+$/, methods: ['PATCH', 'DELETE'] },
  { pattern: /^tenant\/plan\/verticals$/, methods: ['POST'] },
];

/** Normaliza `/api/v1/retail/sales?x=1` → `retail/sales`. */
export function apiRelativePath(originalUrl: string): string {
  const path = originalUrl.split('?')[0] ?? '';
  return path.replace(/^\/?api\/v1\/?/, '').replace(/^\/+/, '').replace(/\/+$/, '');
}

export function isDeniedForDemo(method: string, originalUrl: string): boolean {
  const path = apiRelativePath(originalUrl);
  const m = method.toUpperCase();
  return DEMO_DENIED.some((rule) => rule.pattern.test(path) && (!rule.methods || rule.methods.includes(m)));
}

/** Hash de IP con sal: sirve para el tope por IP sin guardar la IP. */
export function hashIp(ip: string): string {
  const salt = demoSecretString() ?? '';
  return createHash('sha256').update(`${salt}:${ip}`).digest('hex').slice(0, 32);
}
