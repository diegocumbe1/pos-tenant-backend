import { config } from 'dotenv';
import { PrismaClient } from '@prisma/client';

/**
 * Le da a una sede el slug limpio (sin "-2") cuando lo tiene ocupado otro
 * negocio, típicamente uno de prueba que se va a borrar.
 *
 * El slug vive en TRES lugares y los tres se mueven juntos:
 *   public_sites.slug / publishedSlug (+ "slug" dentro de draft/publishedPayload)
 *   barber_settings.bookingSlug     (/barber/book/<slug>)
 *   menu_public_configs.slug        (menú público, se crea solo para cada tenant)
 *
 * Al que lo ocupa se le renombra a "<slug>-old" y su sitio queda en borrador.
 * NO publica: solo cambia la dirección, así que los cambios pendientes del
 * sitio siguen pendientes. La dirección vieja (<slug>-2) deja de funcionar.
 *
 * Se niega si el sitio que ocupa el slug está PUBLICADO en esa dirección
 * (alguien lo está usando de verdad).
 *
 *   npx ts-node scripts/move-site-slug.ts --branch=branch-87318d8d --slug=in-move          # simulación local
 *   … --prod para producción, --commit para guardar
 */

const PROD = process.argv.includes('--prod');
const parsedEnv = config({ path: PROD ? '.env' : '.env.local', override: true }).parsed ?? {};
const DB_URL = parsedEnv.DATABASE_URL;
if (!DB_URL) throw new Error(`No hay DATABASE_URL en ${PROD ? '.env' : '.env.local'}`);
if (!PROD && !/@(localhost|127\.0\.0\.1)[:/]/.test(DB_URL)) {
  throw new Error('Sin --prod la base debe ser localhost; .env.local apunta a otro lado.');
}
const prisma = new PrismaClient({ datasourceUrl: DB_URL });

function arg(name: string): string | undefined {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit?.slice(name.length + 3);
}
const BRANCH = arg('branch');
const SLUG = arg('slug');
const COMMIT = process.argv.includes('--commit');

