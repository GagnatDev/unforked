import { api } from '@/api'
import { categorizeIngredient } from '@/lib/categorize'
import type { MealPlanDoc, Recipe, RecipeDoc, RecipePhoto, ShoppingListEntry } from '@/types'

import {
  writeMealPlanMutation,
  writeRecipeMutation,
  getLocalRecipe,
  getLocalShoppingList,
  mutateLocalShoppingList,
  type OutboxOp,
  type OutboxOpType,
  type ShoppingCarryOverPayload,
  type ShoppingItemPatch,
  type ShoppingTripCompletePayload,
  type ShoppingTripCostPayload,
  writeRecipeRevision,
  writeShoppingCarryOver,
} from './db'
import { kickOutboxSync } from './outboxSync'
import {
  approveShoppingDoc,
  carryOverIntoDoc,
  carryOverOutOfDoc,
  type CarryOverMeta,
  clearShoppingStatus,
  completeShoppingTripInDoc,
  markShoppingDocReady,
  nextWeekEntry,
  setShoppingTripCostInDoc,
  type TripMeta,
  undoShoppingTripInDoc,
} from './shoppingDoc'

/**
 * Optimistic domain mutations (offline-first spec A3/A4). Each write:
 *   1. applies to the local store immediately (the UI's source of truth),
 *   2. appends a durable outbox op, and
 *   3. kicks the sync engine to drain it when the network allows.
 *
 * Nothing awaits the server, so writes succeed offline and sync on reconnect.
 */

function uuid(): string {
  return crypto.randomUUID()
}

function recipeOp(
  type: OutboxOpType,
  key: string,
  payload?: unknown,
  baseVersion?: number,
): OutboxOp {
  return {
    opId: uuid(),
    entity: 'recipe',
    type,
    key,
    payload,
    baseVersion,
    createdAt: Date.now(),
    attempts: 0,
  }
}

/** Create a recipe locally with a client-minted id and queue the server create. */
export async function createRecipe(doc: RecipeDoc): Promise<Recipe> {
  const recipe: Recipe = { id: uuid(), doc }
  await writeRecipeMutation(recipe, recipeOp('create', recipe.id, doc))
  kickOutboxSync()
  return recipe
}

/**
 * Apply a recipe edit locally and queue the server update. We snapshot the doc
 * and version we started from so the sync engine can field-merge on a `409`
 * (offline-first A5) and send `baseVersion` as the write precondition.
 */
export async function updateRecipe(id: string, doc: RecipeDoc): Promise<Recipe> {
  const existing = await getLocalRecipe(id)
  const baseDoc = existing?.doc ?? doc
  const recipe: Recipe = { id, doc, version: existing?.version }
  await writeRecipeMutation(recipe, recipeOp('update', id, { baseDoc, nextDoc: doc }, existing?.version))
  kickOutboxSync()
  return recipe
}

/**
 * Attach (or, with null, remove) a recipe's photo. Unlike the mutations above
 * this is NOT queued through the outbox: uploading a photo requires the
 * network anyway (the bytes go straight to the bucket via presigned URLs), so
 * the server is the write path and the local store just mirrors its response.
 * It still takes a write revision: no queued op marks the key, so an older
 * recipe GET in flight would otherwise put the pre-photo doc back.
 */
export async function setRecipePhoto(id: string, keys: RecipePhoto | null): Promise<Recipe> {
  const result = keys ? await api.recipePhotos.attach(id, keys) : await api.recipePhotos.remove(id)
  const recipe: Recipe = { id, doc: result.doc, version: result.version }
  await writeRecipeRevision(recipe)
  return recipe
}

/** Remove a recipe locally and queue the server delete. */
export async function deleteRecipe(id: string): Promise<void> {
  await writeRecipeMutation(null, recipeOp('delete', id))
  kickOutboxSync()
}

// --- meal plans (whole-doc edits; day-level merge happens on sync) ---

/**
 * Save a whole-week meal plan optimistically and queue the server update.
 * We snapshot the plan we started from (`baseDoc`, read from the store before
 * applying the edit) alongside the new doc, so the sync engine can re-apply
 * only our changed days onto the server's current plan (see `mealPlanMerge.ts`).
 * When offline edits stack, each op's base is the previous op's doc, so the
 * merges compose.
 */
export async function saveMealPlan(weekId: string, nextDoc: MealPlanDoc): Promise<void> {
  await writeMealPlanMutation(weekId, nextDoc, {
    opId: uuid(),
    entity: 'mealPlan',
    type: 'update',
    key: weekId,
    createdAt: Date.now(),
    attempts: 0,
  })
  kickOutboxSync()
}

// --- shopping-list items (per-item create/update/delete through the outbox) ---

