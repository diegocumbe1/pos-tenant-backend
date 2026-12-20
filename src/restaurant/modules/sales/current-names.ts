type ActorEvent = { actorId?: string | null; actorName?: string | null };

/**
 * La bitácora guarda el nombre congelado del momento. Para MOSTRARLO se usa el
 * actual de esa misma cuenta: si el dueño corrige un nombre, el viejo no debe
 * seguir saliendo en el ranking ni en las ventas. Si la cuenta ya no existe,
 * queda el nombre guardado. La bitácora en la base no se toca.
 */
export function withCurrentNames<T extends ActorEvent>(
  events: T[],
  names: Map<string, string>,
): T[] {
  return events.map((e) => {
    const current = e.actorId ? names.get(e.actorId) : undefined;
    return current ? { ...e, actorName: current } : e;
  });
}
