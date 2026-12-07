import {
  Injectable,
  InternalServerErrorException,
  Logger,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createClient, SupabaseClient } from '@supabase/supabase-js';

type InviteUserOptions = {
  redirectTo?: string;
  data?: Record<string, unknown>;
};

@Injectable()
export class SupabaseService {
  private readonly logger = new Logger(SupabaseService.name);
  private _admin?: SupabaseClient;
  private _public?: SupabaseClient;
  private assetsBucketReady = false;
  private privateBucketReady = false;

  constructor(private readonly config: ConfigService) {}

  get admin(): SupabaseClient {
    if (!this._admin) {
      const url = this.config.getOrThrow<string>('SUPABASE_URL');
      const serviceKey = this.config.getOrThrow<string>(
        'SUPABASE_SERVICE_ROLE_KEY',
      );
      this._admin = createClient(url, serviceKey, {
        auth: { autoRefreshToken: false, persistSession: false },
      });
    }
    return this._admin;
  }

  get public(): SupabaseClient {
    if (!this._public) {
      this._public = this.createPublicClient();
    }
    return this._public;
  }

  get inviteRedirectUrl(): string {
    return (
      this.config.get<string>('SUPABASE_INVITE_REDIRECT_TO') ||
      'http://localhost:3000/auth/accept-invite'
    );
  }

  get recoveryRedirectUrl(): string {
    return (
      this.config.get<string>('SUPABASE_RECOVERY_REDIRECT_TO') ||
      'http://localhost:3000/reset-password'
    );
  }

  get assetsBucket(): string {
    return this.config.get<string>('SUPABASE_ASSETS_BUCKET') || 'lynko-assets';
  }

  // Bucket NO público: blobs internos que nunca se sirven al navegador
  // (sesiones de WhatsApp, respaldos). Separado de `assetsBucket` porque ese es
  // público y tiene límite de 5MB + mimes de imagen.
  get privateBucket(): string {
    return (
      this.config.get<string>('SUPABASE_PRIVATE_BUCKET') || 'lynko-private'
    );
  }

  async inviteUserByEmail(email: string, options: InviteUserOptions = {}) {
    const redirectTo = options.redirectTo || this.inviteRedirectUrl;
    const metadata = options.data || {};

    const { data, error } = await this.admin.auth.admin.inviteUserByEmail(
      email,
      {
        redirectTo,
        data: metadata,
      },
    );

    if (error) {
      this.logger.error(`Failed to invite ${email}: ${error.message}`);
      throw new InternalServerErrorException(
        `Supabase invite failed: ${error.message}`,
      );
    }

    if (!data.user?.id) {
      throw new InternalServerErrorException(
        'Supabase invite failed: user was not returned',
      );
    }

    await this.setAppMetadata(data.user.id, metadata);
    return data.user;
  }

  async inviteUser(email: string, appMetadata: Record<string, unknown>) {
    return this.inviteUserByEmail(email, {
      data: appMetadata,
    });
  }

  async createUser(email: string, appMetadata: Record<string, unknown>) {
    const { data, error } = await this.admin.auth.admin.createUser({
      email,
      email_confirm: true,
      app_metadata: appMetadata,
    });
    if (error) {
      this.logger.error(`Failed to create ${email}: ${error.message}`);
      throw new InternalServerErrorException(
        `Supabase createUser failed: ${error.message}`,
      );
    }
    return data.user!;
  }

  async setAppMetadata(userId: string, appMetadata: Record<string, unknown>) {
    const { error } = await this.admin.auth.admin.updateUserById(userId, {
      app_metadata: appMetadata,
    });
    if (error) {
      throw new InternalServerErrorException(
        `Supabase updateUser failed: ${error.message}`,
      );
    }
  }

  async setPassword(userId: string, password: string) {
    const { error } = await this.admin.auth.admin.updateUserById(userId, {
      password,
    });
    if (error) {
      throw new InternalServerErrorException(
        `Supabase setPassword failed: ${error.message}`,
      );
    }
  }

  async updateUserEmail(userId: string, newEmail: string) {
    const { error } = await this.admin.auth.admin.updateUserById(userId, {
      email: newEmail,
      email_confirm: true,
    });
    if (error) {
      this.logger.error(
        `Failed to update email for ${userId}: ${error.message}`,
      );
      throw new InternalServerErrorException(
        `Supabase updateUserEmail failed: ${error.message}`,
      );
    }
  }

  async deleteUser(userId: string) {
    const { error } = await this.admin.auth.admin.deleteUser(userId);
    if (error) {
      throw new InternalServerErrorException(
        `Supabase deleteUser failed: ${error.message}`,
      );
    }
  }

