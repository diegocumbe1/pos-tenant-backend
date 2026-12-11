import { config } from 'dotenv';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import sharp = require('sharp');
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../src/prisma/prisma.service';
import { SupabaseService } from '../src/supabase/supabase.service';
import { ImageUploadService } from '../src/assets/image-upload.service';
import { PublicSiteService } from '../src/public-site/admin/public-site.service';
import { VerticalSiteStrategyResolver } from '../src/public-site/strategies/vertical-site-strategy.resolver';
import { BarberSiteStrategy } from '../src/public-site/strategies/barber-site.strategy';
import { RetailSiteStrategy } from '../src/public-site/strategies/retail-site.strategy';
import { BarberServiceAssetsService } from '../src/barber/modules/services/barber-service-assets.service';
import { BarberTenantHelper } from '../src/barber/shared/barber-tenant.helper';
import type { TenantContext } from '../src/auth/types/tenant-context.interface';

/**
 * Sube las portadas de los servicios y la galería del sitio de In Move.
 *
 * Usa los MISMOS servicios de la app (no reimplementa nada): la conversión a
 * WebP, la ruta en Storage, la portada única por servicio y el borrador del
 * sitio salen de ImageUploadService, BarberServiceAssetsService y
 * PublicSiteService. No levanta el backend (nada de WhatsApp ni tareas).
 *
 * SIN PISAR NADA:
 *  - Un servicio que ya tiene portada se deja como está (salvo --replace).
 *  - La galería reconoce sus fotos por el texto alternativo ("In Move · …"):
 *    correrlo otra vez no sube duplicados. Las fotos que el dueño haya subido
 *    a mano se conservan, después de las del script.
 *  - Solo publica si el sitio NO tenía cambios pendientes; si los tenía, deja
 *    todo en borrador para no publicar a medias lo que el dueño estaba haciendo.
 *
 * STORAGE: .env.local no define SUPABASE_*, así que en local las imágenes
 * irían al bucket de PRODUCCIÓN. Por eso, sin --prod, el --commit exige
 * --allow-prod-storage de forma explícita.
 *
 *   npx ts-node scripts/upload-inmove-images.ts --branch=branch-87318d8d            # simulación local
 *   npx ts-node scripts/upload-inmove-images.ts --prod --branch=branch-87318d8d     # simulación prod
 *   … + --commit para guardar; + --replace para cambiar portadas/fotos ya subidas;
 *   + --only=personalizado,semi para subir solo esos archivos.
 */

const PROD = process.argv.includes('--prod');
const parsedEnv = config({ path: PROD ? '.env' : '.env.local', override: true }).parsed ?? {};
const DB_URL = parsedEnv.DATABASE_URL;
if (!DB_URL) throw new Error(`No hay DATABASE_URL en ${PROD ? '.env' : '.env.local'}`);
if (!PROD && !/@(localhost|127\.0\.0\.1)[:/]/.test(DB_URL)) {
  throw new Error('Sin --prod la base debe ser localhost; .env.local apunta a otro lado.');
}
process.env.DATABASE_URL = DB_URL;

function arg(name: string): string | undefined {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit?.slice(name.length + 3);
}
const BRANCH = arg('branch');
const DIR = arg('dir') ?? '/Volumes/DC_DATA/projects/video-project/out/inmove';
const ONLY = new Set((arg('only') ?? '').split(',').map((s) => s.trim()).filter(Boolean));
const COMMIT = process.argv.includes('--commit');
const REPLACE = process.argv.includes('--replace');
const ALLOW_PROD_STORAGE = process.argv.includes('--allow-prod-storage');

// ─── Qué va dónde ────────────────────────────────────────────────────────────
// Portadas 4:3 (1440×1080): la tarjeta del servicio recorta 4:3 por defecto.
const SERVICE_COVERS: { service: string; file: string }[] = [
  { service: 'grupales', file: 'servicios/grupales.jpg' },
  { service: 'Personalizado', file: 'servicios/personalizado.jpg' },
  { service: 'Semi personalizado', file: 'servicios/semi.jpg' },
  { service: 'sesion personalizado', file: 'servicios/sesion-personalizado.jpg' },
  { service: 'sesión semi-personalizado', file: 'servicios/sesion-semi.jpg' },
  { service: 'Valoraciones', file: 'servicios/valoraciones.jpg' },
];
// Galería 4:5 (1080×1350), en este orden.
const GALLERY: { file: string; alt: string }[] = [
  { file: 'galeria/equipo.jpg', alt: 'Equipo' },
  { file: 'galeria/velocidad.jpg', alt: 'Velocidad' },
  { file: 'galeria/fuerza.jpg', alt: 'Fuerza' },
  { file: 'galeria/movilidad.jpg', alt: 'Movilidad' },
  { file: 'galeria/comunidad.jpg', alt: 'Comunidad' },
  { file: 'galeria/valoracion.jpg', alt: 'Valoración' },
  { file: 'galeria/inscripcion.jpg', alt: 'Inscripción' },
];
// Las fotos del script se reconocen por su texto (es el pie de foto en el
// sitio). Antes llevaban el prefijo "In Move · "; se aceptan las dos formas.
const LEGACY_PREFIX = 'In Move · ';
const ourAlt = (alt: string) => {
  const bare = alt.startsWith(LEGACY_PREFIX) ? alt.slice(LEGACY_PREFIX.length) : alt;
  return GALLERY.some((g) => g.alt === bare) ? bare : null;
};

