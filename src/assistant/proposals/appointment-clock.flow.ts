import { BadRequestException, Injectable } from '@nestjs/common';
import { calendarDayCO, dayEndCO, dayStartCO } from '../../common/date.util';
import { CaptureOrigin } from '../../common/capture-origin';
import { PrismaService } from '../../prisma/prisma.service';
import {
  BarberAppointmentClockService,
  LaneFollowUp,
} from '../../barber/modules/appointments/barber-appointment-clock.service';
import {
  OPEN_STATUS_VARIANTS,
  isInProgressStatus,
  isOpenStatus,
} from '../../barber/shared/appointment-status';
import { findSlotClashes } from '../../barber/shared/slot-conflict';
import { AssistantScopeService } from '../assistant-scope.service';
import { AgentIntent } from '../intents/intent-resolver.service';
import {
  ClockAction,
  ClockHour,
  parseClockMessage,
  parseHour,
  parseMinutes,
} from './appointment-clock-capture';
import { normalizeCommand } from './proposal-commands';
import {
  FlowExecution,
  FlowPayload,
  FlowStep,
  ProposalFlow,
  ProposalScope,
  askStep,
  pickOption,
} from './proposal-flow';

const MINUTE = 60_000;
/** El mismo tope de la pantalla: más que esto no es "se corrió". */
const MAX_SHIFT = 240;
const MAX_OPTIONS = 8;
const WITH_NEXT = 'with_next';

/** Una cita con la hora que tenía al armar el borrador. */
interface Target {
  id: string;
  name: string;
  scheduledAt: string;
}

/** Solo valores resueltos. La frase original no se guarda. */
export interface ClockPayload extends FlowPayload {
  action: ClockAction;
  /** Cuándo lo escribió: confirmar dos minutos después no corre la hora. */
  askedAt: string;
  who?: string;
  many?: boolean;
  hour?: ClockHour;
  minutes?: number;
  branchIdChosen?: string;
  branchName?: string;
  /** Elegidas en el menú o resueltas por el nombre. */
  ids?: string[];
  withNext?: boolean;
  targets?: Target[];
  /** Hora real de Empezar o Terminar. */
  at?: string;
}

type Row = Awaited<ReturnType<AppointmentClockFlow['today']>>[number];

const timeCO = (date: Date | string) =>
  new Date(date)
    .toLocaleTimeString('es-CO', {
      timeZone: 'America/Bogota',
      hour: 'numeric',
      minute: '2-digit',
      hour12: true,
    })
    // Node separa "p. m." con un espacio que WhatsApp muestra raro.
    .replace(/\s/g, ' ');

const nameOf = (row: { customer: { name: string } | null }) =>
  row.customer?.name.trim() || 'sin cliente';

const labelOf = (row: Row) =>
  `${timeCO(row.scheduledAt)} · ${nameOf(row)} · ${row.service.name}${row.staff ? ` con ${row.staff.name}` : ''}`;

/** Todas las palabras dichas están en el nombre: "juan p" no es "juana". */
function matches(name: string | undefined, who: string): boolean {
  if (!name) return false;
  const words = normalizeCommand(name).split(/\s+/);
  return who.split(' ').every((word) => words.includes(word));
}

/** "Las 3" sin decir mañana o tarde es la más cercana a `near`. */
export function resolveHour(
  day: string,
  { hour, minute, meridian }: ClockHour,
  near: Date,
): Date {
  const hours =
    hour > 12 || hour === 0
      ? [hour]
      : meridian
        ? [(hour % 12) + (meridian === 'pm' ? 12 : 0)]
        : [hour % 12, (hour % 12) + 12];
  const start = dayStartCO(day).getTime();
  const distance = (at: number) => Math.abs(at - near.getTime());
  const [best] = hours
    .map((h) => start + (h * 60 + minute) * MINUTE)
    .sort((a, b) => distance(a) - distance(b));
  return new Date(best);
}

const VERB: Record<ClockAction, string> = {
  start: 'empezar',
  finish: 'terminar',
  shift: 'correr',
};

