import { Prisma } from '@prisma/client';
import {
  addMin,
  atCO,
  dayCO,
  pad,
  roundTo,
  seedExpenses,
  SeedContext,
  syncBarberCustomerCounters,
  trend,
  weekdayCO,
} from './seed-context';

/**
 * Agenda y reservas en sus tres modos. Servicios sale de la barbería de
 * `scripts/seed-demo-showcase.ts`; gimnasio, del preset `scripts/demo/presets/
 * gimnasio.json`; canchas es nuevo (no había preset).
 */

type Hours = Record<string, { start: string; end: string }[]>;
type BookingMode = 'services' | 'resources' | 'fitness';

async function seedAgendaSettings(
  ctx: SeedContext,
  opts: { mode: BookingMode; slug: string; name: string; hours: Hours; tagline: string; highlights: string[]; theme: [string, string, string] },
) {
  await ctx.prisma.barberSettings.create({
    data: {
      tenantId: ctx.tenantId,
      branchId: ctx.branchId,
      phone: '3000000000',
      city: 'Bogotá',
      neighborhood: 'Barrio Demo',
      bookingSlug: opts.slug,
      bookingMode: opts.mode,
      businessHours: opts.hours,
      shortName: opts.name,
      tagline: opts.tagline,
      heroTitle: opts.name,
      heroDescription: 'Reserva en línea en menos de un minuto.',
      description: `${opts.name}: cuenta de demostración de Lynko.`,
      highlights: opts.highlights,
      themePrimaryColor: opts.theme[0],
      themeAccentColor: opts.theme[1],
      themeInkColor: opts.theme[2],
      themeLogoMode: 'initials',
    },
  });
}

const open = (start: string, end: string) => [{ start, end }];

function demoCustomers(ctx: SeedContext, n: number, phonePrefix: string) {
  return Array.from({ length: n }, (_, i) => ({
    id: `${ctx.tenantId}-cli-${pad(i + 1)}`,
    name: `Cliente Demo ${pad(i + 1)}`,
    phone: `${phonePrefix}${pad(i + 1, 10 - phonePrefix.length)}`,
    weight: i < Math.ceil(n * 0.2) ? 6 : i < Math.ceil(n * 0.5) ? 2 : 1,
  }));
}

// ─── Servicios (barbería / estética) ─────────────────────────────────────────

const SERVICES: { name: string; category: string; price: number; dur: number; weight: number; desc: string }[] = [
  { name: 'Corte clásico', category: 'Cortes', price: 25000, dur: 30, weight: 10, desc: 'Tijera y máquina, lavado incluido.' },
  { name: 'Corte + barba', category: 'Cortes', price: 38000, dur: 45, weight: 8, desc: 'Corte completo con perfilado de barba.' },
  { name: 'Fade / degradado', category: 'Cortes', price: 30000, dur: 40, weight: 7, desc: 'Degradado a navaja con acabado.' },
  { name: 'Arreglo de barba', category: 'Barba', price: 15000, dur: 20, weight: 5, desc: 'Perfilado y toalla caliente.' },
  { name: 'Cejas', category: 'Cuidado', price: 10000, dur: 15, weight: 3, desc: 'Perfilado con cuchilla.' },
  { name: 'Mascarilla facial', category: 'Cuidado', price: 22000, dur: 25, weight: 1, desc: 'Limpieza con mascarilla negra.' },
  { name: 'Tinte / color', category: 'Color', price: 60000, dur: 75, weight: 1, desc: 'Color completo o mechas.' },
];