const norm = (s: string) =>
  s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[-\s]+/g, ' ').trim();
const fileKey = (f: string) => f.split('/').pop()!.replace(/\.jpg$/, '');
const wanted = (f: string) => ONLY.size === 0 || ONLY.has(fileKey(f));

type Loaded = { path: string; buffer: Buffer; width: number; height: number };
async function load(rel: string, ratio: number, label: string): Promise<Loaded> {
  const path = join(DIR, rel);
  if (!existsSync(path)) throw new Error(`No existe ${path}`);
  const buffer = readFileSync(path);
  if (buffer.length > 5 * 1024 * 1024) throw new Error(`${rel} pesa más de 5 MB`);
  const meta = await sharp(buffer).metadata();
  const width = meta.width ?? 0;
  const height = meta.height ?? 0;
  if (Math.abs(width / height - ratio) > 0.02) {
    console.log(`  ⚠ ${rel} es ${width}×${height}; se esperaba ${label}`);
  }
  return { path, buffer, width, height };
}
const asFile = (l: Loaded) => ({
  buffer: l.buffer,
  mimetype: 'image/jpeg',
  size: l.buffer.length,
  originalname: l.path.split('/').pop(),
});

async function main() {
  if (!BRANCH) throw new Error('Falta --branch=<id de la sede>');

  const prisma = new PrismaService();
  const configService = new ConfigService();
  const supabase = new SupabaseService(configService);
  const imageUpload = new ImageUploadService(supabase);
  const resolver = new VerticalSiteStrategyResolver(
    prisma,
    new BarberSiteStrategy(prisma),
    new RetailSiteStrategy(prisma),
  );
  const siteService = new PublicSiteService(prisma, supabase, resolver, imageUpload);
  const serviceAssets = new BarberServiceAssetsService(
    prisma,
    new BarberTenantHelper(prisma),
    imageUpload,
    supabase,
  );

  try {
    const branch = await prisma.branch.findUnique({
      where: { id: BRANCH },
      select: { id: true, name: true, tenantId: true, tenant: { select: { name: true } } },
    });
    if (!branch) throw new Error(`No existe la sede ${BRANCH}`);
    const owners = await prisma.$queryRaw<{ id: string; email: string; roleId: string }[]>`
      SELECT u.id, u.email, u."roleId" FROM users u JOIN roles r ON r.id = u."roleId"
      WHERE u."tenantId" = ${branch.tenantId} AND r.code = 'OWNER' LIMIT 1`;
    if (!owners[0]) throw new Error('El negocio no tiene un usuario OWNER');
    const ctx: TenantContext = {
      userId: owners[0].id,
      email: owners[0].email,
      name: 'script upload-inmove-images',
      tenantId: branch.tenantId,
      branchId: branch.id,
      roleId: owners[0].roleId,
      roleCode: 'OWNER',
      isRoot: false,
      permissions: new Set<string>(),
      accessibleBranches: [branch.id],
    } as TenantContext;

    const storageHost = (process.env.SUPABASE_URL ?? '').replace(/^https?:\/\//, '').split('.')[0];
    console.log(`Base: ${PROD ? 'PRODUCCIÓN' : 'local'} · ${DB_URL.replace(/\/\/[^@]*@/, '//***@').replace(/\?.*/, '')}`);
    console.log(`Storage: proyecto Supabase "${storageHost}" (el mismo de producción si .env.local no define SUPABASE_URL)`);
    console.log(`Negocio: ${branch.tenant.name} · ${branch.name} (${branch.id})`);
    console.log(`Carpeta: ${DIR}${ONLY.size ? ` · solo: ${[...ONLY].join(', ')}` : ''}\n`);

    // ── Portadas de servicios ──
    const services = await prisma.barberService.findMany({
      where: { branchId: branch.id },
      select: { id: true, name: true, primaryImageUrl: true, isActive: true },
    });
    const coverJobs: { id: string; name: string; file: Loaded }[] = [];
    console.log('Portadas de servicios (4:3):');
    for (const c of SERVICE_COVERS.filter((c) => wanted(c.file))) {
      const svc = services.find((s) => norm(s.name) === norm(c.service));
      if (!svc) {
        console.log(`  FALTA       servicio "${c.service}" no existe en esta sede`);
        continue;
      }
      const file = await load(c.file, 4 / 3, '4:3');
      if (svc.primaryImageUrl && !REPLACE) {
        console.log(`  igual       ${svc.name}: ya tiene portada (--replace para cambiarla)`);
        continue;
      }
      coverJobs.push({ id: svc.id, name: svc.name, file });
      console.log(`  SUBIR       ${svc.name} ← ${c.file}${svc.primaryImageUrl ? ' (reemplaza)' : ''}${svc.isActive ? '' : ' · servicio inactivo'}`);
    }

    // ── Galería del sitio ──
    const site = await prisma.publicSite.findUnique({
      where: { branchId: branch.id },
      select: { id: true, slug: true, status: true },
    });
    if (!site) throw new Error('La sede no tiene sitio público');
    const section = await prisma.publicSiteSection.findFirst({
      where: { siteId: site.id, type: 'gallery' },
      select: { id: true, assetIds: true, isVisible: true },
    });
    if (!section) throw new Error('El sitio no tiene sección de galería');
    const existing = await prisma.publicSiteAsset.findMany({
      where: { siteId: site.id, kind: 'gallery' },
      select: { id: true, alt: true },
    });
    const byAlt = new Map<string, string>();
    const legacyAlt: { id: string; alt: string }[] = [];
    for (const a of existing) {
      const bare = ourAlt(a.alt);
      if (!bare) continue;
      byAlt.set(bare, a.id);
      if (bare !== a.alt) legacyAlt.push({ id: a.id, alt: bare });
    }

    const galleryJobs: { alt: string; file: Loaded; replaces: string | null }[] = [];
    console.log(`\nGalería del sitio /${site.slug} (4:5)${section.isVisible ? '' : ' · ⚠ la sección está OCULTA'}:`);
    for (const g of GALLERY) {
      const current = byAlt.get(g.alt) ?? null;
      if (!wanted(g.file) || (current && !REPLACE)) {
        console.log(`  igual       ${g.alt}${current ? '' : ' (no pedida con --only)'}`);
        continue;
      }
      const file = await load(g.file, 4 / 5, '4:5');
      galleryJobs.push({ alt: g.alt, file, replaces: current });
      console.log(`  SUBIR       ${g.alt} ← ${g.file}${current ? ' (reemplaza)' : ''}`);
    }

    const before = await siteService.getAdminSite(ctx);
    const pendingBefore = before.hasUnpublishedChanges;
    console.log(
      `\nSitio: ${site.status}${pendingBefore ? ' · ⚠ YA tenía cambios sin publicar: se dejará en borrador' : ' · se publicará al terminar'}`,
    );
    if (legacyAlt.length) console.log(`Pies de foto a corregir (quitar "In Move · "): ${legacyAlt.length}`);
    console.log(`Total: ${coverJobs.length} portadas, ${galleryJobs.length} fotos de galería.`);

    if (!COMMIT) {
      console.log('\nSIMULACIÓN: no se subió ni se escribió nada. Repite con --commit.');
      return;
    }
    if (!PROD && !ALLOW_PROD_STORAGE) {
      throw new Error(
        'En local los archivos irían al Storage de PRODUCCIÓN (.env.local no define SUPABASE_*). ' +
          'Agrega --allow-prod-storage si es lo que quieres.',
      );
    }
    if (coverJobs.length + galleryJobs.length + legacyAlt.length === 0) {
      console.log('\nNada que subir.');
      return;
    }

    for (const job of coverJobs) {
      await serviceAssets.uploadAsset(
        ctx,
        job.id,
        { kind: 'primary', alt: job.name, fit: 'cover', focalPoint: 'center' } as never,
        asFile(job.file),
      );
      console.log(`  ✓ portada   ${job.name}`);
    }

    const uploadedIds = new Map<string, string>();
    for (const job of galleryJobs) {
      const { asset } = await siteService.uploadAsset(
        ctx,
        { kind: 'gallery', alt: job.alt, fit: 'cover', focalPoint: 'center' },
        asFile(job.file),
      );
      uploadedIds.set(job.alt, asset.id);
      if (job.replaces) await siteService.deleteAsset(ctx, job.replaces);
      console.log(`  ✓ galería   ${job.alt}`);
    }

    for (const fix of legacyAlt) {
      await siteService.updateAsset(ctx, fix.id, { alt: fix.alt } as never);
    }

    // Orden: las del script en el orden de GALLERY, después las que ya estaban.
    const ours = GALLERY.map((g) => uploadedIds.get(g.alt) ?? byAlt.get(g.alt)).filter(
      (id): id is string => !!id,
    );
    const replaced = new Set(galleryJobs.map((j) => j.replaces).filter(Boolean));
    const others = section.assetIds.filter((id) => !ours.includes(id) && !replaced.has(id));
    await prisma.publicSiteSection.update({
      where: { id: section.id },
      data: { assetIds: [...ours, ...others] },
    });
    // Recalcula el borrador igual que la app después de cada cambio.
    await (siteService as unknown as { persistDraftPayload(id: string): Promise<unknown> }).persistDraftPayload(site.id);

    if (pendingBefore || site.status !== 'published') {
      console.log('\nGUARDADO EN BORRADOR. Publica desde Ajustes → Sitio cuando lo revises.');
    } else {
      await siteService.publish(ctx);
      console.log('\nGUARDADO Y PUBLICADO.');
    }
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((err) => {
  console.error((err as Error).message);
  process.exitCode = 1;
});
