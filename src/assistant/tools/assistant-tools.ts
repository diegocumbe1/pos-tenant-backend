import { AuthenticatedUser } from '../../auth/types/tenant-context.interface';
import { BusinessRef } from '../assistant-scope.service';
import { AssistantService } from '../assistant.service';
import { NamedPeriod, ReportPeriod } from '../assistant.types';

/**
 * Las consultas de `AssistantService` descritas como herramientas.
 *
 * El catálogo no sabe de Claude, de Alexa ni de MCP: es nombre, descripción y
 * esquema JSON. Cada canal lo adapta a su formato. Así el servidor MCP de Lynko
 * podrá publicar exactamente estas herramientas sin escribirlas de nuevo.
 *
 * Todas son de LECTURA. Los permisos y los costos internos los sigue decidiendo
 * `AssistantService`: lo que el rol no puede ver no llega a la respuesta.
 */
export interface AssistantToolSpec {
  name: string;
  description: string;
  inputSchema: {
    type: 'object';
    properties: Record<string, unknown>;
    required: string[];
    additionalProperties: false;
  };
}

const NAMED_PERIODS: NamedPeriod[] = [
  'day',
  'yesterday',
  'week',
  'lastWeek',
  'month',
  'lastMonth',
  'year',
];

const PERIOD = {
  type: 'string',
  description:
    'Período. day=hoy, yesterday=ayer, week=esta semana desde el lunes, lastWeek=la semana pasada, month=este mes desde el día 1, lastMonth=el mes pasado, year=este año. También last:N (los últimos N días, p. ej. last:15) o month:AAAA-MM (un mes, p. ej. month:2026-03).',
};

const BUSINESS = {
  type: 'string',
  description:
    'Nombre del negocio tal como lo dijo el usuario. Vacío si no lo nombró: se usa el de la conversación.',
};

const spec = (
  name: string,
  description: string,
  extra: Record<string, unknown> = {},
  required: string[] = [],
): AssistantToolSpec => ({
  name,
  description,
  inputSchema: {
    type: 'object',
    properties: { negocio: BUSINESS, ...extra },
    required: ['negocio', ...required],
    additionalProperties: false,
  },
});

export const ASSISTANT_TOOLS: AssistantToolSpec[] = [
  spec(
    'ventas',
    'Ventas del período: total vendido, número de ventas, unidades, lo cobrado y, solo si el rol puede verlo, la utilidad.',
    { periodo: PERIOD },
    ['periodo'],
  ),
  spec(
    'reporte_negocio',
    'Resumen general del negocio en el período: ventas, cartera, inventario, pedidos a proveedor y entregas pendientes.',
    { periodo: PERIOD },
    ['periodo'],
  ),
  spec(
    'cartera',
    'Quién le debe al negocio hoy y cuánto: saldos pendientes de clientes.',
  ),
  spec(
    'inventario',
    'Estado del inventario: productos agotados, por agotarse y, solo si el rol puede verlo, el valor del inventario.',
  ),
  spec(
    'por_entregar',
    'Ventas que el cliente ya hizo y todavía no se le han entregado.',
  ),
  spec(
    'pedidos_por_recibir',
    'Pedidos al proveedor que todavía no llegan, los urgentes primero.',
  ),
  spec(
    'gastos',
    'Gastos del período con el desglose por categoría.',
    { periodo: PERIOD },
    ['periodo'],
  ),
  spec(
    'ranking_ventas',
    'Productos más y menos vendidos, presentaciones y mejores clientes del período, y los productos que no se vendieron.',
    { periodo: PERIOD },
    ['periodo'],
  ),
  spec('catalogo', 'Cuántos productos tiene el negocio y en qué categorías.'),
  spec(
    'categoria',
    'Productos de una categoría, con precio y existencias.',
    {
      nombre: {
        type: 'string',
        description: 'Categoría que nombró el usuario.',
      },
    },
    ['nombre'],
  ),
  spec(
    'producto',
    'Un producto concreto: precio, existencias, categoría y presentaciones. Si hay varios parecidos devuelve los candidatos.',
    {
      nombre: {
        type: 'string',
        description: 'Producto que nombró el usuario.',
      },
    },
    ['nombre'],
  ),
];

/** Un período que el modelo escribió mal no se adivina: se rechaza. */
export function toPeriod(value: unknown): ReportPeriod | null {
  if (typeof value !== 'string') return null;
  if ((NAMED_PERIODS as string[]).includes(value)) return value as NamedPeriod;
  const last = /^last:(\d{1,3})$/.exec(value);
  if (last && Number(last[1]) > 0) return value as ReportPeriod;
  if (/^month:\d{4}-(0[1-9]|1[0-2])$/.test(value)) return value as ReportPeriod;
  return null;
}

/** Error del modelo, no del sistema: vuelve a él como `is_error`. */
export class ToolInputError extends Error {}

const text = (input: Record<string, unknown>, key: string): string => {
  const value = input[key];
  if (typeof value !== 'string' || !value.trim())
    throw new ToolInputError(`Falta "${key}".`);
  return value.trim();
};

const period = (input: Record<string, unknown>): ReportPeriod => {
  const value = toPeriod(input['periodo']);
  if (!value)
    throw new ToolInputError(
      'Período inválido. Usa day, yesterday, week, lastWeek, month, lastMonth, year, last:N o month:AAAA-MM.',
    );
  return value;
};

/** Ejecuta una herramienta ya con el negocio resuelto por el canal. */
export async function runAssistantTool(
  assistant: AssistantService,
  actor: AuthenticatedUser,
  business: BusinessRef,
  name: string,
  input: Record<string, unknown>,
): Promise<unknown> {
  switch (name) {
    case 'ventas':
      return assistant.sales(actor, business, period(input));
    case 'reporte_negocio':
      return assistant.businessReport(actor, business, period(input));
    case 'cartera':
      return assistant.pendingPayment(actor, business);
    case 'inventario':
      return assistant.inventoryStatus(actor, business);
    case 'por_entregar':
      return assistant.pendingDelivery(actor, business);
    case 'pedidos_por_recibir':
      return assistant.pendingPurchase(actor, business);
    case 'gastos':
      return assistant.expenses(actor, business, period(input));
    case 'ranking_ventas':
      return assistant.salesRanking(actor, business, period(input));
    case 'catalogo':
      return assistant.catalogOverview(actor, business);
    case 'categoria':
      return assistant.catalogCategory(actor, business, text(input, 'nombre'));
    case 'producto':
      return assistant.productLookup(actor, business, text(input, 'nombre'));
    default:
      throw new ToolInputError(`No existe la herramienta "${name}".`);
  }
}

/** Por voz no hacen falta 200 filas: el modelo ve las primeras y el total. */
const MAX_ITEMS = 10;

/**
 * Recorta listas largas sin tocar ninguna cifra.
 *
 * Las sumas ya vienen hechas por el servicio; acá solo se acortan los
 * detalles, y se dice cuántos había para que el modelo pueda decir "y N más".
 * Contactos (teléfono, correo) no viajan: por voz nunca se dicen.
 */
export function compactForModel(value: unknown): unknown {
  if (Array.isArray(value)) {
    const items = value.slice(0, MAX_ITEMS).map(compactForModel);
    return value.length > MAX_ITEMS
      ? { primeros: items, total: value.length }
      : items;
  }
  if (value && typeof value === 'object' && !(value instanceof Date)) {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .filter(([key]) => !/phone|email|telefono|correo/i.test(key))
        .map(([key, inner]) => [key, compactForModel(inner)]),
    );
  }
  return value;
}