export async function seedAgendaServicesDemo(ctx: SeedContext, slug: string): Promise<void> {
  const { prisma, rnd, now } = ctx;
  const t = { tenantId: ctx.tenantId, branchId: ctx.branchId };

  await seedAgendaSettings(ctx, {
    mode: 'services',
    slug,
    name: 'Barbería Demo',
    hours: {
      monday: [],
      tuesday: open('09:00', '19:00'),
      wednesday: open('09:00', '19:00'),
      thursday: open('09:00', '19:00'),
      friday: open('09:00', '20:00'),
      saturday: open('08:00', '20:00'),
      sunday: open('10:00', '15:00'),
    },
    tagline: 'Cortes clásicos y modernos',
    highlights: ['Reserva en línea', 'Toalla caliente', 'Sin filas'],
    theme: ['#c2410c', '#facc15', '#1c1917'],
  });
  const HOURS_BY_DOW: ([number, number] | null)[] = [[10, 15], null, [9, 19], [9, 19], [9, 19], [9, 20], [8, 20]];

  const services: { id: string; price: number; cost: number; dur: number; weight: number }[] = [];
  await prisma.barberService.createMany({
    data: SERVICES.map((s, i) => {
      const id = `${ctx.tenantId}-svc-${i}`;
      const cost = roundTo(s.price * 0.18, 500);
      services.push({ id, price: s.price, cost, dur: s.dur, weight: s.weight });
      return { id, ...t, name: s.name, description: s.desc, category: s.category, durationMin: s.dur, priceCOP: s.price, costCOP: cost, sortOrder: i };
    }),
  });

  const STAFF_COLORS = ['#f97316', '#3b82f6'];
  const staff: string[] = [];
  for (let i = 0; i < STAFF_COLORS.length; i++) {
    const id = `${ctx.tenantId}-staff-${i + 1}`;
    staff.push(id);
    await prisma.barberStaff.create({
      data: { id, ...t, name: `Barbero Demo ${i + 1}`, color: STAFF_COLORS[i], sortOrder: i, services: { create: services.map((s) => ({ serviceId: s.id })) } },
    });
  }

  const customers = demoCustomers(ctx, 40, '30000');
  await prisma.barberCustomer.createMany({
    data: customers.map((c) => ({ id: c.id, ...t, name: c.name, phone: c.phone, createdAt: atCO(now, ctx.days + 2, 9) })),
  });

  const appts: Prisma.BarberAppointmentCreateManyInput[] = [];
  const events: Prisma.BarberAppointmentEventCreateManyInput[] = [];
  let seq = 0;
  // Historia hacia atrás y una semana adelante. Negativo = futuro.
  for (let d = ctx.days; d >= -7; d--) {
    const hours = HOURS_BY_DOW[weekdayCO(now, d)];
    if (!hours) continue;
    const fill = d > 0 ? 0.65 * trend(ctx, d) : d === 0 ? 0.7 : Math.max(0.15, 0.55 - 0.07 * -d);
    for (const staffId of staff) {
      let cursor = hours[0] * 60 + rnd.pick([0, 15, 30]);
      while (cursor < hours[1] * 60 - 20) {
        const svc = rnd.weighted(services);
        if (!rnd.chance(fill)) {
          cursor += 30;
          continue;
        }
        const start = atCO(now, d, 0, cursor);
        const end = addMin(start, svc.dur);
        cursor += svc.dur + rnd.pick([0, 0, 5, 10, 15]);
        if (cursor > hours[1] * 60) break;

        const past = end.getTime() < now.getTime();
        const id = `${ctx.tenantId}-appt-${pad(++seq, 5)}`;
        const customer = rnd.weighted(customers);
        const source = rnd.chance(0.35) ? 'public' : 'manual';
        let status: string;
        if (past) status = rnd.chance(0.05) ? 'CANCELLED' : 'COMPLETED';
        else status = source === 'public' && rnd.chance(0.3) ? 'PENDING' : rnd.chance(0.5) ? 'CONFIRMED' : 'SCHEDULED';
        const completed = status === 'COMPLETED';

        appts.push({
          id, ...t, customerId: customer.id, serviceId: svc.id, staffId,
          scheduledAt: start, scheduledEnd: end, status, source,
          servedAt: completed ? start : null,
          priceCOP: completed ? svc.price : null,
          costCOP: completed ? svc.cost : null,
          cancelReason: status === 'CANCELLED' ? 'El cliente reprogramó' : null,
          createdAt: addMin(start, -rnd.int(60, 4 * 24 * 60)),
        });
        if (completed) {
          events.push({ ...t, appointmentId: id, kind: 'COMPLETED', summary: `Servicio prestado · $${svc.price.toLocaleString('es-CO')}`, detail: { servedAt: start.toISOString(), priceCOP: svc.price, costCOP: svc.cost }, userId: ctx.ownerId, userName: ctx.ownerName, occurredAt: end });
        }
      }
    }
  }
  await prisma.barberAppointment.createMany({ data: appts });
  await prisma.barberAppointmentEvent.createMany({ data: events });
  await syncBarberCustomerCounters(ctx);

  await seedExpenses(ctx, [
    { category: 'RENT', concept: 'Arriendo local', amountCOP: 1500000, dayOfMonth: 1 },
    { category: 'UTILITIES', concept: 'Luz, agua e internet', amountCOP: 260000, dayOfMonth: 12, jitter: 0.1 },
    { category: 'OPERATIONS', concept: 'Cuchillas, talco y toallas', amountCOP: 180000, everyDays: 14, jitter: 0.2 },
  ]);
}