  async signInWithPassword(email: string, password: string) {
    const { data, error } = await this.public.auth.signInWithPassword({
      email,
      password,
    });

    if (error) {
      this.logger.warn(`Sign-in failed for ${email}: ${error.message}`);
      throw new UnauthorizedException(error.message || 'Invalid credentials');
    }

    if (!data.session || !data.user) {
      throw new UnauthorizedException('Sign-in did not return a session');
    }

    return { session: data.session, user: data.user };
  }

  /**
   * Canjea un refresh_token por una sesión nueva. Es lo que mantiene viva la
   * sesión más allá del vencimiento del access_token (1 h por defecto en
   * Supabase) sin volver a pedir contraseña.
   *
   * Cliente nuevo por llamada, igual que en `setSession`: el cliente público es
   * compartido entre peticiones y `refreshSession` deja la sesión pegada en él,
   * así que reutilizarlo mezclaría sesiones de usuarios distintos.
   *
   * Supabase ROTA el token en cada canje: el `refresh_token` que vuelve es el
   * único válido de ahí en adelante, por eso la respuesta lo incluye.
   */
  async refreshSession(refreshToken: string) {
    const client = this.createPublicClient();
    const { data, error } = await client.auth.refreshSession({
      refresh_token: refreshToken,
    });

    if (error) {
      this.logger.warn(`Refresh session failed: ${error.message}`);
      throw new UnauthorizedException(error.message || 'Invalid refresh token');
    }

    if (!data.session || !data.user) {
      throw new UnauthorizedException('Refresh did not return a session');
    }

    return { session: data.session, user: data.user };
  }

  async setSession(accessToken: string, refreshToken: string) {
    const client = this.createPublicClient();
    const { data, error } = await client.auth.setSession({
      access_token: accessToken,
      refresh_token: refreshToken,
    });

    if (error) {
      this.logger.warn(`Set session failed: ${error.message}`);
      throw new UnauthorizedException(
        error.message || 'Invalid invite session',
      );
    }

    if (!data.session || !data.user) {
      throw new UnauthorizedException('Set session did not return a session');
    }

    return { session: data.session, user: data.user };
  }

  /**
   * `true` si el id existe en `auth.users`. Nunca lanza: un id con formato
   * inválido (por ejemplo el `user-001` de un seed, que no es UUID) cuenta como
   * inexistente, que es justo lo que quien llama necesita saber.
   */
  async authUserExists(id: string): Promise<boolean> {
    try {
      const { data, error } = await this.admin.auth.admin.getUserById(id);
      return !error && Boolean(data?.user);
    } catch {
      return false;
    }
  }

  async sendPasswordRecoveryEmail(email: string, redirectTo?: string) {
    const { error } = await this.admin.auth.resetPasswordForEmail(email, {
      redirectTo: redirectTo || this.recoveryRedirectUrl,
    });

    if (error) {
      this.logger.error(
        `Password recovery failed for ${email}: ${error.message}`,
      );
      throw new InternalServerErrorException(
        `Supabase password recovery failed: ${error.message}`,
      );
    }
  }

  async generateMagicLink(email: string) {
    const { data, error } = await this.admin.auth.admin.generateLink({
      type: 'magiclink',
      email,
      options: { redirectTo: this.inviteRedirectUrl },
    });
    if (error) {
      throw new InternalServerErrorException(
        `Supabase generateLink failed: ${error.message}`,
      );
    }
    return data.properties?.action_link ?? null;
  }

  async uploadPublicAsset(params: {
    path: string;
    buffer: Buffer;
    contentType: string;
    upsert?: boolean;
  }) {
    await this.ensureAssetsBucket();

    const { data, error } = await this.admin.storage
      .from(this.assetsBucket)
      .upload(params.path, params.buffer, {
        contentType: params.contentType,
        upsert: params.upsert ?? false,
      });

    if (error) {
      this.logger.error(`Asset upload failed: ${error.message}`);
      throw new InternalServerErrorException(
        `Supabase asset upload failed: ${error.message}`,
      );
    }

    const { data: publicUrlData } = this.admin.storage
      .from(this.assetsBucket)
      .getPublicUrl(data.path);

    return {
      bucket: this.assetsBucket,
      path: data.path,
      publicUrl: publicUrlData.publicUrl,
    };
  }

  async deletePublicAsset(path: string) {
    await this.ensureAssetsBucket();

    const { error } = await this.admin.storage
      .from(this.assetsBucket)
      .remove([path]);

    if (error) {
      this.logger.error(`Asset delete failed: ${error.message}`);
      throw new InternalServerErrorException(
        `Supabase asset delete failed: ${error.message}`,
      );
    }
  }

  async uploadPrivateFile(params: {
    path: string;
    buffer: Buffer;
    contentType?: string;
  }) {
    await this.ensurePrivateBucket();

    const { error } = await this.admin.storage
      .from(this.privateBucket)
      .upload(params.path, params.buffer, {
        contentType: params.contentType ?? 'application/octet-stream',
        upsert: true,
      });

    if (error) {
      this.logger.error(`Private upload failed: ${error.message}`);
      throw new InternalServerErrorException(
        `Supabase private upload failed: ${error.message}`,
      );
    }

    return { bucket: this.privateBucket, path: params.path };
  }

