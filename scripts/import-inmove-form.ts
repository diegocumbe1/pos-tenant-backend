import { config } from 'dotenv';
import { readFileSync } from 'node:fs';
import { Prisma, PrismaClient } from '@prisma/client';

/**
 * Carga las respuestas del Google Form de In Move (ficha deportiva) como
 * `BarberCustomer.intake`, la misma ficha que hoy llena el sitio público.
 *
 * QUÉ HACE, SIN PISAR NADA:
 *  - Empareja cada respuesta con un cliente que ya existe: primero por documento
 *    (el "Documento: …" que dejó la sincronización con In Move, o el de una
 *    ficha), después por nombre exacto (sin tildes ni mayúsculas).
 *  - Si existe: pone la ficha SOLO si no tiene; cambia el teléfono SOLO si es el
 *    de relleno ("sin-telefono-…") y el del formulario no lo usa otro cliente;
 *    pone el correo SOLO si no tiene. El bloque de notas de In Move no se toca:
 *    se agrega (o reemplaza) un bloque propio "Formulario Google".
 *  - Si no existe: lo crea con su ficha y el teléfono del formulario.
 *  - Quien NO autorizó el tratamiento de datos se omite entero.
 *  - Correrlo dos veces no duplica nada: la segunda vez sale todo "igual".
 *
 * SIEMPRE PRIMERO EN SIMULACIÓN. Sin `--commit` no escribe nada.
 *
 *   1) Descargar las respuestas: Hoja → Archivo → Descargar → CSV.
 *   2) Local (.env.local):
 *        npx ts-node scripts/import-inmove-form.ts --file=respuestas.csv --branch=<id>
 *   3) Producción (.env), solo cuando el reporte local se vea bien:
 *        npx ts-node scripts/import-inmove-form.ts --prod --file=respuestas.csv --branch=<id>
 *      …y luego lo mismo con --commit.
 */

const PROD = process.argv.includes('--prod');
// `override` es obligatorio: @prisma/client carga `.env` (PRODUCCIÓN) en cuanto
// se importa, antes de esta línea; sin override, "local" seguiría siendo prod.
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

const FILE = arg('file');
const BRANCH = arg('branch');
const COMMIT = process.argv.includes('--commit');
// Documentos a dejar por fuera (respuestas de prueba): --skip=1077874,110637
const SKIP = new Set((arg('skip') ?? '').split(',').map((s) => s.replace(/\D/g, '')).filter(Boolean));

const TAG = 'Formulario Google';
const BLOCK_START = '── Formulario Google ──';
const BLOCK_END = '── /Formulario Google ──';

// ─── CSV (RFC 4180: comillas, comas y saltos de línea dentro de un campo) ─────
function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') {
        field += '"';
        i++;
      } else if (ch === '"') quoted = false;
      else field += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else field += ch;
  }
  if (field || row.length) {
    row.push(field);
    rows.push(row);
  }
  return rows.filter((r) => r.some((c) => c.trim()));
}

// ─── Normalizadores ──────────────────────────────────────────────────────────
const strip = (s: string) =>
  s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
const normName = (s: string) => strip(s).trim().replace(/\s+/g, ' ');
const digits = (s: string) => s.replace(/\D/g, '');
const clean = (s: string | undefined) => s?.trim() || null;
const yes = (s: string) => /^s[ií]$/i.test(s.trim());

function phone10(raw: string): string | null {
  const d = digits(raw);
  const last = d.slice(-10);
  return /^3\d{9}$/.test(last) ? last : null;
}

function email(raw: string): string | null {
  const v = raw.trim().toLowerCase();
  return /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(v) ? v : null;
}

/** "23/7/2012" → "2012-07-23". Fechas imposibles (bebés, futuro) → null. */
function birthDate(raw: string): string | null {
  const m = raw.trim().match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (!m) return null;
  const [, d, mo, y] = m;
  const year = Number(y);
  if (year < 1930 || year > new Date().getFullYear() - 3) return null;
  return `${y}-${mo.padStart(2, '0')}-${d.padStart(2, '0')}`;
}

/** "23/3/2026 14:53:43" (hora Colombia) → instante ISO. */
function submittedAt(raw: string): Date {
  const m = raw.trim().match(/^(\d{1,2})\/(\d{1,2})\/(\d{4}) (\d{1,2}):(\d{2}):(\d{2})$/);
  if (!m) return new Date();
  const [, d, mo, y, h, mi, s] = m;
  const iso = `${y}-${mo.padStart(2, '0')}-${d.padStart(2, '0')}T${h.padStart(2, '0')}:${mi}:${s}-05:00`;
  return new Date(iso);
}