// ─── Canchas (recursos por bloque de horas) ──────────────────────────────────

const COURTS: { name: string; desc: string; price: number; options: { minutes: number; priceCOP: number }[]; weight: number; color: string }[] = [
  { name: 'Cancha sintética fútbol 5 · A', desc: 'Grama sintética, iluminación LED, 5 contra 5.', price: 90000, options: [{ minutes: 90, priceCOP: 130000 }, { minutes: 120, priceCOP: 170000 }], weight: 5, color: '#16a34a' },
  { name: 'Cancha sintética fútbol 5 · B', desc: 'Grama sintética, techada.', price: 90000, options: [{ minutes: 90, priceCOP: 130000 }, { minutes: 120, priceCOP: 170000 }], weight: 4, color: '#22c55e' },
  { name: 'Cancha fútbol 8', desc: 'Cancha grande para 8 contra 8.', price: 150000, options: [{ minutes: 90, priceCOP: 215000 }], weight: 2, color: '#0ea5e9' },
  { name: 'Cancha de pádel', desc: 'Cristal panorámico, raquetas en préstamo.', price: 60000, options: [{ minutes: 90, priceCOP: 85000 }], weight: 3, color: '#f59e0b' },
];

export async function seedAgendaResourcesDemo(ctx: SeedContext, slug: string): Promise<void> {
  const { prisma, rnd, now } = ctx;
  const t = { tenantId: ctx.tenantId, branchId: ctx.branchId };

  await seedAgendaSettings(ctx, {
    mode: 'resources',
    slug,
    name: 'Canchas Demo',
    hours: {
      monday: open('14:00', '23:00'),
      tuesday: open('14:00', '23:00'),
      wednesday: open('14:00', '23:00'),
      thursday: open('14:00', '23:00'),
      friday: open('14:00', '23:59'),
      saturday: open('08:00', '23:59'),
      sunday: open('08:00', '20:00'),
    },
    tagline: 'Reserva tu cancha en un minuto',
    highlights: ['Reserva en línea', 'Pago por bloque', 'Iluminación LED'],
    theme: ['#16a34a', '#facc15', '#052e16'],
  });
  // [desde, hasta) en horas locales por día de la semana (0 = domingo).
  const HOURS_BY_DOW: [number, number][] = [[8, 20], [14, 23], [14, 23], [14, 23], [14, 23], [14, 24], [8, 24]];

  const courts: { id: string; price: number; options: { minutes: number; priceCOP: number }[]; weight: number }[] = [];
  await prisma.barberService.createMany({
    data: COURTS.map((c, i) => {
      const id = `${ctx.tenantId}-court-${i + 1}`;
      courts.push({ id, price: c.price, options: c.options, weight: c.weight });
      return { id, ...t, name: c.name, description: c.desc, category: 'Canchas', durationMin: 60, priceCOP: c.price, durationOptions: c.options, color: c.color, sortOrder: i };
    }),
  });

  const customers = demoCustomers(ctx, 30, '30200');
  await prisma.barberCustomer.createMany({
    data: customers.map((c) => ({ id: c.id, ...t, name: c.name, phone: c.phone, createdAt: atCO(now, ctx.days + 2, 9) })),
  });

  const appts: Prisma.BarberAppointmentCreateManyInput[] = [];
  let seq = 0;
  for (let d = ctx.days; d >= -7; d--) {
    const [from, to] = HOURS_BY_DOW[weekdayCO(now, d)];
    const weekend = [0, 6].includes(weekdayCO(now, d));
    for (const court of courts) {
      let cursor = from * 60;
      while (cursor < to * 60 - 60) {
        // Se llena de noche y los fines de semana; de día entre semana casi nada.
        const hour = cursor / 60;
        const peak = hour >= 18 || weekend;
        const fill = (peak ? 0.7 : 0.2) * (d > 0 ? trend(ctx, d) : d === 0 ? 1 : Math.max(0.3, 1 - 0.1 * -d));
        if (!rnd.chance(fill)) {
          cursor += 60;
          continue;
        }
        const block = rnd.weighted([{ minutes: 60, price: court.price, weight: 6 }, ...court.options.map((o) => ({ minutes: o.minutes, price: o.priceCOP, weight: 2 }))]);
        if (cursor + block.minutes > to * 60) break;
        const start = atCO(now, d, 0, cursor);
        const end = addMin(start, block.minutes);
        cursor += block.minutes;

        const past = end.getTime() < now.getTime();
        const status = past ? (rnd.chance(0.06) ? 'CANCELLED' : 'COMPLETED') : rnd.chance(0.6) ? 'CONFIRMED' : 'SCHEDULED';
        const completed = status === 'COMPLETED';
        appts.push({
          id: `${ctx.tenantId}-res-${pad(++seq, 5)}`, ...t,
          customerId: rnd.weighted(customers).id, serviceId: court.id, staffId: null,
          scheduledAt: start, scheduledEnd: end, status,
          source: rnd.chance(0.5) ? 'public' : 'manual',
          servedAt: completed ? start : null,
          priceCOP: completed ? block.price : null,
          costCOP: completed ? 0 : null,
          cancelReason: status === 'CANCELLED' ? 'Lluvia, se reprogramó' : null,
          createdAt: addMin(start, -rnd.int(120, 5 * 24 * 60)),
        });
      }
    }
  }
  await prisma.barberAppointment.createMany({ data: appts });
  await syncBarberCustomerCounters(ctx);

  await seedExpenses(ctx, [
    { category: 'RENT', concept: 'Arriendo del lote', amountCOP: 4500000, dayOfMonth: 1 },
    { category: 'UTILITIES', concept: 'Energía (iluminación)', amountCOP: 950000, dayOfMonth: 12, jitter: 0.1 },
    { category: 'OPERATIONS', concept: 'Mantenimiento de grama y mallas', amountCOP: 350000, everyDays: 14, jitter: 0.2 },
  ]);
}

