/**
 * "Servicio": la cuenta se registra pero no se cobra (el dueño come, una
 * cortesía). Se guarda como un pago con este medio para que la venta, la comanda
 * y el inventario queden iguales, y NINGÚN cálculo de plata lo cuenta.
 */
export const SERVICE_METHOD = 'service';

/** Filtro Prisma: solo los pagos en los que de verdad entró plata. */
export const PAID_SPLIT_WHERE = {
  contributions: { none: { method: SERVICE_METHOD } },
};

type SplitLike = {
  totalCOP: number;
  contributions: Array<{ method: string }>;
};

/** Un pago es de servicio o es de plata, nunca los dos (lo valida la orden). */
export function isServiceSplit(split: Pick<SplitLike, 'contributions'>) {
  return split.contributions.some((c) => c.method === SERVICE_METHOD);
}

/** Valor de carta de lo que se sirvió sin cobrar. */
export function serviceTotalCOP(splits: SplitLike[]): number {
  return splits
    .filter(isServiceSplit)
    .reduce((sum, split) => sum + split.totalCOP, 0);
}