/**
 * "Empieza la cita de Juan", "terminé con Ana", "corre las de Sergio 15 minutos".
 *
 * Solo citas de HOY que existen. Si el nombre no aparece o aparece dos veces, se
 * muestran las reales y se pregunta. Se ejecuta con el servicio de los botones
 * Empezar, Terminar y Correr: mismas reglas, y el precio nunca cambia.
 */
@Injectable()
export class AppointmentClockFlow implements ProposalFlow<ClockPayload> {
  readonly kind = 'appointment_clock';
  readonly intent: AgentIntent = 'capture_appointment';
  readonly permission = 'barber:appointments:write';
  readonly permissionDenied = 'Tu usuario no tiene permiso para mover citas.';
  readonly words = { this: 'este', verb: 'hacerlo', the: 'el' };

  constructor(
    private readonly prisma: PrismaService,
    private readonly scope: AssistantScopeService,
    private readonly clock: BarberAppointmentClockService,
  ) {}

  guard(scope: ProposalScope): string | null {
    return (scope.business.vertical?.code ?? '').toLowerCase() === 'barber'
      ? null
      : `${scope.business.name} no maneja agenda de citas.`;
  }

  start(message: string): ClockPayload {
    const parsed = parseClockMessage(message);
    return {
      action: parsed.action,
      askedAt: new Date().toISOString(),
      ...(parsed.who ? { who: parsed.who } : {}),
      ...(parsed.many ? { many: true } : {}),
      ...(parsed.hour ? { hour: parsed.hour } : {}),
      ...(parsed.minutes ? { minutes: parsed.minutes } : {}),
    };
  }

  applyAnswer(payload: ClockPayload, message: string): ClockPayload | null {
    const done = { ...payload, options: undefined };
    switch (payload.awaiting) {
      case 'branch': {
        const picked = pickOption(message, payload.options ?? []);
        return picked
          ? { ...done, branchIdChosen: picked.value, branchName: picked.label }
          : null;
      }
      case 'appointment': {
        const picked = pickOption(message, payload.options ?? []);
        return picked ? { ...done, ids: picked.value.split(',') } : null;
      }
      case 'minutes': {
        const minutes = parseMinutes(message);
        const hour = parseHour(message);
        if (minutes) return { ...done, minutes, hour: undefined };
        return hour ? { ...done, hour } : null;
      }
      case 'next': {
        const picked = pickOption(message, payload.options ?? []);
        return picked?.value === WITH_NEXT ? { ...done, withNext: true } : null;
      }
      default:
        return null;
    }
  }

