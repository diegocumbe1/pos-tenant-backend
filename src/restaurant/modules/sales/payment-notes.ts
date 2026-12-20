const SERVICE_NOTE = /^Servicio \(no se cobró\): (.+)$/s;

/**
 * Lo que escribió quien cobró. Los servicios anteriores a `paymentNote` solo lo
 * tienen dentro del texto del evento.
 */
export function paymentNoteOf(event: {
  note?: string | null;
  metadata?: unknown;
}): string | null {
  const saved = (event.metadata as { paymentNote?: unknown } | null)
    ?.paymentNote;
  if (typeof saved === 'string' && saved.trim()) return saved.trim();
  return event.note?.match(SERVICE_NOTE)?.[1]?.trim() || null;
}
