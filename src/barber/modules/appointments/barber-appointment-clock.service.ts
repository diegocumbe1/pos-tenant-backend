import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { TenantContext } from '../../../auth/types/tenant-context.interface';
import { PrismaService } from '../../../prisma/prisma.service';
import {
  calendarDayCO,
  clockTimeCO,
  dayEndCO,
  dayStartCO,
  formatCOP,
} from '../../../common/date.util';
import {
  CAPTURE_CHANNEL_LABEL,
  CaptureOrigin,
} from '../../../common/capture-origin';
import { BarberTenantHelper } from '../../shared/barber-tenant.helper';
import { assertSlotFree, findSlotClashes } from '../../shared/slot-conflict';
import { minutesBetween, priceForMinutes } from '../../shared/duration-price';
import {
  OPEN_STATUS_VARIANTS,
  isCompletedStatus,
  isInProgressStatus,
  isOpenStatus,
} from '../../shared/appointment-status';
import {
  MIN_SAMPLES,
  serviceDurations,
  staffPunctuality,
} from '../../shared/real-times';
import { BarberAppointmentsService } from './barber-appointments.service';
import {
  AppointmentClockDto,
  AttendNowDto,
  ShiftBarberAppointmentsDto,
} from './dto/barber-appointment.dto';

const MINUTE = 60_000;
/** Más lejos que esto de la hora agendada no es "se corrió": es otra cita. */
const MAX_DRIFT_MS = 12 * 60 * MINUTE;
const include = { customer: true, service: true, staff: true } as const;

/** 'HH:MM' en hora Colombia. */
const hhmm = (d: Date) => clockTimeCO(d).slice(0, 5);

/** "15 min tarde", "5 min antes", "a tiempo". */
function delayLabel(minutes: number): string {
  if (minutes === 0) return 'a tiempo';
  return minutes > 0 ? `${minutes} min tarde` : `${-minutes} min antes`;
}

/** El histórico dice por dónde se hizo cuando no fue en la pantalla. */
const via = (origin?: CaptureOrigin) =>
  origin ? ` · por ${CAPTURE_CHANNEL_LABEL[origin.channel]}` : '';
const originDetail = (origin?: CaptureOrigin) =>
  origin
    ? { capturedVia: origin.channel, agentProposalId: origin.proposalId }
    : {};

/** Cómo estaba la cita antes del toque, para poder deshacerlo. */
type ClockSnapshot = {
  status: string;
  scheduledAt: string;
  scheduledEnd: string;
  startedAt: string | null;
  servedAt: string | null;
  priceCOP: number | null;
  costCOP: number | null;
};

const snapshot = (a: {
  status: string;
  scheduledAt: Date;
  scheduledEnd: Date;
  startedAt: Date | null;
  servedAt: Date | null;
  priceCOP: number | null;
  costCOP: number | null;
}): ClockSnapshot => ({
  status: a.status,
  scheduledAt: a.scheduledAt.toISOString(),
  scheduledEnd: a.scheduledEnd.toISOString(),
  startedAt: a.startedAt?.toISOString() ?? null,
  servedAt: a.servedAt?.toISOString() ?? null,
  priceCOP: a.priceCOP,
  costCOP: a.costCOP,
});

export type LaneFollowUp = {
  /** Desde cuándo queda libre el especialista o la cancha. */
  laneFreeAt: string;
  /** La siguiente cita del mismo carril que quedó encima o esperando. */
  next: {
    id: string;
    customerName: string | null;
    serviceName: string;
    scheduledAt: string;
    scheduledEnd: string;
  };
  /** Las que siguen ese día en el mismo carril, para correrlas también. */
  later: Array<{
    id: string;
    customerName: string | null;
    scheduledAt: string;
    scheduledEnd: string;
  }>;
};