  async next(
    current: ClockPayload,
    scope: ProposalScope,
    rowBranchId: string | null,
  ): Promise<FlowStep<ClockPayload>> {
    const payload = { ...current };
    let branchId = payload.branchIdChosen ?? rowBranchId;
    delete payload.branchIdChosen;

    if (!branchId) {
      const branches = await this.branchesFor(scope);
      if (!branches.length) {
        return {
          type: 'abort',
          text: 'Tu usuario no tiene ninguna sede con agenda.',
        };
      }
      if (branches.length > 1) {
        return askStep(
          payload,
          null,
          'branch',
          '¿En cuál sede?',
          branches.map((b) => ({ value: b.id, label: b.name })),
        );
      }
      branchId = branches[0].id;
    }

    const rows = await this.today(scope.business.id, branchId, payload.action);
    if (!rows.length) {
      return {
        type: 'abort',
        text: `Hoy no hay citas por ${VERB[payload.action]}.`,
      };
    }

    // ── Cuál ────────────────────────────────────────────────────────────────
    let chosen = rows.filter((r) => payload.ids?.includes(r.id));
    if (!chosen.length) {
      const found = this.find(rows, payload);
      if (found.length === 1) chosen = found[0].rows;
      else {
        const said = payload.who
          ? `No encontré una cita de "${payload.who}" por ${VERB[payload.action]} hoy. `
          : '';
        const options = (
          found.length
            ? found
            : rows.map((r) => ({ rows: [r], label: labelOf(r) }))
        ).slice(0, MAX_OPTIONS);
        return askStep(
          payload,
          branchId,
          'appointment',
          `${found.length ? '' : said}¿Cuál quieres ${VERB[payload.action]}?`,
          options.map((o) => ({
            value: o.rows.map((r) => r.id).join(','),
            label: o.label,
          })),
        );
      }
    }
    payload.ids = chosen.map((r) => r.id);
    const now = new Date(payload.askedAt);
    const today = calendarDayCO(now);

    // ── A qué hora ──────────────────────────────────────────────────────────
    if (payload.action !== 'shift') {
      const [row] = chosen;
      const at = payload.hour ? resolveHour(today, payload.hour, now) : now;
      if (at.getTime() > Date.now() + MINUTE) {
        return {
          type: 'abort',
          text: `Las ${timeCO(at)} todavía no llegan. Escríbemelo cuando pase.`,
        };
      }
      const starts = payload.action === 'start';
      const started = row.startedAt ?? row.scheduledAt;
      return this.ready(payload, branchId, chosen, at, [
        `Lynko armó este cambio en la agenda de ${scope.business.name}:`,
        `*${starts ? 'Empezar' : 'Terminar'}* la cita de ${nameOf(row)}`,
        `${row.service.name}${row.staff ? ` con ${row.staff.name}` : ''}`,
        starts
          ? `Estaba agendada a las ${timeCO(row.scheduledAt)}`
          : `Empezó a las ${timeCO(started)}`,
        `${starts ? 'Empieza' : 'Termina'} a las ${timeCO(at)}`,
        'El precio no cambia.',
      ]);
    }

    let minutes = payload.minutes;
    if (!minutes && payload.hour && chosen.length === 1) {
      const from = chosen[0].scheduledAt;
      minutes = Math.round(
        (resolveHour(today, payload.hour, from).getTime() - from.getTime()) /
          MINUTE,
      );
    }
    if (!minutes) {
      return askStep(
        { ...payload, hour: undefined },
        branchId,
        'minutes',
        '¿Cuántos minutos las corro? Por ejemplo: 15 minutos, o 10 minutos antes.',
      );
    }
    if (Math.abs(minutes) > MAX_SHIFT) {
      return {
        type: 'abort',
        text: 'Puedo correr una cita hasta 4 horas. Para moverla más, ajústala en la app.',
      };
    }
    if (chosen.some((r) => +r.scheduledAt + minutes * MINUTE < Date.now())) {
      return {
        type: 'abort',
        text: `Con ${-minutes} minutos menos quedaría a una hora que ya pasó. No cambié nada.`,
      };
    }
    payload.minutes = minutes;

    // Un borrador no puede prometer algo que al confirmar se va a rechazar.
    if (payload.withNext) chosen = this.withNext(rows, chosen, minutes);
    const clash = await this.clashOf(branchId, chosen, minutes);
    if (clash) {
      const cascade = this.withNext(rows, chosen, minutes);
      const fits =
        !payload.withNext &&
        cascade.length > chosen.length &&
        !(await this.clashOf(branchId, cascade, minutes));
      if (!fits) {
        return {
          type: 'abort',
          text: `No la puedo correr: choca con ${clash}. Muévela desde la app.`,
        };
      }
      const extra = cascade.filter((r) => !chosen.includes(r));
      return askStep(
        payload,
        branchId,
        'next',
        `Si la corro, choca con ${clash}. ¿Corro también ${extra.length === 1 ? 'esa' : `las ${extra.length} que siguen`}?`,
        [{ value: WITH_NEXT, label: 'Sí, correrlas también' }],
      );
    }
    return this.ready(payload, branchId, chosen, undefined, [
      `Lynko armó este cambio en la agenda de ${scope.business.name}:`,
      `*Correr ${this.span(minutes)}*`,
      ...chosen.map(
        (r) =>
          `• ${nameOf(r)}: ${timeCO(r.scheduledAt)} → ${timeCO(new Date(+r.scheduledAt + minutes * MINUTE))}`,
      ),
      'El precio no cambia. A los clientes no les aviso.',
    ]);
  }

  summary(payload: ClockPayload): string {
    const targets = payload.targets ?? [];
    const who =
      targets.length > 1
        ? `${targets.length} citas`
        : `la cita de ${targets[0]?.name ?? 'hoy'}`;
    return payload.action === 'shift'
      ? `cambio: correr ${who} ${this.span(payload.minutes ?? 0)}`
      : `cambio: ${VERB[payload.action]} ${who} a las ${timeCO(payload.at ?? payload.askedAt)}`;
  }