function shoppingItemOp(
  type: OutboxOpType,
  itemId: string,
  payload: unknown,
  baseVersion?: number,
): OutboxOp {
  return {
    opId: uuid(),
    entity: 'shoppingItem',
    type,
    key: itemId,
    payload,
    baseVersion,
    createdAt: Date.now(),
    attempts: 0,
  }
}

/**
 * Add a manual shopping-list item offline: mint the item UUID (A4), categorize
 * it with the local heuristic (the server re-categorizes on sync), apply it to
 * the store, and queue the create. Returns the optimistic entry.
 */
export async function addShoppingItem(weekId: string, name: string): Promise<ShoppingListEntry> {
  const item: ShoppingListEntry = {
    id: uuid(),
    name,
    quantity: '',
    unit: '',
    recipeIds: [],
    category: categorizeIngredient(name),
    checked: false,
    manual: true,
  }
  await mutateLocalShoppingList(weekId, (doc) =>
    doc ? { ...doc, items: [...doc.items, item] } : { weekIdentifier: weekId, items: [item] },
    shoppingItemOp('create', item.id, { weekId, item }),
  )
  kickOutboxSync()
  return item
}

/** Apply a shopping-item patch (checked / category / content) locally and queue it. */
export async function patchShoppingItem(
  weekId: string,
  itemId: string,
  patch: ShoppingItemPatch,
): Promise<void> {
  // The list's current version is the PATCH precondition (offline-first A5);
  // a stale one yields a 409 that the sync engine recovers from.
  const baseVersion = (await getLocalShoppingList(weekId))?.version
  await mutateLocalShoppingList(weekId, (doc) =>
    doc ? { ...doc, items: doc.items.map((i) => (i.id === itemId ? { ...i, ...patch } : i)) } : doc,
    shoppingItemOp('update', itemId, { weekId, patch }, baseVersion),
  )
  kickOutboxSync()
}

/** Remove a shopping-list item locally and queue the server delete. */
export async function deleteShoppingItem(weekId: string, itemId: string): Promise<void> {
  await mutateLocalShoppingList(weekId, (doc) =>
    doc ? { ...doc, items: doc.items.filter((i) => i.id !== itemId) } : doc,
    shoppingItemOp('delete', itemId, { weekId }),
  )
  kickOutboxSync()
}

// --- shopping-list approved / "shopping now" state (design #104 D4) ---

/**
 * Approve a week's list ("I'm going shopping") optimistically and queue the
 * status write. The approval metadata is minted here so the local doc (and any
 * pull-merge replay while the op is queued) shows who is shopping immediately;
 * the server's authoritative copy replaces it once the op drains and a pull
 * lands. A concurrent approval by someone else loses cleanly on the server
 * (409) and the next pull shows the actual approver.
 */
export async function approveShoppingList(
  weekId: string,
  approver: { id: string; email: string },
): Promise<void> {
  const baseVersion = (await getLocalShoppingList(weekId))?.version
  const approvedAt = new Date().toISOString()
  await mutateLocalShoppingList(weekId, (doc) =>
    doc ? approveShoppingDoc(doc, approver, approvedAt) : doc,
  {
    opId: uuid(),
    entity: 'shoppingStatus',
    type: 'update',
    key: weekId,
    payload: {
      weekId,
      status: 'approved',
      approvedBy: approver.id,
      approvedByEmail: approver.email,
      approvedAt,
    },
    baseVersion,
    createdAt: Date.now(),
    attempts: 0,
  })
  kickOutboxSync()
}

/**
 * Mark a week's open list ready ("I've finished adding — anyone can shop
 * this"). Same optimistic path as approval; the marker metadata is minted
 * here so the card names them at once.
 */
export async function markShoppingListReady(
  weekId: string,
  marker: { id: string; email: string },
): Promise<void> {
  const baseVersion = (await getLocalShoppingList(weekId))?.version
  const readyAt = new Date().toISOString()
  await mutateLocalShoppingList(weekId, (doc) =>
    doc ? markShoppingDocReady(doc, marker, readyAt) : doc,
  {
    opId: uuid(),
    entity: 'shoppingStatus',
    type: 'update',
    key: weekId,
    payload: {
      weekId,
      status: 'ready',
      readyBy: marker.id,
      readyByEmail: marker.email,
      readyAt,
    },
    baseVersion,
    createdAt: Date.now(),
    attempts: 0,
  })
  kickOutboxSync()
}

/** Reopen a week's list (cancel the trip / back to editing) — allowed to any member. */
export async function reopenShoppingList(weekId: string): Promise<void> {
  const baseVersion = (await getLocalShoppingList(weekId))?.version
  await mutateLocalShoppingList(weekId, (doc) => (doc ? clearShoppingStatus(doc) : doc), {
    opId: uuid(),
    entity: 'shoppingStatus',
    type: 'update',
    key: weekId,
    payload: { weekId, status: 'open' },
    baseVersion,
    createdAt: Date.now(),
    attempts: 0,
  })
  kickOutboxSync()
}