/**
 * La agenda sigue la hora real.
 *
 * Empezar y terminar NO pasan por `updateAppointment` a propósito: ese camino
 * mueve, valida el espacio y recalcula el precio por la duración. Aquí solo se
 * registra lo que pasó:
 *
 * - `scheduledAt`/`scheduledEnd` se corren a la hora real, porque son el
 *   espacio que ocupa la cita y de ellos leen los cruces, el sitio público, el
 *   calendario y Google. La hora agendada original queda en el evento.
 * - `startedAt`/`endedAt` guardan la hora real, para métricas.
 * - El precio NUNCA se recalcula: un corte cuesta lo mismo si duró 25 o 40
 *   minutos, y en canchas se cobra el bloque reservado. Para cobrar tiempo
 *   extra está "Se alargó", que sí recalcula.
 */
@Injectable()
export class BarberAppointmentClockService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly tenantHelper: BarberTenantHelper,
    private readonly appointments: BarberAppointmentsService,
  ) {}

  /**
   * "Atender ahora": llegó sin cita. Crea la cita ya en curso y dice qué cita
   * queda esperando: la que venía enseguida, o la que ya debía haber empezado y
   * no ha llegado.
   */
  async attendNow(ctx: TenantContext, dto: AttendNowDto) {
    const created = await this.appointments.createAppointment(ctx, dto, {
      startNow: true,
    });
    const { confirmed, pending } = await findSlotClashes(this.prisma, {
      branchId: ctx.branchId,
      staffId: created.staffId,
      serviceId: created.serviceId,
      start: created.scheduledAt,
      end: created.scheduledEnd,
      excludeId: created.id,
    });
    const waiting = [...confirmed, ...pending]
      .filter((c) => isOpenStatus(c.status))
      .map((c) => c.scheduledAt.getTime());
    const followUp = waiting.length
      ? await this.laneFollowUp(this.prisma, ctx, {
          id: created.id,
          staffId: created.staffId,
          serviceId: created.serviceId,
          laneFreeAt: created.scheduledEnd,
          from: new Date(Math.min(...waiting)),
        })
      : null;
    return { appointment: created, followUp };
  }

  async start(
    ctx: TenantContext,
    id: string,
    dto: AppointmentClockDto,
    origin?: CaptureOrigin,
  ) {
    const current = await this.loadOwned(ctx, id);
    if (isInProgressStatus(current.status)) {
      throw new BadRequestException('Esta cita ya está en curso.');
    }
    if (!isOpenStatus(current.status)) {
      throw new BadRequestException(
        'Solo se puede empezar una cita agendada o confirmada.',
      );
    }

    const at = this.resolveClock(dto.at);
    // Un toque en la cita de mañana la traería a hoy sin que nadie lo note.
    if (Math.abs(at.getTime() - current.scheduledAt.getTime()) > MAX_DRIFT_MS) {
      throw new BadRequestException(
        'Esa cita es de otro día. Muévela primero con "Ajustar horario".',
      );
    }
    const duration =
      current.scheduledEnd.getTime() - current.scheduledAt.getTime();
    const end = new Date(at.getTime() + duration);
    const delayMin = Math.round(
      (at.getTime() - current.scheduledAt.getTime()) / MINUTE,
    );

    return this.prisma.$transaction(async (tx) => {
      const updated = await tx.barberAppointment.update({
        where: { id },
        data: {
          status: 'IN_PROGRESS',
          startedAt: at,
          scheduledAt: at,
          scheduledEnd: end,
        },
        include,
      });

      await this.appointments.logAppointmentEvent(tx, ctx, id, {
        kind: 'STARTED',
        summary: `Empezó a las ${hhmm(at)} (agendada ${hhmm(current.scheduledAt)}, ${delayLabel(delayMin)})${via(origin)}`,
        detail: {
          from: current.scheduledAt.toISOString(),
          before: snapshot(current),
          to: at.toISOString(),
          delayMin,
          ...originDetail(origin),
        },
      });

      const followUp = await this.laneFollowUp(tx, ctx, {
        id,
        staffId: current.staffId,
        serviceId: current.serviceId,
        laneFreeAt: end,
        from: current.scheduledAt,
      });
      return { appointment: updated, followUp };
    });
  }

  /**
   * "Le di por error": deshace el último Empezar o Terminar. La cita vuelve a
   * como estaba, que quedó guardado en el evento.
   *
   * Deshacer Empezar la devuelve a su hora agendada, así que valida que otra no
   * haya tomado ese espacio. Deshacer Terminar no: la cita sigue en curso, y
   * eso es lo que está pasando.
   */
  async undo(ctx: TenantContext, id: string) {
    const current = await this.loadOwned(ctx, id);
    const undoesStart = isInProgressStatus(current.status);
    if (!undoesStart && !isCompletedStatus(current.status)) {
      throw new BadRequestException('Esta cita no tiene nada que deshacer.');
    }
    const event = await this.prisma.barberAppointmentEvent.findFirst({
      where: { appointmentId: id, kind: undoesStart ? 'STARTED' : 'COMPLETED' },
      orderBy: { occurredAt: 'desc' },
      select: { detail: true },
    });
    const before = (event?.detail as { before?: ClockSnapshot } | null)?.before;
    if (!before) {
      throw new BadRequestException(
        'No se encontró cómo estaba antes. Corrígela con "Ajustar horario".',
      );
    }
    const start = new Date(before.scheduledAt);
    const end = new Date(before.scheduledEnd);

    return this.prisma.$transaction(async (tx) => {
      if (undoesStart) {
        assertSlotFree(
          await findSlotClashes(tx, {
            branchId: ctx.branchId,
            staffId: current.staffId,
            serviceId: current.serviceId,
            start,
            end,
            excludeId: id,
          }),
          { allowOverPending: true },
        );
      }
      const updated = await tx.barberAppointment.update({
        where: { id },
        data: {
          status: before.status,
          scheduledAt: start,
          scheduledEnd: end,
          startedAt: before.startedAt ? new Date(before.startedAt) : null,
          endedAt: null,
          servedAt: before.servedAt ? new Date(before.servedAt) : null,
          priceCOP: before.priceCOP,
          costCOP: before.costCOP,
        },
        include,
      });
      await this.appointments.logAppointmentEvent(tx, ctx, id, {
        kind: 'RESCHEDULED',
        summary: undoesStart
          ? `Se deshizo el inicio: vuelve a las ${hhmm(start)}`
          : 'Se deshizo el final: la cita sigue abierta',
        detail: {
          from: current.scheduledAt.toISOString(),
          to: start.toISOString(),
        },
      });
      await this.appointments.syncCustomerVisits(tx, current.customerId);
      return { appointment: updated, followUp: null };
    });
  }

  async finish(
    ctx: TenantContext,
    id: string,
    dto: AppointmentClockDto,
    origin?: CaptureOrigin,
  ) {
    const current = await this.loadOwned(ctx, id);
    if (isCompletedStatus(current.status)) {
      throw new BadRequestException('Esta cita ya está terminada.');
    }
    if (!isOpenStatus(current.status) && !isInProgressStatus(current.status)) {
      throw new BadRequestException(
        'Una cita cancelada, rechazada o de no asistencia no se termina.',
      );
    }

    const at = this.resolveClock(dto.at);
    const plannedMs =
      current.scheduledEnd.getTime() - current.scheduledAt.getTime();
    // Sin "Empezar": empezó a la hora agendada. Si se termina antes de esa
    // hora (llegó temprano y no le dieron Empezar), empezó una duración antes.
    const startedAt =
      current.startedAt ??
      (current.scheduledAt.getTime() < at.getTime()
        ? current.scheduledAt
        : new Date(at.getTime() - plannedMs));
    // Nunca un fin igual o anterior al inicio: el espacio quedaría vacío.
    const endedAt =
      at.getTime() > startedAt.getTime()
        ? at
        : new Date(startedAt.getTime() + MINUTE);
    // Cerrar hoy la cita que quedó abierta ayer la dejaría durando un día.
    if (endedAt.getTime() - startedAt.getTime() > MAX_DRIFT_MS) {
      throw new BadRequestException(
        'Esa cita es de otro día. Indica a qué hora terminó o márcala como finalizada.',
      );
    }

    // Precio de lo RESERVADO, no de lo que duró (ver encabezado).
    const plannedMinutes = Math.round(plannedMs / MINUTE);
    const frozenPrice =
      current.priceCOP ?? priceForMinutes(current.service, plannedMinutes);
    const frozenCost = current.costCOP ?? current.service.costCOP;
    const realMinutes = minutesBetween(startedAt, endedAt);

    return this.prisma.$transaction(async (tx) => {
      const updated = await tx.barberAppointment.update({
        where: { id },
        data: {
          status: 'COMPLETED',
          startedAt,
          endedAt,
          scheduledAt: startedAt,
          // Terminar antes libera el espacio; después, lo ocupa hasta la hora real.
          scheduledEnd: endedAt,
          servedAt: current.servedAt ?? endedAt,
          priceCOP: frozenPrice,
          costCOP: frozenCost,
        },
        include,
      });

      await this.appointments.logAppointmentEvent(tx, ctx, id, {
        kind: 'COMPLETED',
        summary: `Terminó a las ${hhmm(endedAt)} · duró ${realMinutes} min · ${formatCOP(frozenPrice)}${via(origin)}`,
        detail: {
          servedAt: (current.servedAt ?? endedAt).toISOString(),
          startedAt: startedAt.toISOString(),
          endedAt: endedAt.toISOString(),
          plannedMinutes,
          realMinutes,
          before: snapshot(current),
          priceCOP: frozenPrice,
          costCOP: frozenCost,
          ...originDetail(origin),
        },
      });

      await this.appointments.syncCustomerVisits(tx, current.customerId);

      const followUp = await this.laneFollowUp(tx, ctx, {
        id,
        staffId: current.staffId,
        serviceId: current.serviceId,
        laneFreeAt: endedAt,
        from: current.scheduledAt,
      });
      return { appointment: updated, followUp };
    });
  }

  /**
   * Lo que la agenda aprendió en los últimos 90 días. La puntualidad es de
   * personas: solo la recibe el dueño.
   */
  async realTimes(ctx: TenantContext) {
    await this.tenantHelper.assertBarberTenant(ctx.tenantId);
    const settings = await this.prisma.barberSettings.findUnique({
      where: { branchId: ctx.branchId },
      select: { bookingMode: true },
    });
    const rows = await this.prisma.barberAppointment.findMany({
      where: {
        tenantId: ctx.tenantId,
        branchId: ctx.branchId,
        classSessionId: null,
        startedAt: { gte: new Date(Date.now() - 90 * 24 * 60 * MINUTE) },
      },
      select: {
        serviceId: true,
        staffId: true,
        startedAt: true,
        endedAt: true,
        events: {
          where: { kind: { in: ['STARTED', 'CREATED'] } },
          select: { kind: true, detail: true },
        },
      },
      orderBy: { startedAt: 'desc' },
    });
    const measured = rows.flatMap((r) =>
      r.startedAt ? [{ ...r, startedAt: r.startedAt }] : [],
    );
    const isOwner = ctx.isRoot || ctx.roleCode === 'OWNER';
    return {
      minSamples: MIN_SAMPLES,
      // En canchas se reserva un bloque: lo que duró no cambia cuánto dura.
      services:
        settings?.bookingMode === 'resources' ? [] : serviceDurations(measured),
      staff: isOwner ? staffPunctuality(measured) : [],
    };
  }

  /**
   * Corre varias citas los mismos minutos, sin cambiarles la duración ni el
   * precio. Cada una valida su espacio con la regla de siempre; la que choca
   * con algo que no se mueve (otra persona, otra cancha, una cita confirmada)
   * se reporta y NO se mueve. Nunca se pisa nada en silencio.
   */
  async shift(
    ctx: TenantContext,
    dto: ShiftBarberAppointmentsDto,
    origin?: CaptureOrigin,
  ) {
    if (dto.minutes === 0) {
      throw new BadRequestException('Indica cuántos minutos correrlas.');
    }
    const ids = [...new Set(dto.ids)];
    const rows = await this.prisma.barberAppointment.findMany({
      where: {
        id: { in: ids },
        tenantId: ctx.tenantId,
        branchId: ctx.branchId,
        classSessionId: null,
      },
      select: {
        id: true,
        status: true,
        staffId: true,
        serviceId: true,
        scheduledAt: true,
        scheduledEnd: true,
        staff: { select: { userId: true } },
      },
    });
    if (rows.length !== ids.length) {
      throw new NotFoundException(
        'Alguna de las citas no existe en esta sede.',
      );
    }
    for (const r of rows) this.assertCanOperate(ctx, r.staff?.userId ?? null);
    const notOpen = rows.filter((r) => !isOpenStatus(r.status));
    if (notOpen.length > 0) {
      throw new BadRequestException(
        'Solo se pueden correr citas que todavía no empiezan.',
      );
    }

    // Más tarde: primero la última, que se corre hacia espacio libre y le deja
    // sitio a la anterior. Más temprano: al revés. Cada una se valida contra el
    // estado real de la base dentro de la transacción.
    const ordered = [...rows].sort((a, b) =>
      dto.minutes > 0
        ? b.scheduledAt.getTime() - a.scheduledAt.getTime()
        : a.scheduledAt.getTime() - b.scheduledAt.getTime(),
    );
    const deltaMs = dto.minutes * MINUTE;

    return this.prisma.$transaction(async (tx) => {
      const moved: string[] = [];
      const skipped: Array<{ id: string; reason: string }> = [];

      for (const r of ordered) {
        const start = new Date(r.scheduledAt.getTime() + deltaMs);
        const end = new Date(r.scheduledEnd.getTime() + deltaMs);
        const clashes = await findSlotClashes(tx, {
          branchId: ctx.branchId,
          staffId: r.staffId,
          serviceId: r.serviceId,
          start,
          end,
          excludeId: r.id,
        });
        const blocking = [
          ...clashes.confirmed,
          ...(dto.allowOverPending ? [] : clashes.pending),
        ];
        if (blocking.length > 0) {
          const c = blocking[0];
          skipped.push({
            id: r.id,
            reason: `Choca con ${c.customerName ?? 'otra cita'} (${hhmm(c.scheduledAt)}–${hhmm(c.scheduledEnd)})`,
          });
          continue;
        }

        await tx.barberAppointment.update({
          where: { id: r.id },
          data: { scheduledAt: start, scheduledEnd: end },
        });
        await this.appointments.logAppointmentEvent(tx, ctx, r.id, {
          kind: 'RESCHEDULED',
          summary: `Corrida ${dto.minutes > 0 ? '+' : ''}${dto.minutes} min: ${hhmm(r.scheduledAt)} → ${hhmm(start)}${via(origin)}`,
          detail: {
            from: r.scheduledAt.toISOString(),
            to: start.toISOString(),
            minutes: dto.minutes,
            ...originDetail(origin),
          },
        });
        moved.push(r.id);
      }

      const appointments = await tx.barberAppointment.findMany({
        where: { id: { in: moved } },
        include,
        orderBy: { scheduledAt: 'asc' },
      });
      return { appointments, skipped };
    });
  }

  /**
   * Quién puede empezar, terminar o correr: quien tenga permiso de escribir en
   * la agenda, o el especialista/entrenador con SUS propias citas.
   */
  private assertCanOperate(ctx: TenantContext, staffUserId: string | null) {
    if (ctx.isRoot || ctx.permissions.has('barber:appointments:write')) return;
    if (staffUserId && staffUserId === ctx.userId) return;
    throw new ForbiddenException(
      'Solo puedes empezar, terminar o correr tus propias citas.',
    );
  }

  private async loadOwned(ctx: TenantContext, id: string) {
    await this.tenantHelper.assertScopedRecord(
      'barberAppointment',
      ctx,
      id,
      'Appointment',
    );
    const current = await this.prisma.barberAppointment.findUniqueOrThrow({
      where: { id },
      select: {
        status: true,
        staffId: true,
        serviceId: true,
        customerId: true,
        classSessionId: true,
        scheduledAt: true,
        scheduledEnd: true,
        startedAt: true,
        servedAt: true,
        priceCOP: true,
        costCOP: true,
        staff: { select: { userId: true } },
        service: {
          select: {
            priceCOP: true,
            costCOP: true,
            durationMin: true,
            durationOptions: true,
          },
        },
      },
    });
    this.assertCanOperate(ctx, current.staff?.userId ?? null);
    if (current.classSessionId) {
      throw new BadRequestException(
        'Las asistencias a una clase se manejan en Clases.',
      );
    }
    return current;
  }

  /**
   * La hora real. Sin valor: ahora. Se redondea al minuto (nadie anota
   * segundos) y no se acepta una hora futura: esto registra lo que pasó.
   */
  private resolveClock(value?: string): Date {
    const now = Date.now();
    const raw = value ? new Date(value) : new Date(now);
    if (Number.isNaN(raw.getTime())) {
      throw new BadRequestException(`Hora inválida: ${value}`);
    }
    // Un minuto de gracia por la diferencia de reloj con el celular.
    if (raw.getTime() > now + MINUTE) {
      throw new BadRequestException(
        'No se puede registrar una hora que todavía no llega.',
      );
    }
    return new Date(Math.floor(raw.getTime() / MINUTE) * MINUTE);
  }

  /**
   * ¿Qué cita del mismo carril (especialista, o cancha sin especialista) quedó
   * afectada? La primera abierta de ese día, agendada desde la hora original de
   * esta, que empiece antes de que el carril quede libre: o está encima, o ya
   * debería haber empezado y está esperando. Una cita olvidada de la mañana no
   * cuenta. Si no hay ninguna, null: no hay nada que ofrecer.
   */
  private async laneFollowUp(
    tx: Prisma.TransactionClient,
    ctx: TenantContext,
    input: {
      id: string;
      staffId: string | null;
      serviceId: string;
      laneFreeAt: Date;
      /** Hora agendada ORIGINAL de esta cita: lo de antes no es "la siguiente". */
      from: Date;
    },
  ): Promise<LaneFollowUp | null> {
    const day = calendarDayCO(input.laneFreeAt);
    const rows = await tx.barberAppointment.findMany({
      where: {
        branchId: ctx.branchId,
        id: { not: input.id },
        classSessionId: null,
        ...(input.staffId
          ? { staffId: input.staffId }
          : { serviceId: input.serviceId, staffId: null }),
        status: { in: OPEN_STATUS_VARIANTS },
        scheduledAt: {
          gte: new Date(
            Math.max(dayStartCO(day).getTime(), input.from.getTime()),
          ),
          lte: dayEndCO(day),
        },
      },
      select: {
        id: true,
        scheduledAt: true,
        scheduledEnd: true,
        customer: { select: { name: true } },
        service: { select: { name: true } },
      },
      orderBy: { scheduledAt: 'asc' },
    });

    const next = rows.find(
      (r) => r.scheduledAt.getTime() < input.laneFreeAt.getTime(),
    );
    if (!next) return null;

    return {
      laneFreeAt: input.laneFreeAt.toISOString(),
      next: {
        id: next.id,
        customerName: next.customer?.name ?? null,
        serviceName: next.service.name,
        scheduledAt: next.scheduledAt.toISOString(),
        scheduledEnd: next.scheduledEnd.toISOString(),
      },
      later: rows
        .filter((r) => r.scheduledAt.getTime() > next.scheduledAt.getTime())
        .map((r) => ({
          id: r.id,
          customerName: r.customer?.name ?? null,
          scheduledAt: r.scheduledAt.toISOString(),
          scheduledEnd: r.scheduledEnd.toISOString(),
        })),
    };
  }
}