// ─── Gimnasio (clases con cupo, planes y paquetes) ───────────────────────────

const GYM = {
  hours: {
    monday: open('05:30', '21:00'),
    tuesday: open('05:30', '21:00'),
    wednesday: open('05:30', '21:00'),
    thursday: open('05:30', '21:00'),
    friday: open('05:30', '20:00'),
    saturday: open('07:00', '13:00'),
    sunday: [],
  } as Hours,
  staff: [
    { name: 'Coach Demo 1', color: '#f97316' },
    { name: 'Coach Demo 2', color: '#3b82f6' },
  ],
  classes: [
    { name: 'CrossFit', description: 'Entrenamiento funcional de alta intensidad.', durationMin: 60, capacity: 12, priceCOP: 25000, color: '#ea580c',
      slots: [[1, '06:00', 0], [3, '06:00', 0], [5, '06:00', 0], [1, '18:00', 1], [2, '18:00', 1], [3, '18:00', 1], [4, '18:00', 1]] as [number, string, number][] },
    { name: 'Funcional', description: 'Fuerza y movilidad para todos los niveles.', durationMin: 50, capacity: 10, priceCOP: 20000, color: '#3b82f6',
      slots: [[2, '07:00', 1], [4, '07:00', 1], [6, '08:00', 0]] as [number, string, number][] },
    { name: 'Cardio y core', description: 'Resistencia y abdomen en 45 minutos.', durationMin: 45, capacity: 15, priceCOP: 18000, color: '#22c55e',
      slots: [[1, '19:00', 0], [3, '19:00', 0]] as [number, string, number][] },
  ],
  plans: [
    { name: 'Plan mensual ilimitado', kind: 'PLAN', priceCOP: 140000, validityDays: 30, description: 'Todas las clases del mes.' },
    { name: 'Plan 12 clases al mes', kind: 'PLAN', priceCOP: 110000, validityDays: 30, sessionsPerMonth: 12, description: 'Hasta 12 clases por mes de plan.' },
    { name: 'Paquete 10 clases', kind: 'PACKAGE', priceCOP: 160000, validityDays: 60, sessionsIncluded: 10, description: '10 clases para usar en 60 días.' },
  ] as { name: string; kind: 'PLAN' | 'PACKAGE'; priceCOP: number; validityDays: number; description: string; sessionsPerMonth?: number; sessionsIncluded?: number }[],
  customers: [
    { plan: 0, startedDaysAgo: 12, paid: 'full', attendance: 0.8 },
    { plan: 0, startedDaysAgo: 27, paid: 'full', attendance: 0.6 },
    { plan: 1, startedDaysAgo: 8, paid: 'full', attendance: 0.7 },
    { plan: 1, startedDaysAgo: 20, paid: 'partial', attendance: 0.5 },
    { plan: 2, startedDaysAgo: 15, paid: 'full', attendance: 0.4 },
    { plan: 0, startedDaysAgo: 29, paid: 'full', attendance: 0.3 },
    { plan: 1, startedDaysAgo: 3, paid: 'none', attendance: 0.6 },
    { plan: 0, startedDaysAgo: 18, paid: 'full', attendance: 0.5 },
    { plan: null, startedDaysAgo: 0, paid: 'none', attendance: 0.2 },
    { plan: null, startedDaysAgo: 0, paid: 'none', attendance: 0.2 },
  ] as { plan: number | null; startedDaysAgo: number; paid: 'full' | 'partial' | 'none'; attendance: number }[],
};

