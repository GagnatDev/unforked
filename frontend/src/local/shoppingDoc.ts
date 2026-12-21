import type { PersistedShoppingListDoc, ShoppingCarryOver, ShoppingListEntry, ShoppingTrip } from '@/types'

/**
 * Pure transforms of a week's shopping-list doc, shared by the optimistic
 * mutations (`mutations.ts`) and the pull-merge replay (`shoppingMerge.ts`) so
 * an op applies identically at both points — and mirrors what the server does
 * when the op drains.
 */

/** Strip every status field so the doc reads as open (absent = open, back-compat). */
export function clearShoppingStatus(doc: PersistedShoppingListDoc): PersistedShoppingListDoc {
  const {
    status: _s,
    approvedBy: _ab,
    approvedByEmail: _ae,
    approvedAt: _at,
    readyBy: _rb,
    readyByEmail: _re,
    readyAt: _rt,
    ...open
  } = doc
  return open
}

export function approveShoppingDoc(
  doc: PersistedShoppingListDoc,
  approver: { id: string; email: string },
  approvedAt: string,
): PersistedShoppingListDoc {
  return {
    ...clearShoppingStatus(doc),
    status: 'approved',
    approvedBy: approver.id,
    approvedByEmail: approver.email,
    approvedAt,
  }
}

export function markShoppingDocReady(
  doc: PersistedShoppingListDoc,
  marker: { id: string; email: string },
  readyAt: string,
): PersistedShoppingListDoc {
  // Someone already shopping outranks "ready" (the server treats it as a
  // satisfied intent too), so an approved doc is left alone.
  if (doc.status === 'approved') return doc
  return {
    ...clearShoppingStatus(doc),
    status: 'ready',
    readyBy: marker.id,
    readyByEmail: marker.email,
    readyAt,
  }
}

export interface TripMeta {
  id: string
  completedAt: string
  completedBy: string
  completedByEmail: string
  /** Kroner paid at the till; left off the trip when the shopper skipped it. */
  totalCost?: number
}

/**
 * "Shopping done": archive the checked items as a trip and return the list to
 * open. With nothing checked only the status is cleared (no history entry),
 * exactly like the server. A trip id already in the history is a no-op.
 */
export function completeShoppingTripInDoc(
  doc: PersistedShoppingListDoc,
  meta: TripMeta,
): PersistedShoppingListDoc {
  if ((doc.trips ?? []).some((t) => t.id === meta.id)) return doc
  const checked = doc.items.filter((i) => i.checked)
  const open = clearShoppingStatus(doc)
  if (checked.length === 0) return open
  const { totalCost, ...who } = meta
  const trip: ShoppingTrip = {
    ...who,
    items: checked,
    ...(totalCost !== undefined ? { totalCost } : {}),
  }
  return { ...open, items: doc.items.filter((i) => !i.checked), trips: [...(doc.trips ?? []), trip] }
}

/**
 * Record (or, with `null`, clear) what a completed trip cost. Unknown trips
 * are left alone — the undo may already have removed it.
 */
export function setShoppingTripCostInDoc(
  doc: PersistedShoppingListDoc,
  tripId: string,
  totalCost: number | null,
): PersistedShoppingListDoc {
  if (!doc.trips?.some((t) => t.id === tripId)) return doc
  return {
    ...doc,
    trips: doc.trips.map((trip) => {
      if (trip.id !== tripId) return trip
      const { totalCost: _previous, ...rest } = trip
      return totalCost === null ? rest : { ...rest, totalCost }
    }),
  }
}

/** Undo a "Shopping done": the trip's items return to the open list, still checked. */
export function undoShoppingTripInDoc(
  doc: PersistedShoppingListDoc,
  tripId: string,
): PersistedShoppingListDoc {
  const trip = doc.trips?.find((t) => t.id === tripId)
  if (!trip) return doc
  const present = new Set(doc.items.map((i) => i.id))
  const restored = trip.items.filter((i) => !present.has(i.id)).map((i) => ({ ...i, checked: true }))
  const remaining = (doc.trips ?? []).filter((t) => t.id !== tripId)
  const { trips: _trips, ...rest } = doc
  return remaining.length > 0
    ? { ...rest, items: [...doc.items, ...restored], trips: remaining }
    : { ...rest, items: [...doc.items, ...restored] }
}

export interface CarryOverMeta {
  id: string
  toWeek: string
  movedAt: string
  movedBy: string
  movedByEmail: string
  /** Each item to move, by its id here, with the manual entry it becomes next week. */
  items: { sourceId: string; item: ShoppingListEntry }[]
}

/** What a remaining item becomes on next week's list: an unchecked manual entry. */
export function nextWeekEntry(item: ShoppingListEntry, id: string): ShoppingListEntry {
  return {
    id,
    name: item.name,
    quantity: item.quantity,
    unit: item.unit,
    recipeIds: [],
    category: item.category,
    checked: false,
    manual: true,
  }
}

/**
 * "Move remaining to next week", this week's side: the listed items still on
 * the open list and unchecked (the same rule the server applies when the op
 * drains) leave it and are recorded in `carryOvers`. A move id already
 * recorded, or nothing left to move, leaves the doc alone.
 */
export function carryOverOutOfDoc(
  doc: PersistedShoppingListDoc,
  meta: CarryOverMeta,
): PersistedShoppingListDoc {
  if ((doc.carryOvers ?? []).some((c) => c.id === meta.id)) return doc
  const listed = new Set(meta.items.map((m) => m.sourceId))
  const moved = doc.items.filter((i) => !i.checked && listed.has(i.id))
  if (moved.length === 0) return doc
  const movedIds = new Set(moved.map((i) => i.id))
  const { items: _items, ...who } = meta
  const carryOver: ShoppingCarryOver = { ...who, items: moved }
  return {
    ...doc,
    items: doc.items.filter((i) => !movedIds.has(i.id)),
    carryOvers: [...(doc.carryOvers ?? []), carryOver],
  }
}

/**
 * "Move remaining to next week", next week's side: the moved items appear as
 * manual entries. Entries next week already holds by id are not duplicated.
 */
export function carryOverIntoDoc(
  doc: PersistedShoppingListDoc | null,
  meta: CarryOverMeta,
): PersistedShoppingListDoc | null {
  const base = doc ?? { weekIdentifier: meta.toWeek, items: [] }
  const present = new Set(base.items.map((i) => i.id))
  const added = meta.items.map((m) => m.item).filter((item) => !present.has(item.id))
  return added.length > 0 ? { ...base, items: [...base.items, ...added] } : doc
}