async function main() {
  if (!BRANCH || !SLUG) throw new Error('Faltan --branch=<sede> y --slug=<slug deseado>');
  if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(SLUG)) throw new Error(`Slug inválido: ${SLUG}`);
  const OLD = `${SLUG}-old`;

  const branch = await prisma.branch.findUnique({
    where: { id: BRANCH },
    select: { tenantId: true, tenant: { select: { name: true } } },
  });
  if (!branch) throw new Error(`No existe la sede ${BRANCH}`);
  const site = await prisma.publicSite.findUnique({ where: { branchId: BRANCH } });
  if (!site) throw new Error('La sede no tiene sitio público');
  const settings = await prisma.barberSettings.findUnique({ where: { branchId: BRANCH } });
  const menu = await prisma.menuPublicConfig.findUnique({ where: { tenantId: branch.tenantId } });

  console.log(`Base: ${PROD ? 'PRODUCCIÓN' : 'local'} · ${DB_URL.replace(/\/\/[^@]*@/, '//***@').replace(/\?.*/, '')}`);
  console.log(`Negocio: ${branch.tenant.name} → slug "${SLUG}"\n`);

  // ── Quién lo ocupa hoy ──
  const holderSite = await prisma.publicSite.findFirst({
    where: { OR: [{ slug: SLUG }, { publishedSlug: SLUG }], NOT: { id: site.id } },
    include: { tenant: { select: { name: true } } },
  });
  const holderBooking = await prisma.barberSettings.findFirst({
    where: { bookingSlug: SLUG, NOT: { branchId: BRANCH } },
    select: { id: true, tenantId: true },
  });
  const holderMenu = await prisma.menuPublicConfig.findFirst({
    where: { slug: SLUG, NOT: { tenantId: branch.tenantId } },
    select: { id: true, tenantId: true },
  });
  const holderTenants = new Set(
    [holderSite?.tenantId, holderBooking?.tenantId, holderMenu?.tenantId].filter(Boolean),
  );
  if (holderTenants.size > 1) throw new Error('El slug lo ocupan varios negocios distintos; revisar a mano.');
  if (holderSite?.publishedSlug === SLUG && holderSite.status === 'published') {
    throw new Error(`El sitio de "${holderSite.tenant.name}" está PUBLICADO en /${SLUG}; no se le quita.`);
  }
  const alreadyDone =
    !holderTenants.size &&
    site.slug === SLUG &&
    (!site.publishedSlug || site.publishedSlug === SLUG) &&
    (!settings || settings.bookingSlug === SLUG) &&
    (!menu || menu.slug === SLUG);
  if (alreadyDone) {
    console.log(`Ya está: ${branch.tenant.name} tiene "${SLUG}" en sitio, reservas y menú. Nada que hacer.`);
    return;
  }
  for (const taken of !holderTenants.size ? [] : await Promise.all([
    prisma.publicSite.findFirst({ where: { OR: [{ slug: OLD }, { publishedSlug: OLD }] }, select: { id: true } }),
    prisma.barberSettings.findFirst({ where: { bookingSlug: OLD }, select: { id: true } }),
    prisma.menuPublicConfig.findFirst({ where: { slug: OLD }, select: { id: true } }),
  ])) {
    if (taken) throw new Error(`"${OLD}" también está ocupado; revisar a mano.`);
  }

  if (holderTenants.size) {
    const name = holderSite?.tenant.name ?? [...holderTenants][0];
    console.log(`Lo ocupa: "${name}" (${[...holderTenants][0]}) → pasa a "${OLD}"`);
    if (holderSite) console.log(`  sitio        ${holderSite.slug} → ${OLD} (queda en borrador)`);
    if (holderBooking) console.log(`  reservas     ${SLUG} → ${OLD}`);
    if (holderMenu) console.log(`  menú         ${SLUG} → ${OLD}`);
  } else {
    console.log('Nadie más lo ocupa.');
  }
  console.log(`\n${branch.tenant.name}:`);
  console.log(`  sitio        ${site.slug} → ${SLUG}${site.publishedSlug ? ` (publicado: ${site.publishedSlug} → ${SLUG})` : ''}`);
  if (settings) console.log(`  reservas     ${settings.bookingSlug ?? '—'} → ${SLUG}`);
  if (menu) console.log(`  menú         ${menu.slug} → ${SLUG}`);

  if (!COMMIT) {
    console.log('\nSIMULACIÓN: no se escribió nada. Repite con --commit.');
    return;
  }

  await prisma.$transaction(async (tx) => {
    // Primero liberar (los slugs son UNIQUE).
    if (holderSite) {
      await tx.$executeRaw`
        UPDATE public_sites SET slug = ${OLD}, "publishedSlug" = NULL, status = 'draft', "publishedAt" = NULL,
          "draftPayload" = jsonb_set("draftPayload", '{slug}', to_jsonb(${OLD}::text))
        WHERE id = ${holderSite.id}`;
    }
    if (holderBooking) await tx.barberSettings.update({ where: { id: holderBooking.id }, data: { bookingSlug: OLD } });
    if (holderMenu) await tx.menuPublicConfig.update({ where: { id: holderMenu.id }, data: { slug: OLD } });

    await tx.$executeRaw`
      UPDATE public_sites SET slug = ${SLUG},
        "publishedSlug" = CASE WHEN "publishedSlug" IS NULL THEN NULL ELSE ${SLUG} END,
        "draftPayload" = jsonb_set("draftPayload", '{slug}', to_jsonb(${SLUG}::text)),
        "publishedPayload" = CASE WHEN "publishedPayload" IS NULL OR NOT ("publishedPayload" ? 'slug')
          THEN "publishedPayload" ELSE jsonb_set("publishedPayload", '{slug}', to_jsonb(${SLUG}::text)) END
      WHERE id = ${site.id}`;
    if (settings) await tx.barberSettings.update({ where: { id: settings.id }, data: { bookingSlug: SLUG } });
    if (menu) await tx.menuPublicConfig.update({ where: { id: menu.id }, data: { slug: SLUG } });
  });
  console.log(`\nGUARDADO. El sitio queda en /sites/${SLUG}; /sites/${site.slug} deja de funcionar.`);
}

main()
  .catch((err) => {
    console.error((err as Error).message);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
