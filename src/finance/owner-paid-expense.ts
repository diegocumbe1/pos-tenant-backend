import type { Prisma } from '@prisma/client';

/**
 * "Lo pagó el dueño de su bolsillo" son DOS registros: el gasto y su aporte por
 * el mismo valor. Sin el aporte, el gasto resta de una caja de la que nunca
 * salió plata y el siguiente cierre muestra un sobrante que no existe.
 *
 * Aquí se mantienen juntos al editar o borrar, para que ninguna pantalla tenga
 * que acordarse de hacerlo.
 */

const NOTE_PREFIX = 'Pagó de su bolsillo:';

export interface LinkedFunding {
  movementId: string;
  allocationId: string;
  allocatedCOP: number;
  /** El aporte que nació con el gasto: por fuera y solo para él. */
  isOwn: boolean;
}

export type OwnerPaidPlan =
  | { action: 'NONE' }
  | { action: 'CREATE'; amountCOP: number }
  | { action: 'UPDATE'; funding: LinkedFunding; amountCOP: number }
  | { action: 'REMOVE'; funding: LinkedFunding };

/** Qué hacer con el aporte de un gasto, sin base de datos. */
export function planOwnerPaid(input: {
  wasOutside: boolean;
  isOutside: boolean;
  amountCOP: number;
  linked: LinkedFunding[];
}): OwnerPaidPlan {
  const own = input.linked.find((l) => l.isOwn);
  if (!input.isOutside) {
    // Solo si dejó de ser del dueño: un aporte vinculado a mano no se toca.
    return input.wasOutside && own
      ? { action: 'REMOVE', funding: own }
      : { action: 'NONE' };
  }
  // Lo que ya explican otros aportes no se cuenta dos veces.
  const others = input.linked
    .filter((l) => l !== own)
    .reduce((s, l) => s + l.allocatedCOP, 0);
  const amountCOP = Math.max(0, input.amountCOP - others);
  if (!own) {
    return amountCOP > 0 ? { action: 'CREATE', amountCOP } : { action: 'NONE' };
  }
  return amountCOP > 0
    ? { action: 'UPDATE', funding: own, amountCOP }
    : { action: 'REMOVE', funding: own };
}

async function linkedFunding(
  tx: Prisma.TransactionClient,
  expenseId: string,
): Promise<LinkedFunding[]> {
  const rows = await tx.capitalAllocation.findMany({
    where: { expenseId, capitalMovement: { deletedAt: null } },
    select: {
      id: true,
      amountCOP: true,
      capitalMovement: {
        select: {
          id: true,
          kind: true,
          amountCOP: true,
          paidOutsideBusiness: true,
          closingId: true,
          _count: { select: { allocations: true } },
        },
      },
    },
  });
  return rows.map(({ id, amountCOP, capitalMovement: m }) => ({
    movementId: m.id,
    allocationId: id,
    allocatedCOP: amountCOP,
    isOwn:
      m.kind === 'CONTRIBUTION' &&
      m.paidOutsideBusiness === true &&
      m.closingId === null &&
      m.amountCOP === amountCOP &&
      m._count.allocations === 1,
  }));
}

/** Deja el aporte igual al gasto recién guardado. Dentro de la transacción. */
export async function syncOwnerPaidExpense(
  tx: Prisma.TransactionClient,
  expenseId: string,
  opts: { wasOutside: boolean; userId?: string | null },
) {
  const expense = await tx.expense.findUnique({
    where: { id: expenseId },
    select: {
      tenantId: true,
      branchId: true,
      concept: true,
      amountCOP: true,
      incurredAt: true,
      paidOutsideBusiness: true,
      fundedFromSalesCOP: true,
    },
  });
  if (!expense) return;
  const isOutside = expense.paidOutsideBusiness === true;
  if (!isOutside && !opts.wasOutside) return;

  const plan = planOwnerPaid({
    wasOutside: opts.wasOutside,
    isOutside,
    amountCOP: expense.amountCOP,
    linked: await linkedFunding(tx, expenseId),
  });
  // Si lo pagó el dueño, no salió de las ventas.
  if (isOutside && expense.fundedFromSalesCOP) {
    await tx.expense.update({
      where: { id: expenseId },
      data: { fundedFromSalesCOP: null },
    });
  }
  const note = `${NOTE_PREFIX} ${expense.concept}`;

  if (plan.action === 'REMOVE') {
    await tx.capitalMovement.update({
      where: { id: plan.funding.movementId },
      data: { deletedAt: new Date() },
    });
  } else if (plan.action === 'UPDATE') {
    const current = await tx.capitalMovement.findUniqueOrThrow({
      where: { id: plan.funding.movementId },
      select: { note: true },
    });
    await tx.capitalMovement.update({
      where: { id: plan.funding.movementId },
      data: {
        amountCOP: plan.amountCOP,
        // El mismo instante: si no, caerían en cierres distintos.
        occurredAt: expense.incurredAt,
        // Una nota escrita a mano se respeta.
        ...(current.note?.startsWith(NOTE_PREFIX) ? { note } : {}),
      },
    });
    await tx.capitalAllocation.update({
      where: { id: plan.funding.allocationId },
      data: { amountCOP: plan.amountCOP },
    });
  } else if (plan.action === 'CREATE') {
    await tx.capitalMovement.create({
      data: {
        tenantId: expense.tenantId,
        branchId: expense.branchId,
        userId: opts.userId ?? null,
        kind: 'CONTRIBUTION',
        amountCOP: plan.amountCOP,
        occurredAt: expense.incurredAt,
        fundingSource: 'SAVINGS',
        paidOutsideBusiness: true,
        note,
        allocations: {
          create: {
            tenantId: expense.tenantId,
            expenseId,
            amountCOP: plan.amountCOP,
          },
        },
      },
    });
  }
}

/** Antes de borrar el gasto: su aporte solo existía por él. */
export async function dropOwnerPaidFunding(
  tx: Prisma.TransactionClient,
  expenseId: string,
) {
  const expense = await tx.expense.findUnique({
    where: { id: expenseId },
    select: { paidOutsideBusiness: true },
  });
  if (expense?.paidOutsideBusiness !== true) return;
  const own = (await linkedFunding(tx, expenseId)).find((l) => l.isOwn);
  if (!own) return;
  await tx.capitalMovement.update({
    where: { id: own.movementId },
    data: { deletedAt: new Date() },
  });
}