/** "4:00pm - 5:00pm" → "16:00". "6:00 - 7:00pm" toma el am/pm del final. */
function slotStart(raw: string): string | null {
  const m = raw.trim().toLowerCase().match(/^(\d{1,2}):(\d{2})\s*(am|pm)?\s*-\s*(\d{1,2}):(\d{2})\s*(am|pm)$/);
  if (!m) return null;
  const [, h, mi, ap1, , , ap2] = m;
  let hour = Number(h) % 12;
  if ((ap1 ?? ap2) === 'pm') hour += 12;
  return `${String(hour).padStart(2, '0')}:${mi}`;
}

const DOC_TYPE: Record<string, string> = {
  'tarjeta de identidad': 'TI',
  'cedula de ciudadania': 'CC',
  'registro civil': 'RC',
  'cedula de extranjeria': 'CE',
  pasaporte: 'PA',
};
const SEX: Record<string, string> = { masculino: 'M', femenino: 'F' };
const LEVEL: Record<string, string> = {
  competitivo: 'COMPETITIVE',
  formativo: 'FORMATIVE',
  recreativo: 'RECREATIONAL',
  ninguno: 'NONE',
};

// ─── Columnas del formulario (por encabezado, no por posición) ───────────────
type Row = Record<string, string>;
function col(row: Row, startsWith: string): string {
  const key = Object.keys(row).find((k) => strip(k).startsWith(strip(startsWith)));
  return key ? (row[key] ?? '') : '';
}
function dayCol(row: Row, day: string): string {
  const key = Object.keys(row).find((k) => strip(k).includes(`[${strip(day)}]`));
  return key ? (row[key] ?? '') : '';
}

type Parsed = {
  at: Date;
  name: string;
  document: string | null;
  phone: string | null;
  email: string | null;
  authorized: boolean;
  intake: Prisma.InputJsonValue;
  notes: string;
  warnings: string[];
};

function parseRow(row: Row): Parsed {
  const warnings: string[] = [];
  const at = submittedAt(col(row, 'Marca temporal'));
  const name = col(row, 'Nombre completo').trim().replace(/\s+/g, ' ');
  const document = digits(col(row, 'N° de Documento')) || null;
  const birth = birthDate(col(row, 'Fecha de Nacimiento'));
  if (!birth) warnings.push(`fecha de nacimiento inválida ("${col(row, 'Fecha de Nacimiento')}")`);
  const phone = phone10(col(row, 'Número de Teléfono'));
  if (!phone) warnings.push(`teléfono inválido ("${col(row, 'Número de Teléfono')}")`);

  const guardianName = clean(col(row, 'Nombre Completo del Acudiente'));
  const guardian = guardianName
    ? {
        name: guardianName,
        relationship: clean(col(row, 'Parentesco')),
        phone: phone10(col(row, 'Teléfono del Acudiente')) ?? col(row, 'Teléfono del Acudiente').trim(),
        email: email(col(row, 'Correo electrónico del Acudiente')),
      }
    : null;

  const days: [string, string][] = [
    ['mon', 'Lunes'],
    ['tue', 'Martes'],
    ['wed', 'Miércoles'],
    ['thu', 'Jueves'],
    ['fri', 'Viernes'],
    ['sat', 'Sábado'],
    ['sun', 'Domingo'],
  ];
  const availability: Record<string, string[]> = {};
  for (const [key, label] of days) {
    const hours = dayCol(row, label)
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
      .map((s) => {
        const h = slotStart(s);
        if (!h) warnings.push(`horario sin entender ("${s}")`);
        return h;
      })
      .filter((h): h is string => !!h);
    if (hours.length) availability[key] = [...new Set(hours)].sort();
  }

  const yesNo = (q: string, detail: string) => {
    const has = yes(col(row, q));
    return { has, detail: has ? clean(col(row, detail)) : null };
  };
  const levelKey = Object.keys(LEVEL).find((k) => strip(col(row, 'Nivel Deportivo')).startsWith(k));
  // Lo que el cliente ELIGIÓ en el formulario. Es solo su preferencia: no crea
  // plan, ni cobro, ni lo ata a un servicio (por eso `serviceId` queda null).
  // La ficha lo muestra como "Le interesa" y "Plan que eligió".
  const interest = clean(col(row, '¿Qué servicio le interesa?'));
  const chosenPack = clean(col(row, 'Pack de Entrenamiento'));
  const mediaRaw = col(row, 'Autorizo al Centro');
  const authorized = strip(col(row, 'Autorizo el tratamiento')).trim() === 'autorizo';

  const intake = {
    version: 1,
    source: 'google-form',
    submittedAt: at.toISOString(),
    documentType: DOC_TYPE[strip(col(row, 'Tipo de Documento')).trim()] ?? null,
    document,
    birthDate: birth,
    sex: SEX[strip(col(row, 'Sexo')).trim()] ?? null,
    city: clean(col(row, 'Municipio de Residencia')),
    guardian,
    sport: clean(col(row, 'Deporte Principal')),
    sportLevel: levelKey ? LEVEL[levelKey] : null,
    club: clean(col(row, 'Club al que Pertenece')),
    health: {
      disease: yesNo('¿Tiene alguna enfermedad', 'Si la respuesta anterior fue sí, ¿cuál?'),
      injury: yesNo('¿Ha sufrido alguna lesión', 'Si la respuesta anterior fue sí, describa'),
      discomfort: yesNo('¿Presenta molestias', 'Si la respuesta anterior fue sí, ¿dónde?'),
      restrictions: col(row, '¿Tiene alguna restricción médica').trim(),
    },
    goal: col(row, '¿Cuál es su objetivo principal?').trim(),
    availability,
    interest,
    serviceId: null,
    serviceName: chosenPack,
    consents: {
      truthful: yes(col(row, 'Acepto que la información')),
      dataPolicy: authorized,
      selfResponsibility: yes(col(row, 'Declaro que realizo')),
      // Vacío = no respondió: se toma como NO (lo conservador con fotos).
      media: yes(mediaRaw),
      acceptedAt: at.toISOString(),
    },
  };

  const notes = [
    BLOCK_START,
    `Respondió el formulario: ${col(row, 'Marca temporal').trim()}`,
    interest ? `Le interesa: ${interest}` : null,
    chosenPack ? `Plan que eligió (no asignado): ${chosenPack}` : null,
    document ? `Documento: ${document}` : null,
    'Ficha deportiva completa: ver "Ficha de inscripción".',
    BLOCK_END,
  ]
    .filter(Boolean)
    .join('\n');

  return { at, name, document, phone, email: email(col(row, 'Correo electrónico')), authorized, intake, notes, warnings };
}