export async function seedAgendaFitnessDemo(ctx: SeedContext, slug: string): Promise<void> {
  const { prisma, rnd, now } = ctx;
  const t = { tenantId: ctx.tenantId, branchId: ctx.branchId };
  const owner = { userId: ctx.ownerId, userName: ctx.ownerName };

  await seedAgendaSettings(ctx, {
    mode: 'fitness',
    slug,
    name: 'Gimnasio Demo',
    hours: GYM.hours,
    tagline: 'Reserva tu clase en un minuto',
    highlights: ['Reserva en línea', 'Cupos por clase', 'Planes y paquetes'],
    theme: ['#ea580c', '#facc15', '#1c1917'],
  });

  const staffIds: string[] = [];
  for (const [i, s] of GYM.staff.entries()) {
    const id = `${ctx.tenantId}-staff-${i + 1}`;
    staffIds.push(id);
    await prisma.barberStaff.create({ data: { id, ...t, name: s.name, color: s.color, sortOrder: i } });
  }

  // Clases (servicios CLASS) y su horario semanal.
  const classes: { id: string; def: (typeof GYM.classes)[number]; scheduleIds: string[] }[] = [];
  let order = 0;
  for (const [i, c] of GYM.classes.entries()) {
    const id = `${ctx.tenantId}-class-${i + 1}`;
    await prisma.barberService.create({
      data: { id, ...t, name: c.name, description: c.description, kind: 'CLASS', durationMin: c.durationMin, priceCOP: c.priceCOP, capacity: c.capacity, color: c.color, category: 'Clases', sortOrder: order++ },
    });
    await prisma.barberStaffService.createMany({ data: staffIds.map((staffId) => ({ staffId, serviceId: id })) });
    const scheduleIds: string[] = [];
    const schedules: Prisma.BarberClassScheduleCreateManyInput[] = c.slots.map(([weekday, time, coach], j) => {
      const sid = `${ctx.tenantId}-sch-${i + 1}-${j + 1}`;
      scheduleIds.push(sid);
      return { id: sid, ...t, serviceId: id, staffId: staffIds[coach] ?? null, weekday, startTime: time, durationMin: c.durationMin, capacity: c.capacity, activeFrom: dayCO(now, 60) };
    });
    await prisma.barberClassSchedule.createMany({ data: schedules });
    classes.push({ id, def: c, scheduleIds });
  }

  // Planes y paquetes.
  const planIds: string[] = [];
  await prisma.barberService.createMany({
    data: GYM.plans.map((p, i) => {
      const id = `${ctx.tenantId}-plan-${i + 1}`;
      planIds.push(id);
      return { id, ...t, name: p.name, description: p.description, kind: p.kind, durationMin: 60, priceCOP: p.priceCOP, validityDays: p.validityDays, sessionsPerMonth: p.sessionsPerMonth ?? null, sessionsIncluded: p.sessionsIncluded ?? null, category: 'Planes', sortOrder: order++ };
    }),
  });

  const customers = GYM.customers.map((c, i) => ({
    id: `${ctx.tenantId}-cli-${pad(i + 1)}`,
    name: `Cliente Demo ${pad(i + 1)}`,
    phone: `3009${pad(i + 1, 6)}`,
    def: c,
  }));
  await prisma.barberCustomer.createMany({ data: customers.map((c) => ({ id: c.id, ...t, name: c.name, phone: c.phone })) });

  // Cobros de plan y sus pagos.
  const chargeByCustomer = new Map<string, string>();
  const METHODS = ['CASH', 'NEQUI', 'TRANSFER', 'DAVIPLATA'];
  for (const [i, c] of customers.entries()) {
    if (c.def.plan === null) continue;
    const p = GYM.plans[c.def.plan];
    const chargeId = `${ctx.tenantId}-chg-${pad(i + 1)}`;
    const partial = c.def.paid === 'partial';
    await prisma.barberCharge.create({
      data: {
        id: chargeId, ...t, customerId: c.id, serviceId: planIds[c.def.plan],
        concept: p.name, totalCOP: p.priceCOP,
        chargedAt: atCO(now, c.def.startedDaysAgo, 9),
        startsOn: dayCO(now, c.def.startedDaysAgo),
        endsOn: dayCO(now, c.def.startedDaysAgo - p.validityDays + 1),
        dueOn: c.def.paid !== 'full' ? dayCO(now, -3) : null,
        sessionsTotal: p.sessionsIncluded ?? null,
        sessionsPerMonth: p.sessionsPerMonth ?? null,
        ...owner,
      },
    });
    chargeByCustomer.set(c.id, chargeId);
    if (c.def.paid !== 'none') {
      await prisma.barberPayment.create({
        data: {
          ...t, chargeId,
          amountCOP: partial ? roundTo(p.priceCOP / 2, 1000) : p.priceCOP,
          method: METHODS[i % METHODS.length],
          paidAt: atCO(now, c.def.startedDaysAgo, 9, 5),
          ...owner,
        },
      });
    }
  }

  // Sesiones de clase: 7 días atrás hasta 14 adelante, con asistentes.
  const sessions: Prisma.BarberClassSessionCreateManyInput[] = [];
  const attendees: Prisma.BarberAppointmentCreateManyInput[] = [];
  let sessionCount = 0;
  for (const cls of classes) {
    for (const [j, [weekday, time, coach]] of cls.def.slots.entries()) {
      for (let offset = -7; offset <= 14; offset++) {
        const daysAgo = -offset;
        if (weekdayCO(now, daysAgo) !== weekday) continue;
        const [h, m] = time.split(':').map(Number);
        const startsAt = atCO(now, daysAgo, h, m);
        const endsAt = addMin(startsAt, cls.def.durationMin);
        const sessionId = `${ctx.tenantId}-ses-${++sessionCount}`;
        const staffId = staffIds[coach] ?? null;
        sessions.push({ id: sessionId, ...t, scheduleId: cls.scheduleIds[j], serviceId: cls.id, staffId, startsAt, endsAt, capacity: cls.def.capacity });

        const past = endsAt.getTime() < now.getTime();
        let taken = 0;
        for (const c of customers) {
          // Solo quien ya había empezado su plan ese día puede estar anotado.
          if (c.def.plan !== null && c.def.startedDaysAgo < daysAgo) continue;
          if (rnd.next() > c.def.attendance * (past ? 0.55 : 0.4)) continue;
          if (taken >= cls.def.capacity) break;
          taken++;
          const chargeId = chargeByCustomer.get(c.id) ?? null;
          attendees.push({
            ...t,
            customerId: c.id, serviceId: cls.id, staffId,
            scheduledAt: startsAt, scheduledEnd: endsAt, classSessionId: sessionId,
            coveredByChargeId: chargeId,
            status: past ? (rnd.chance(0.1) ? 'NO_SHOW' : 'COMPLETED') : 'CONFIRMED',
            servedAt: past ? startsAt : null,
            priceCOP: past ? (chargeId ? 0 : cls.def.priceCOP) : null,
            costCOP: past ? 0 : null,
            source: rnd.chance(0.4) ? 'public' : 'manual',
          });
        }
      }
    }
  }
  await prisma.barberClassSession.createMany({ data: sessions });
  await prisma.barberAppointment.createMany({ data: attendees });
  await syncBarberCustomerCounters(ctx);

  await seedExpenses(ctx, [
    { category: 'RENT', concept: 'Arriendo del local', amountCOP: 3200000, dayOfMonth: 1 },
    { category: 'UTILITIES', concept: 'Luz, agua e internet', amountCOP: 380000, dayOfMonth: 12, jitter: 0.1 },
    { category: 'PAYROLL', concept: 'Pago coaches', amountCOP: 2400000, dayOfMonth: 15 },
  ]);
}
