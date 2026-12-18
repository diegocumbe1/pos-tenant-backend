import { Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import {
  CreateSupportCaseDto,
  CreateSupportCaseNoteDto,
  UpdateSupportCaseDto,
} from './support-cases.dto';

interface Actor {
  id: string;
  name: string;
}

const STATUS_LABEL: Record<string, string> = {
  OPEN: 'Abierto',
  IN_PROGRESS: 'En proceso',
  RESOLVED: 'Resuelto',
};

const NOTES_INCLUDE = {
  notes: { orderBy: { createdAt: 'asc' } },
} satisfies Prisma.SupportCaseInclude;

/** '' y espacios cuentan como "borrar"; undefined como "no tocar". */
function text(value: string | null | undefined): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed;
}

function date(value: string | null | undefined): Date | null | undefined {
  if (value === undefined) return undefined;
  return value === null ? null : new Date(value);
}

/**
 * Historial de soporte por negocio. Lo alimenta el equipo a mano; cada cambio de
 * estado deja una nota automática, así la línea de tiempo del caso se lee sola.
 */
@Injectable()
export class SupportCasesService {
  constructor(private readonly prisma: PrismaService) {}

  listForTenant(tenantId: string) {
    return this.prisma.supportCase.findMany({
      where: { tenantId },
      include: NOTES_INCLUDE,
      orderBy: { reportedAt: 'desc' },
    });
  }

  /** Todos los casos, con el nombre del negocio. Para ver qué falla más. */
  async listAll(filter: {
    status?: string;
    area?: string;
    rootCause?: string;
  }) {
    const cases = await this.prisma.supportCase.findMany({
      where: {
        status: filter.status || undefined,
        area: filter.area || undefined,
        rootCause: filter.rootCause || undefined,
      },
      orderBy: { reportedAt: 'desc' },
      take: 500,
      include: { _count: { select: { notes: true } } },
    });
    const tenants = await this.prisma.tenant.findMany({
      where: { id: { in: [...new Set(cases.map((c) => c.tenantId))] } },
      select: { id: true, name: true, vertical: true },
    });
    const byId = new Map(tenants.map((t) => [t.id, t]));
    return cases.map(({ _count, ...c }) => ({
      ...c,
      notesCount: _count.notes,
      tenantName: byId.get(c.tenantId)?.name ?? null,
      tenantVertical: byId.get(c.tenantId)?.vertical ?? null,
    }));
  }

  async create(tenantId: string, dto: CreateSupportCaseDto, actor: Actor) {
    const tenant = await this.prisma.tenant.findUnique({
      where: { id: tenantId },
      select: { id: true },
    });
    if (!tenant) throw new NotFoundException('Negocio no encontrado');

    const status = dto.status ?? 'OPEN';
    return this.prisma.supportCase.create({
      data: {
        tenantId,
        title: dto.title.trim(),
        type: dto.type,
        channel: dto.channel,
        status,
        priority: dto.priority,
        area: dto.area ?? null,
        rootCause: dto.rootCause ?? null,
        reportedBy: text(dto.reportedBy) ?? null,
        reportedAt: dto.reportedAt ? new Date(dto.reportedAt) : undefined,
        summary: text(dto.summary) ?? null,
        diagnosis: text(dto.diagnosis) ?? null,
        resolution: text(dto.resolution) ?? null,
        clientResponse: text(dto.clientResponse) ?? null,
        resolvedAt:
          status === 'RESOLVED'
            ? dto.resolvedAt
              ? new Date(dto.resolvedAt)
              : new Date()
            : null,
        nextFollowUpAt: date(dto.nextFollowUpAt) ?? null,
        createdBy: actor.id,
        createdByName: actor.name,
      },
      include: NOTES_INCLUDE,
    });
  }

  async update(id: string, dto: UpdateSupportCaseDto, actor: Actor) {
    const current = await this.prisma.supportCase.findUnique({
      where: { id },
    });
    if (!current) throw new NotFoundException('Caso no encontrado');

    const statusChanged =
      dto.status !== undefined && dto.status !== current.status;

    // Resolver sin fecha = ahora; reabrir borra la fecha de resolución.
    let resolvedAt = date(dto.resolvedAt);
    if (statusChanged && resolvedAt === undefined) {
      resolvedAt =
        dto.status === 'RESOLVED' ? (current.resolvedAt ?? new Date()) : null;
    }

    return this.prisma.$transaction(async (tx) => {
      await tx.supportCase.update({
        where: { id },
        data: {
          title: dto.title?.trim(),
          type: dto.type,
          channel: dto.channel,
          status: dto.status,
          priority: dto.priority,
          area: dto.area,
          rootCause: dto.rootCause,
          reportedBy: text(dto.reportedBy),
          reportedAt: dto.reportedAt ? new Date(dto.reportedAt) : undefined,
          summary: text(dto.summary),
          diagnosis: text(dto.diagnosis),
          resolution: text(dto.resolution),
          clientResponse: text(dto.clientResponse),
          resolvedAt,
          nextFollowUpAt: date(dto.nextFollowUpAt),
        },
      });
      if (statusChanged) {
        await tx.supportCaseNote.create({
          data: {
            caseId: id,
            body: `Estado: ${STATUS_LABEL[current.status] ?? current.status} → ${
              STATUS_LABEL[dto.status!] ?? dto.status
            }`,
            createdBy: actor.id,
            createdByName: actor.name,
          },
        });
      }
      return tx.supportCase.findUniqueOrThrow({
        where: { id },
        include: NOTES_INCLUDE,
      });
    });
  }

  async addNote(id: string, dto: CreateSupportCaseNoteDto, actor: Actor) {
    const exists = await this.prisma.supportCase.findUnique({
      where: { id },
      select: { id: true },
    });
    if (!exists) throw new NotFoundException('Caso no encontrado');
    return this.prisma.$transaction(async (tx) => {
      await tx.supportCaseNote.create({
        data: {
          caseId: id,
          body: dto.body.trim(),
          createdBy: actor.id,
          createdByName: actor.name,
        },
      });
      // Una nota también es actividad: el caso sube en "últimos movidos".
      return tx.supportCase.update({
        where: { id },
        data: { updatedAt: new Date() },
        include: NOTES_INCLUDE,
      });
    });
  }
}
