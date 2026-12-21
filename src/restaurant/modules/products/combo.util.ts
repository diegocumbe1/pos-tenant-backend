import { Prisma } from '@prisma/client';

/** Producto normal vs combo (`products.kind`). */
export const PRODUCT_KIND = { ITEM: 'ITEM', COMBO: 'COMBO' } as const;

/**
 * Foto de un componente de combo, por UNA unidad del combo. Se guarda en
 * `order_items.comboComponents` y `kitchen_ticket_items.comboComponents` al
 * vender, para que inventario, comanda y ventas viejas no dependan de que el
 * combo siga igual.
 */
export interface ComboComponentSnapshot {
  productId: string;
  name: string;
  qty: number;
}

/** Lee el JSON guardado; cualquier cosa rara se ignora en vez de romper. */
export function parseComboComponents(
  value: Prisma.JsonValue | null | undefined,
): ComboComponentSnapshot[] {
  if (!Array.isArray(value)) return [];
  const result: ComboComponentSnapshot[] = [];
  for (const raw of value) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const { productId, name, qty } = raw as Record<string, unknown>;
    if (typeof productId !== 'string' || typeof qty !== 'number' || qty <= 0)
      continue;
    result.push({
      productId,
      name: typeof name === 'string' ? name : '',
      qty,
    });
  }
  return result;
}

/**
 * Etiquetas para la comanda con el TOTAL de la línea: 2 combos que traen
 * 1 hamburguesa cada uno → "2 Hamburguesa sencilla". Cocina no multiplica.
 */
export function comboComponentLabels(
  value: Prisma.JsonValue | null | undefined,
  lineQty = 1,
): string[] {
  return parseComboComponents(value).map((c) => `${c.qty * lineQty} ${c.name}`);
}