function mergeNotes(current: string | null, block: string): string {
  const text = current ?? '';
  const s = text.indexOf(BLOCK_START);
  const e = text.indexOf(BLOCK_END);
  if (s >= 0 && e > s) return text.slice(0, s) + block + text.slice(e + BLOCK_END.length);
  return text.trim() ? `${text.trim()}\n\n${block}` : block;
}

/** JSON con llaves ordenadas: Postgres (jsonb) reordena las llaves al guardar. */
function stableJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stableJson).join(',')}]`;
  if (v && typeof v === 'object') {
    return `{${Object.keys(v)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stableJson((v as Record<string, unknown>)[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(v ?? null);
}

const isPlaceholder =(p: string) => p.startsWith('sin-telefono-');
const placeholderFor = (doc: string | null, i: number) =>
  `sin-telefono-form-${(doc ?? `fila${i}`).replace(/\d/g, (d) => 'abcdefghij'[Number(d)])}`;

// ─── Principal ───────────────────────────────────────────────────────────────
async function main() {
  if (!FILE) throw new Error('Falta --file=<respuestas.csv>');
  if (!BRANCH) throw new Error('Falta --branch=<id de la sede de In Move>');

  const branch = await prisma.branch.findUnique({
    where: { id: BRANCH },
    select: { id: true, name: true, tenantId: true, tenant: { select: { name: true } } },
  });
  if (!branch) throw new Error(`No existe la sede ${BRANCH}`);

  const [header, ...body] = parseCsv(readFileSync(FILE, 'utf8'));
  const rows: Row[] = body.map((r) => Object.fromEntries(header.map((h, i) => [h, r[i] ?? ''])));

  const dbHost = DB_URL.replace(/\/\/[^@]*@/, '//***@').replace(/\?.*/, '');
  console.log(`Base: ${PROD ? 'PRODUCCIÓN' : 'local'} · ${dbHost}`);
  console.log(`Negocio: ${branch.tenant.name} · sede ${branch.name} (${branch.id})`);
  console.log(`Respuestas en el archivo: ${rows.length}\n`);

  const customers = await prisma.barberCustomer.findMany({
    where: { branchId: branch.id },
    select: { id: true, name: true, phone: true, email: true, notes: true, tags: true, intake: true },
  });
  const byDoc = new Map<string, (typeof customers)[number]>();
  const byName = new Map<string, (typeof customers)[number]>();
  for (const c of customers) {
    const docs = [...(c.notes ?? '').matchAll(/Documento: ([\d.\s]+)/g)].map((m) => digits(m[1]));
    const intakeDoc = (c.intake as { document?: string } | null)?.document;
    if (intakeDoc) docs.push(digits(intakeDoc));
    for (const d of docs) if (d) byDoc.set(d, c);
    byName.set(normName(c.name), c);
  }
  const phonesInUse = new Set(customers.map((c) => c.phone));

  // Si alguien llenó el formulario dos veces, manda la respuesta más reciente.
  const parsed = rows.map(parseRow).sort((a, b) => b.at.getTime() - a.at.getTime());
  const seen = new Set<string>();

  const writes: Prisma.PrismaPromise<unknown>[] = [];
  const count = { create: 0, update: 0, same: 0, skipped: 0, dup: 0 };

  parsed.forEach((p, i) => {
    const key = p.document ?? normName(p.name);
    const warn = p.warnings.length ? `  ⚠ ${p.warnings.join('; ')}` : '';
    if (seen.has(key)) {
      count.dup += 1;
      console.log(`  DUPLICADA   ${p.name} (se usa la respuesta más reciente)`);
      return;
    }
    seen.add(key);
    if (p.document && SKIP.has(p.document)) {
      count.skipped += 1;
      console.log(`  OMITIDO     ${p.name}: excluido con --skip`);
      return;
    }
    if (!p.authorized) {
      count.skipped += 1;
      console.log(`  OMITIDO     ${p.name}: no autorizó el tratamiento de datos`);
      return;
    }

    const match = (p.document && byDoc.get(p.document)) || byName.get(normName(p.name)) || null;
    const how = match ? (p.document && byDoc.get(p.document) === match ? 'documento' : 'NOMBRE') : '';

    if (!match) {
      const phone = p.phone && !phonesInUse.has(p.phone) ? p.phone : placeholderFor(p.document, i);
      if (p.phone && phone !== p.phone) p.warnings.push('teléfono ya lo usa otro cliente (hermanos/acudiente)');
      phonesInUse.add(phone);
      count.create += 1;
      console.log(`  CREAR       ${p.name}${isPlaceholder(phone) ? ' (sin teléfono)' : ''}${p.warnings.length ? `  ⚠ ${p.warnings.join('; ')}` : ''}`);
      writes.push(
        prisma.barberCustomer.create({
          data: {
            tenantId: branch.tenantId,
            branchId: branch.id,
            name: p.name,
            phone,
            email: p.email,
            notes: p.notes,
            tags: [TAG],
            intake: p.intake,
            createdAt: p.at,
          },
        }),
      );
      return;
    }

    const data: Prisma.BarberCustomerUpdateInput = {};
    const changes: string[] = [];
    // Una ficha que escribió ESTE script (source google-form) se puede refrescar
    // si el mapeo cambió; la que llegó por el sitio de Lynko nunca se toca.
    const ownIntake = (match.intake as { source?: string } | null)?.source === 'google-form';
    const writable = match.intake == null || ownIntake;
    if (match.intake == null) {
      data.intake = p.intake;
      changes.push('ficha');
    } else if (ownIntake && stableJson(match.intake) !== stableJson(p.intake)) {
      data.intake = p.intake;
      changes.push('ficha (refrescada)');
    }
    if (isPlaceholder(match.phone) && p.phone) {
      if (phonesInUse.has(p.phone)) changes.push('⚠ teléfono no: ya lo usa otro cliente');
      else {
        data.phone = p.phone;
        phonesInUse.delete(match.phone);
        phonesInUse.add(p.phone);
        changes.push('teléfono');
      }
    }
    if (!match.email && p.email) {
      data.email = p.email;
      changes.push('correo');
    }
    const notes = mergeNotes(match.notes, p.notes);
    if (notes !== (match.notes ?? '') && writable) {
      data.notes = notes;
      changes.push('notas');
    }
    if (!match.tags.includes(TAG) && writable) {
      data.tags = [...match.tags, TAG];
    }
    const realChanges = changes.filter((c) => !c.startsWith('⚠'));
    if (!realChanges.length) {
      count.same += 1;
      console.log(`  igual       ${p.name}${changes.length ? `  ${changes.join('; ')}` : ''}`);
      return;
    }
    count.update += 1;
    const label = match.name !== p.name ? ` ← "${match.name}"` : '';
    console.log(`  ACTUALIZAR  ${p.name}${label} [por ${how}] (${changes.join(', ')})${warn}`);
    writes.push(prisma.barberCustomer.update({ where: { id: match.id }, data }));
  });

  console.log(
    `\n${parsed.length} respuestas → ${count.create} nuevos, ${count.update} actualizados, ` +
      `${count.same} sin cambios, ${count.skipped} omitidos, ${count.dup} duplicadas.`,
  );
  console.log('[por NOMBRE] = emparejado sin documento: revisa que sea la misma persona antes del --commit.');

  if (!COMMIT) {
    console.log('\nSIMULACIÓN: no se escribió nada. Repite con --commit.');
    return;
  }
  await prisma.$transaction(writes);
  console.log(`\nGUARDADO: ${writes.length} escrituras en una sola transacción.`);
}

main()
  .catch((err) => {
    console.error((err as Error).message);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