  async downloadPrivateFile(path: string): Promise<Buffer> {
    await this.ensurePrivateBucket();

    const { data, error } = await this.admin.storage
      .from(this.privateBucket)
      .download(path);

    if (error || !data) {
      throw new InternalServerErrorException(
        `Supabase private download failed: ${error?.message ?? 'no data'}`,
      );
    }

    return Buffer.from(await data.arrayBuffer());
  }

  // Metadata sin descargar el archivo: `list` devuelve tamaño y fecha, así que
  // comprobar existencia no consume egress del tamaño del objeto.
  async statPrivateFile(
    path: string,
  ): Promise<{ size: number; updatedAt?: string } | null> {
    await this.ensurePrivateBucket();

    const slash = path.lastIndexOf('/');
    const dir = slash === -1 ? '' : path.slice(0, slash);
    const name = slash === -1 ? path : path.slice(slash + 1);

    const { data, error } = await this.admin.storage
      .from(this.privateBucket)
      .list(dir, { limit: 1, search: name });

    if (error) {
      this.logger.warn(`Private stat failed for ${path}: ${error.message}`);
      return null;
    }

    const found = data?.find((entry) => entry.name === name);
    if (!found) return null;

    return {
      size: Number((found.metadata as { size?: number } | null)?.size ?? 0),
      updatedAt: found.updated_at ?? undefined,
    };
  }

  /** Enlace temporal a un archivo privado (para mostrarlo en la consola). */
  async createPrivateSignedUrl(path: string, expiresInSeconds = 600) {
    await this.ensurePrivateBucket();

    const { data, error } = await this.admin.storage
      .from(this.privateBucket)
      .createSignedUrl(path, expiresInSeconds);

    if (error || !data) {
      this.logger.warn(
        `Signed URL failed for ${path}: ${error?.message ?? 'no data'}`,
      );
      return null;
    }
    return data.signedUrl;
  }

  async deletePrivateFile(path: string) {
    await this.ensurePrivateBucket();

    const { error } = await this.admin.storage
      .from(this.privateBucket)
      .remove([path]);

    if (error) {
      this.logger.warn(`Private delete failed for ${path}: ${error.message}`);
    }
  }

  private async ensurePrivateBucket() {
    if (this.privateBucketReady) return;

    const { error: getError } = await this.admin.storage.getBucket(
      this.privateBucket,
    );

    if (!getError) {
      this.privateBucketReady = true;
      return;
    }

    // 50MB es el tope global por archivo del plan Free; pedir más falla con
    // "The object exceeded the maximum allowed size". Configurable por si el
    // proyecto sube de plan y la sesión crece.
    const { error: createError } = await this.admin.storage.createBucket(
      this.privateBucket,
      {
        public: false,
        fileSizeLimit:
          this.config.get<string>('SUPABASE_PRIVATE_MAX_FILE_SIZE') || '50MB',
      },
    );

    if (createError) {
      this.logger.error(`Private bucket setup failed: ${createError.message}`);
      throw new InternalServerErrorException(
        `Supabase private bucket setup failed: ${createError.message}`,
      );
    }

    this.privateBucketReady = true;
  }

  private async ensureAssetsBucket() {
    if (this.assetsBucketReady) return;

    const { error: getError } = await this.admin.storage.getBucket(
      this.assetsBucket,
    );

    if (!getError) {
      const { error: updateError } = await this.admin.storage.updateBucket(
        this.assetsBucket,
        {
          public: true,
          fileSizeLimit: '5MB',
          allowedMimeTypes: [
            'image/jpeg',
            'image/png',
            'image/webp',
            'application/pdf',
          ],
        },
      );
      if (updateError) {
        this.logger.warn(
          `Assets bucket update failed: ${updateError.message}`,
        );
      }
      this.assetsBucketReady = true;
      return;
    }

    const { error: createError } = await this.admin.storage.createBucket(
      this.assetsBucket,
      {
        public: true,
        fileSizeLimit: '5MB',
        allowedMimeTypes: [
          'image/jpeg',
          'image/png',
          'image/webp',
          'application/pdf',
        ],
      },
    );

    if (createError) {
      this.logger.error(`Assets bucket setup failed: ${createError.message}`);
      throw new InternalServerErrorException(
        `Supabase assets bucket setup failed: ${createError.message}`,
      );
    }

    this.assetsBucketReady = true;
  }

  private createPublicClient(): SupabaseClient {
    const url = this.config.getOrThrow<string>('SUPABASE_URL');
    const anonKey = this.config.getOrThrow<string>('SUPABASE_ANON_KEY');
    return createClient(url, anonKey, {
      auth: { autoRefreshToken: false, persistSession: false },
    });
  }
}