// --- shopping trips ("Shopping done" / undo) ---

/**
 * "Shopping done": move the checked items into a completed trip and return
 * the list to open, optimistically and offline (the shop is where the signal
 * is worst). The trip id and time are minted here; the server archives
 * whatever is checked when the op drains — which, ops being FIFO, is the same
 * set our earlier check-off ops produced. `totalCost` is what was paid at the
 * till, in kroner, when the shopper entered it. Returns the new trip id.
 */
export async function completeShoppingTrip(
  weekId: string,
  shopper: { id: string; email: string },
  totalCost?: number,
): Promise<string> {
  const baseVersion = (await getLocalShoppingList(weekId))?.version
  const meta: TripMeta = {
    id: uuid(),
    completedAt: new Date().toISOString(),
    completedBy: shopper.id,
    completedByEmail: shopper.email,
    ...(totalCost !== undefined ? { totalCost } : {}),
  }
  const payload: ShoppingTripCompletePayload = {
    weekId,
    completedAt: meta.completedAt,
    completedBy: meta.completedBy,
    completedByEmail: meta.completedByEmail,
    ...(totalCost !== undefined ? { totalCost } : {}),
  }
  await mutateLocalShoppingList(weekId, (doc) => (doc ? completeShoppingTripInDoc(doc, meta) : doc), {
    opId: uuid(),
    entity: 'shoppingTrip',
    type: 'create',
    key: meta.id,
    payload,
    baseVersion,
    createdAt: Date.now(),
    attempts: 0,
  })
  kickOutboxSync()
  return meta.id
}

/**
 * Record (or clear, with `null`) what a completed trip cost, e.g. once the
 * receipt turns up. Same optimistic path as the other trip writes; the op is
 * keyed by the trip id so it stays ordered after that trip's create.
 */
export async function setShoppingTripCost(
  weekId: string,
  tripId: string,
  totalCost: number | null,
): Promise<void> {
  const payload: ShoppingTripCostPayload = { weekId, totalCost }
  await mutateLocalShoppingList(
    weekId,
    (doc) => (doc ? setShoppingTripCostInDoc(doc, tripId, totalCost) : doc),
    {
      opId: uuid(),
      entity: 'shoppingTrip',
      type: 'update',
      key: tripId,
      payload,
      createdAt: Date.now(),
      attempts: 0,
    },
  )
  kickOutboxSync()
}

/** Undo a "Shopping done": the trip's items come back onto the open list, still checked. */
export async function undoShoppingTrip(weekId: string, tripId: string): Promise<void> {
  await mutateLocalShoppingList(weekId, (doc) => (doc ? undoShoppingTripInDoc(doc, tripId) : doc), {
    opId: uuid(),
    entity: 'shoppingTrip',
    type: 'delete',
    key: tripId,
    payload: { weekId },
    createdAt: Date.now(),
    attempts: 0,
  })
  kickOutboxSync()
}

// --- move remaining to next week ---

/**
 * "Move remaining to next week": every unchecked item on `weekId`'s list
 * leaves it and is added to `toWeekId`'s list as a manual item, optimistically
 * on both lists and offline-safe. Each moved item's id on next week's list is
 * minted here, so the optimistic copy matches what the server stores. Returns
 * how many items moved (0 when nothing was left to move; nothing is queued).
 */
export async function carryOverRemainingItems(
  weekId: string,
  toWeekId: string,
  mover: { id: string; email: string },
): Promise<number> {
  const from = await getLocalShoppingList(weekId)
  const remaining = from?.items.filter((i) => !i.checked) ?? []
  if (remaining.length === 0) return 0
  const meta: CarryOverMeta = {
    id: uuid(),
    toWeek: toWeekId,
    movedAt: new Date().toISOString(),
    movedBy: mover.id,
    movedByEmail: mover.email,
    items: remaining.map((item) => ({ sourceId: item.id, item: nextWeekEntry(item, uuid()) })),
  }
  const payload: ShoppingCarryOverPayload = {
    weekId,
    toWeekId,
    movedAt: meta.movedAt,
    movedBy: meta.movedBy,
    movedByEmail: meta.movedByEmail,
    items: meta.items,
  }
  await writeShoppingCarryOver(
    weekId,
    toWeekId,
    (fromDoc, toDoc) => ({
      from: fromDoc ? carryOverOutOfDoc(fromDoc, meta) : fromDoc,
      to: carryOverIntoDoc(toDoc, meta),
    }),
    {
      opId: uuid(),
      entity: 'shoppingCarryOver',
      type: 'create',
      key: meta.id,
      payload,
      createdAt: Date.now(),
      attempts: 0,
    },
  )
  kickOutboxSync()
  return remaining.length
}
