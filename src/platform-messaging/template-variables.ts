/**
 * Catálogo CERRADO de variables de plantilla. Fuente única: el editor del
 * backoffice pinta sus chips desde `GET /platform/messaging/variables`, y al
 * guardar una plantilla se rechaza cualquier `{{variable}}` que no esté aquí.
 * Sin motor de templating y sin eval: solo reemplazo de texto.
 */
export interface TemplateVariable {
  key: string;
  label: string;
  example: string;
  group: 'negocio' | 'suscripcion' | 'pago' | 'plataforma';
}

export const TEMPLATE_VARIABLES: TemplateVariable[] = [
  // Negocio
  {
    key: 'negocio',
    label: 'Nombre del negocio',
    example: 'Ruta 43 Grill & Burger',
    group: 'negocio',
  },
  {
    key: 'dueno',
    label: 'Nombre del contacto',
    example: 'Lisdreth',
    group: 'negocio',
  },
  {
    key: 'slug',
    label: 'Slug del tenant',
    example: 'ruta-43-grill-burger',
    group: 'negocio',
  },

  // Suscripción
  { key: 'plan', label: 'Plan', example: 'Pro', group: 'suscripcion' },
  {
    key: 'ciclo',
    label: 'Ciclo de cobro',
    example: 'mensual',
    group: 'suscripcion',
  },
  {
    key: 'valor',
    label: 'Valor a pagar',
    example: '$ 92.000',
    group: 'suscripcion',
  },
  {
    // Vacía si no hay combo ni cuenta de cobro pendiente (no bloquea el envío).
    // Con combo trae el desglose por negocio, el descuento y el ahorro. Con una
    // cuenta de cobro pendiente, su descuento (p. ej. un código), el periodo y
    // el enlace /cobro/<token>. Empieza con salto de línea para poder ir pegada
    // al final de la línea del valor.
    key: 'detalle_plan',
    label: 'Desglose del combo o de la cuenta de cobro (vacío si no hay)',
    example:
      '\n*Combo Pro · 2 negocios*\n🍽️ Restaurante · Ruta 43: $ 121.500\n📅 Agenda y reservas · Spa: $ 64.500 (−30% combo, antes $ 92.000)\n💰 Ahorras $ 27.500 frente a pagarlos por separado',
    group: 'suscripcion',
  },
  {
    key: 'fecha_vencimiento',
    label: 'Vencimiento (corto)',
    example: '10/08/2026',
    group: 'suscripcion',
  },
  {
    key: 'fecha_vencimiento_larga',
    label: 'Vencimiento (largo)',
    example: 'lunes 10 de agosto de 2026',
    group: 'suscripcion',
  },
  {
    key: 'dias_para_vencer',
    label: 'Días para vencer',
    example: '4',
    group: 'suscripcion',
  },
  {
    key: 'dias_vencido',
    label: 'Días vencido',
    example: '3',
    group: 'suscripcion',
  },
  {
    key: 'fecha_suspension',
    label: 'Suspensión (corto)',
    example: '15/08/2026',
    group: 'suscripcion',
  },
  {
    key: 'fecha_suspension_larga',
    label: 'Suspensión (largo)',
    example: 'sábado 15 de agosto de 2026',
    group: 'suscripcion',
  },
  {
    key: 'dias_de_holgura',
    label: 'Días de holgura',
    example: '5',
    group: 'suscripcion',
  },
  {
    key: 'ultimo_pago',
    label: 'Fecha del último pago',
    example: '10/07/2026',
    group: 'suscripcion',
  },
  {
    key: 'periodo',
    label: 'Periodo cubierto',
    example: '10/07/2026 – 10/08/2026',
    group: 'suscripcion',
  },

  {
    // Distinta de `valor`: valor es lo que cuesta el plan; esta es lo que entró
    // en el último pago (un abono de 363.000 sobre un plan anual de 726.000).
    key: 'valor_pagado',
    label: 'Valor del último pago registrado',
    example: '$ 363.000',
    group: 'suscripcion',
  },
  {
    // Vacía si el pago no tiene comprobante. Con plan en cuotas trae abono,
    // saldo y próximo abono. Siempre cierra con el enlace del comprobante.
    key: 'detalle_comprobante',
    label: 'Abono, saldo y enlace del comprobante (vacío si no hay)',
    example:
      '\n💳 Abono 1 de 2: $ 363.000\n💰 Saldo pendiente: $ 363.000\n📆 Próximo abono: $ 363.000 el 21/05/2027\n🧾 Comprobante de pago: https://uselynko.com/comprobante/…',
    group: 'suscripcion',
  },

  // Pago
  {
    key: 'medios_pago',
    label: 'Bloque de medios de pago',
    example: 'Bre-B · Nu — Llave: @DCU963',
    group: 'pago',
  },
  {
    key: 'llave_breb',
    label: 'Llave Bre-B',
    example: '@DCU963',
    group: 'pago',
  },
  { key: 'link_pago', label: 'Link de pago', example: '—', group: 'pago' },

  // Plataforma
  {
    key: 'url_app',
    label: 'URL de la app del tenant',
    example: 'https://ruta-43-grill-burger.uselynko.com',
    group: 'plataforma',
  },
  {
    key: 'firma',
    label: 'Firma',
    example: 'Equipo Lynko',
    group: 'plataforma',
  },
];

export const TEMPLATE_VARIABLE_KEYS = new Set(
  TEMPLATE_VARIABLES.map((v) => v.key),
);

const PLACEHOLDER = /\{\{\s*([a-z0-9_]+)\s*\}\}/gi;

/** Variables usadas por una plantilla, sin repetir. */
export function extractVariables(body: string): string[] {
  const found = new Set<string>();
  for (const match of body.matchAll(PLACEHOLDER)) found.add(match[1]);
  return [...found];
}

/** Variables usadas que NO existen en el catálogo. */
export function unknownVariables(body: string): string[] {
  return extractVariables(body).filter(
    (key) => !TEMPLATE_VARIABLE_KEYS.has(key),
  );
}

/**
 * Variables que pueden quedar vacías sin bloquear el envío. Todas las demás,
 * vacías, son un dato que falta y el preview lo marca como bloqueo.
 */
export const OPTIONAL_VARIABLES = new Set<string>([
  'detalle_plan',
  'detalle_comprobante',
]);