  async execute(
    payload: ClockPayload,
    scope: ProposalScope,
    branchId: string,
    code: string,
    origin: CaptureOrigin,
  ): Promise<FlowExecution> {
    const targets = payload.targets ?? [];
    // Si alguien la movió en la app mientras tanto, lo que se aprobó ya no es eso.
    const fresh = await this.prisma.barberAppointment.findMany({
      where: {
        id: { in: targets.map((t) => t.id) },
        tenantId: scope.business.id,
        branchId,
      },
      select: { id: true, status: true, scheduledAt: true },
    });
    const same = targets.every((t) =>
      fresh.some(
        (r) =>
          r.id === t.id &&
          r.scheduledAt.toISOString() === t.scheduledAt &&
          (isOpenStatus(r.status) ||
            (payload.action === 'finish' && isInProgressStatus(r.status))),
      ),
    );
    if (!same) {
      throw new BadRequestException(
        'la cita cambió en la agenda después de armar el borrador. Escríbemelo otra vez.',
      );
    }

    const ctx = await this.scope.contextFor(
      scope.actor,
      scope.business.id,
      branchId,
    );
    if (payload.action === 'shift') {
      const minutes = payload.minutes as number;
      const { appointments, skipped } = await this.clock.shift(
        ctx,
        { ids: targets.map((t) => t.id), minutes },
        origin,
      );
      if (!appointments.length) {
        throw new BadRequestException(
          skipped[0]?.reason ?? 'no se movió ninguna cita.',
        );
      }
      const name = (id: string) => targets.find((t) => t.id === id)?.name;
      return {
        resultRef: appointments[0].id,
        reply: [
          `Listo, del borrador ${code}. Quedaron así:`,
          ...appointments.map(
            (a) => `• ${name(a.id)}: ${timeCO(a.scheduledAt)}`,
          ),
          ...skipped.map((s) => `• ${name(s.id)} no se movió: ${s.reason}`),
        ].join('\n'),
      };
    }

    const [target] = targets;
    const result = await this.clock[payload.action](
      ctx,
      target.id,
      { at: payload.at },
      origin,
    );
    const done = payload.action === 'start' ? 'Empezó' : 'Terminó';
    return {
      resultRef: target.id,
      reply: [
        `Listo. ${done} la cita de ${target.name} a las ${timeCO(payload.at!)}, del borrador ${code}.`,
        ...this.whatFollows(result.followUp),
        ...(payload.action === 'finish'
          ? ['Si falta cobrarla, hazlo en la app: aquí no registro el pago.']
          : []),
      ].join('\n'),
    };
  }

  // ─── Ayudas ───────────────────────────────────────────────────────────────

  private ready(
    payload: ClockPayload,
    branchId: string,
    rows: Row[],
    at: Date | undefined,
    lines: string[],
  ): FlowStep<ClockPayload> {
    return {
      type: 'ready',
      branchId,
      payload: {
        action: payload.action,
        askedAt: payload.askedAt,
        ...(payload.minutes ? { minutes: payload.minutes } : {}),
        ...(at ? { at: at.toISOString() } : {}),
        targets: rows.map((r) => ({
          id: r.id,
          name: nameOf(r),
          scheduledAt: r.scheduledAt.toISOString(),
        })),
      },
      lines: payload.branchName
        ? [lines[0], `Sede: ${payload.branchName}`, ...lines.slice(1)]
        : lines,
    };
  }

  private span(minutes: number): string {
    const n = Math.abs(minutes);
    return `${n} ${n === 1 ? 'minuto' : 'minutos'} ${minutes < 0 ? 'antes' : 'más tarde'}`;
  }

  private whatFollows(followUp: LaneFollowUp | null): string[] {
    if (!followUp) return [];
    const { next, laneFreeAt } = followUp;
    const name = next.customerName ?? 'una cita sin cliente';
    return [
      `Ojo: ${name} está a las ${timeCO(next.scheduledAt)} y esta termina a las ${timeCO(laneFreeAt)}`.replace(
        /\.?$/,
        '.',
      ),
      ...(next.customerName
        ? [`Para moverla, escribe: corre la cita de ${name} 10 minutos`]
        : []),
    ];
  }

  /**
   * A quién se refiere. "Las de Sergio" mira primero a quien atiende; "la cita de
   * Juan", al cliente. Cada resultado es algo que se puede elegir.
   */
  private find(
    rows: Row[],
    { who, many, action }: ClockPayload,
  ): Array<{ rows: Row[]; label: string }> {
    const one = (r: Row) => ({ rows: [r], label: labelOf(r) });
    if (!who) return rows.length === 1 ? [one(rows[0])] : rows.map(one);
    const clients = rows.filter((r) => matches(r.customer?.name, who)).map(one);
    const staffIds = [
      ...new Set(
        rows.filter((r) => matches(r.staff?.name, who)).map((r) => r.staffId),
      ),
    ];
    const staff = staffIds.flatMap((id) => {
      const own = rows.filter((r) => r.staffId === id);
      if (action !== 'shift' || !many) return own.map(one);
      const label =
        own.length === 1
          ? labelOf(own[0])
          : `Las ${own.length} citas que siguen con ${own[0].staff!.name}`;
      return [{ rows: own, label }];
    });
    const [first, second] = many ? [staff, clients] : [clients, staff];
    return first.length ? first : second;
  }

  /** Las que quedarían encima si se corren estas, en cadena. */
  private withNext(rows: Row[], chosen: Row[], minutes: number): Row[] {
    if (minutes < 0) return chosen;
    const result = [...chosen];
    const lane = (r: Row) => r.staffId ?? `s:${r.serviceId}`;
    for (const row of rows) {
      if (result.includes(row)) continue;
      const pushed = result.some(
        (r) =>
          lane(r) === lane(row) &&
          r.scheduledAt <= row.scheduledAt &&
          +r.scheduledEnd + minutes * MINUTE > +row.scheduledAt,
      );
      if (pushed) result.push(row);
    }
    return result;
  }

  /** Con qué chocaría, sin contar las que también se mueven. */
  private async clashOf(
    branchId: string,
    chosen: Row[],
    minutes: number,
  ): Promise<string | null> {
    const moving = new Set(chosen.map((r) => r.id));
    for (const r of chosen) {
      const { confirmed, pending } = await findSlotClashes(this.prisma, {
        branchId,
        staffId: r.staffId,
        serviceId: r.serviceId,
        start: new Date(+r.scheduledAt + minutes * MINUTE),
        end: new Date(+r.scheduledEnd + minutes * MINUTE),
        excludeId: r.id,
      });
      const hit = [...confirmed, ...pending].find((c) => !moving.has(c.id));
      if (hit) {
        return `${hit.customerName ?? 'otra cita'} (${timeCO(hit.scheduledAt)})`;
      }
    }
    return null;
  }

  /** Las de hoy que admiten la acción. Las clases se manejan en Clases. */
  private today(tenantId: string, branchId: string, action: ClockAction) {
    const now = new Date();
    const day = calendarDayCO(now);
    return this.prisma.barberAppointment.findMany({
      where: {
        tenantId,
        branchId,
        classSessionId: null,
        status: {
          in:
            action === 'finish'
              ? [...OPEN_STATUS_VARIANTS, 'IN_PROGRESS', 'in_progress']
              : OPEN_STATUS_VARIANTS,
        },
        scheduledAt: { gte: dayStartCO(day), lte: dayEndCO(day) },
      },
      select: {
        id: true,
        staffId: true,
        serviceId: true,
        startedAt: true,
        scheduledAt: true,
        scheduledEnd: true,
        customer: { select: { name: true } },
        service: { select: { name: true } },
        staff: { select: { name: true } },
      },
      orderBy: { scheduledAt: 'asc' },
    });
  }

  private branchesFor({ actor, business }: ProposalScope) {
    return this.prisma.branch.findMany({
      where: {
        tenantId: business.id,
        ...(actor.isRoot ? {} : { id: { in: actor.accessibleBranches } }),
      },
      select: { id: true, name: true },
      orderBy: { createdAt: 'asc' },
    });
  }
}
