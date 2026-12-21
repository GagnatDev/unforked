import type {
  MealPlanDoc,
  PersistedShoppingListDoc,
  Recipe,
  RecipeDoc,
  ShoppingCategory,
  ShoppingListEntry,
} from '@/types'

import { postCrossTab, subscribeCrossTab } from './crossTab'
import { mergeMealPlan } from './mealPlanMerge'
import { applyShoppingOps } from './shoppingMerge'

/**
 * Persistent local store (IndexedDB) for domain data — the read source of
 * truth for the UI (offline-first spec A1). The network populates it in the
 * background via `sync.ts`; components read it reactively via `useLocal`.
 *
 * `mealPlans` and `shoppingLists` are keyed by the *requested* week
 * identifier (out-of-line keys), not by the doc's own `weekIdentifier`
 * field, so lookups always match what the page asked the API for.
 */

const DB_NAME = 'unforked-local'
const DB_VERSION = 2

export type LocalStoreName = 'recipes' | 'mealPlans' | 'shoppingLists' | 'syncMeta' | 'outbox'

/** syncMeta key set when the full recipe list was last pulled from the server. */
const RECIPES_PULLED_AT_KEY = 'recipes:pulledAt'

type SyncMetaRecord = { key: string; value: unknown }

// --- durable mutation outbox (offline-first spec A3) ---

/** Domain entities a queued mutation can target. */
export type OutboxEntity =
  | 'recipe'
  | 'mealPlan'
  | 'shoppingItem'
  | 'shoppingStatus'
  | 'shoppingTrip'
  | 'shoppingCarryOver'
export type OutboxOpType = 'create' | 'update' | 'delete'

/** Fields a shopping-list item PATCH may carry. */
export interface ShoppingItemPatch {
  checked?: boolean
  category?: ShoppingCategory
  name?: string
  quantity?: string
  unit?: string
}

/**
 * Recipe update op payload. `baseDoc` is the recipe our edit started from and
 * `nextDoc` is the recipe after it; on a `409` the sync engine field-merges our
 * changes onto the server's current doc (see `recipeMerge.ts`). Recipe *creates*
 * carry the bare `RecipeDoc` instead. The op `key` is the recipe id.
 */
export interface RecipeUpdatePayload {
  baseDoc: RecipeDoc
  nextDoc: RecipeDoc
}

/**
 * Meal-plan op payload. `baseDoc` is the plan our edit started from and
 * `nextDoc` is the plan after it; the sync engine uses both for the day-level
 * merge (see `mealPlanMerge.ts`). The op `key` is the weekIdentifier.
 */
export interface MealPlanOpPayload {
  baseDoc: MealPlanDoc
  nextDoc: MealPlanDoc
}

/** Shopping-item op payloads. The op `key` is the item id; `weekId` locates the list. */
export interface ShoppingItemCreatePayload {
  weekId: string
  item: ShoppingListEntry
}
export interface ShoppingItemUpdatePayload {
  weekId: string
  patch: ShoppingItemPatch
}
export interface ShoppingItemDeletePayload {
  weekId: string
}

/**
 * Approve / reopen op payload (design #104 D4). The op `key` is the
 * weekIdentifier (so status ops for one week stay ordered). The approval
 * metadata is minted locally at mutation time and replayed onto background
 * pulls until the op drains, exactly like item ops.
 */
export interface ShoppingStatusPayload {
  weekId: string
  status: 'approved' | 'ready' | 'open'
  approvedBy?: string
  approvedByEmail?: string
  approvedAt?: string
  readyBy?: string
  readyByEmail?: string
  readyAt?: string
}

/**
 * "Shopping done" op payload (`create`): the op `key` is the client-minted
 * trip id. Only who/when is carried — the archived items are recomputed from
 * whatever is checked when the op is applied (locally, on a pull-merge replay,
 * and on the server), so a completion always archives the checked state the
 * preceding item ops in the queue produced. `delete` (undo) carries just the
 * week; `update` records what the trip cost.
 */
export interface ShoppingTripCompletePayload {
  weekId: string
  completedAt: string
  completedBy: string
  completedByEmail: string
  /** Kroner paid, when entered on completion. */
  totalCost?: number
}
export interface ShoppingTripUndoPayload {
  weekId: string
}
export interface ShoppingTripCostPayload {
  weekId: string
  /** null clears a recorded amount. */
  totalCost: number | null
}

/**
 * "Move remaining to next week" op payload (`create`): the op `key` is the
 * client-minted move id. Unlike a trip, the items are listed explicitly —
 * each with the entry it becomes on `toWeekId`'s list, client-minted id
 * included — so the optimistic copy next week matches what the server stores,
 * and the one op (which touches two weeks) replays onto pulls of either.
 */
export interface ShoppingCarryOverPayload {
  weekId: string
  toWeekId: string
  movedAt: string
  movedBy: string
  movedByEmail: string
  /** Each item by its id here, with the manual entry (and id) it becomes next week. */
  items: { sourceId: string; item: ShoppingListEntry }[]
}

/**
 * One durable, replayable mutation. Applied optimistically to the local store
 * first, then appended here and drained against the server by the sync engine.
 * `opId` is the idempotency key sent as `X-Client-Op-Id`; `seq` is the
 * IndexedDB primary key (auto-assigned) and defines the FIFO drain order.
 */
export interface OutboxOp {
  opId: string
  entity: OutboxEntity
  type: OutboxOpType
  /** Entity identity: recipe id, weekIdentifier (mealPlan/shoppingStatus), shopping item id, or trip id. */
  key: string
  /**
   * Op-specific payload. Recipe ops carry the `RecipeDoc`; meal-plan ops a
   * `MealPlanOpPayload`; shopping-item ops one of the `ShoppingItem*Payload`s;
   * status ops a `ShoppingStatusPayload`; trip ops a `ShoppingTrip*Payload`.
   * Omitted for recipe deletes.
   */
  payload?: unknown
  /**
   * Optimistic-concurrency base version (offline-first A5): the version the
   * edit started from, sent as the write precondition. On a `409` the sync
   * engine re-reads the current version, merges, and retries.
   */
  baseVersion?: number
  createdAt: number
  attempts: number
  /** Set when a permanent (non-retryable) failure parks the op off the queue. */
  parkedAt?: number
  /** Last failure message, for surfacing parked ops. */
  lastError?: string
  /** FIFO sequence / IndexedDB key; present once stored. */
  seq?: number
}

let dbPromise: Promise<IDBDatabase> | null = null

function openLocalDb(): Promise<IDBDatabase> {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const request = indexedDB.open(DB_NAME, DB_VERSION)
      request.onupgradeneeded = () => {
        const db = request.result
        if (!db.objectStoreNames.contains('recipes')) {
          db.createObjectStore('recipes', { keyPath: 'id' })
        }
        if (!db.objectStoreNames.contains('mealPlans')) {
          db.createObjectStore('mealPlans')
        }
        if (!db.objectStoreNames.contains('shoppingLists')) {
          db.createObjectStore('shoppingLists')
        }
        if (!db.objectStoreNames.contains('syncMeta')) {
          db.createObjectStore('syncMeta', { keyPath: 'key' })
        }
        // v2: durable mutation outbox. Auto-incrementing `seq` keeps a stable
        // FIFO order across reloads (recipe ids are UUIDs, so getAll on an
        // id key would not be chronological).
        if (!db.objectStoreNames.contains('outbox')) {
          db.createObjectStore('outbox', { keyPath: 'seq', autoIncrement: true })
        }
      }
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error)
    })
  }
  return dbPromise
}

/** Owner binding is independent of the revocable cached display identity. */
export type LocalOwner = { id: string; familyId: string }
export const sameLocalOwner = (a: LocalOwner, b: LocalOwner) => a.id === b.id && a.familyId === b.familyId

/** Atomically claim an empty/legacy cache, never transfer existing ownership. */
export async function bindLocalOwner(owner: LocalOwner, trustedLegacyOwner = false): Promise<boolean> {
  const db = await openLocalDb()
  const stores: LocalStoreName[] = ['recipes', 'mealPlans', 'shoppingLists', 'outbox', 'syncMeta']
  const tx = db.transaction(stores, 'readwrite')
  const done = transactionDone(tx)
  const meta = tx.objectStore('syncMeta')
  const existing = await promisifyRequest(meta.get('auth:owner')) as SyncMetaRecord | undefined
  let matches = existing ? sameLocalOwner(existing.value as LocalOwner, owner) : false
  if (!existing) {
    const counts = await Promise.all(stores.map(name => promisifyRequest(tx.objectStore(name).count())))
    if (trustedLegacyOwner || counts.every(count => count === 0)) {
      meta.put({ key: 'auth:owner', value: { id: owner.id, familyId: owner.familyId } })
      matches = true
    }
  }
  await done
  return matches
}

/**
 * Re-bind the workspace after the server moved this user into another family
 * (invite accept). Only the family changes — a different user id is still a
 * mismatch and is never re-bound here. The split mirrors what the server does
 * on accept: recipes travel with the user, so they and their queued ops stay;
 * meal plans and shopping lists belong to the family left behind, so their
 * documents, queued ops and pull bookkeeping go with it.
 */
export async function rebindLocalOwnerFamily(familyId: string): Promise<boolean> {
  let rebound = false
  await writeTx(['mealPlans', 'shoppingLists', 'outbox', 'syncMeta'], async tx => {
    const meta = tx.objectStore('syncMeta')
    const existing = await promisifyRequest<SyncMetaRecord | undefined>(meta.get('auth:owner'))
    const owner = existing?.value as LocalOwner | undefined
    if (!owner || owner.familyId === familyId) {
      rebound = owner != null
      return
    }
    meta.put({ key: 'auth:owner', value: { id: owner.id, familyId } })
    tx.objectStore('mealPlans').clear()
    tx.objectStore('shoppingLists').clear()
    const [ops, rows] = await Promise.all([
      promisifyRequest<OutboxOp[]>(tx.objectStore('outbox').getAll()),
      promisifyRequest<SyncMetaRecord[]>(meta.getAll()),
    ])
    for (const op of ops) if (op.entity !== 'recipe') tx.objectStore('outbox').delete(op.seq!)
    for (const row of rows) {
      if (row.key.startsWith(WEEK_REVISION_PREFIX)
        || row.key.startsWith(`${PULL_DEMAND_PREFIX}mealPlan:`)
        || row.key.startsWith(`${PULL_DEMAND_PREFIX}shopping:`)) meta.delete(row.key)
    }
    rebound = true
  })
  return rebound
}

function promisifyRequest<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
}

function transactionDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve()
    tx.onerror = () => reject(tx.error)
    tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'))
  })
}

async function readTx<T>(
  stores: LocalStoreName[],
  read: (tx: IDBTransaction) => Promise<T>,
): Promise<T> {
  const db = await openLocalDb()
  const tx = db.transaction(stores, 'readonly')
  return read(tx)
}

/** Runs `write` in one readwrite transaction and notifies subscribers on completion. */
async function writeTx(
  stores: LocalStoreName[],
  write: (tx: IDBTransaction) => Promise<void> | void,
): Promise<void> {
  const db = await openLocalDb()
  const tx = db.transaction(stores, 'readwrite')
  await write(tx)
  await transactionDone(tx)
  notifyLocalWrite(stores)
}

// --- change notifications (in-tab pub/sub + cross-tab mirror via BroadcastChannel) ---

type Listener = { stores: ReadonlySet<LocalStoreName>; callback: () => void }
const listeners = new Set<Listener>()

/**
 * Subscribes to local writes touching any of `stores`. The callback fires
 * after the write transaction has committed, so re-reads observe the new data.
 * With `startCrossTabSync` active it also fires for writes committed in *other*
 * tabs, so `useLocal` subscribers stay consistent across tabs (phase 6).
 */
export function subscribeLocal(
  stores: readonly LocalStoreName[],
  callback: () => void,
): () => void {
  const listener: Listener = { stores: new Set(stores), callback }
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/** Fire in-tab subscribers whose stores intersect `stores`. */
function notifyLocalListeners(stores: readonly LocalStoreName[]): void {
  for (const listener of listeners) {
    if (stores.some((s) => listener.stores.has(s))) listener.callback()
  }
}

function notifyLocalWrite(stores: readonly LocalStoreName[]): void {
  notifyLocalListeners(stores)
  // Mirror the write to other tabs so their useLocal subscribers re-render too
  // (offline-first spec A2, phase 6). Remote messages only re-fire listeners;
  // they are never re-broadcast, so there is no echo loop.
  postCrossTab({ kind: 'local-write', stores: [...stores] })
}

let crossTabUnsubscribe: (() => void) | null = null

/**
 * Bridge writes committed in other tabs into this tab's change notifications, so
 * a local write elsewhere re-renders this tab's `useLocal` subscribers (offline
 * -first spec A2, phase 6). Idempotent; call once at app startup.
 */
export function startCrossTabSync(): void {
  if (crossTabUnsubscribe) return
  crossTabUnsubscribe = subscribeCrossTab((message) => {
    if (message.kind === 'local-write') notifyLocalListeners(message.stores)
  })
}

// --- recipes ---

export async function getLocalRecipe(id: string): Promise<Recipe | null> {
  return readTx(['recipes'], async (tx) => {
    const recipe = await promisifyRequest<Recipe | undefined>(tx.objectStore('recipes').get(id))
    return recipe ?? null
  })
}

/**
 * All locally known recipes, sorted by name like the server list endpoint.
 * Returns `null` when the full list has never been pulled and nothing is
 * stored — "unknown", as opposed to a known-empty list.
 */
export async function listLocalRecipes(): Promise<Recipe[] | null> {
  return readTx(['recipes', 'syncMeta'], async (tx) => {
    const [recipes, pulledMeta] = await Promise.all([
      promisifyRequest<Recipe[]>(tx.objectStore('recipes').getAll()),
      promisifyRequest<SyncMetaRecord | undefined>(
        tx.objectStore('syncMeta').get(RECIPES_PULLED_AT_KEY),
      ),
    ])
    if (pulledMeta == null && recipes.length === 0) return null
    return recipes.sort((a, b) => a.doc.name.localeCompare(b.doc.name))
  })
}

const RECIPE_GENERATION_KEY = 'recipes:writeGeneration'
const RECIPE_REVISION_PREFIX = 'recipes:writeRevision:'
export interface RecipePullGuard {
  generation: number
  pendingKeys: string[]
}

/** Capture before GET, in the same transaction scope used by recipe writers. */
export async function beginRecipePull(): Promise<RecipePullGuard> {
  return readTx(['outbox', 'syncMeta'], async tx => {
    const [generation, ops] = await Promise.all([
      promisifyRequest<SyncMetaRecord | undefined>(tx.objectStore('syncMeta').get(RECIPE_GENERATION_KEY)),
      promisifyRequest<OutboxOp[]>(tx.objectStore('outbox').getAll()),
    ])
    return {
      generation: (generation?.value as number | undefined) ?? 0,
      pendingKeys: ops.filter(op => op.entity === 'recipe').map(op => op.key),
    }
  })
}

/**
 * Reconcile against writes pending at GET start, pending now, or committed
 * since GET start (even if their push has already drained). The shared
 * recipes/outbox/syncMeta transaction serializes with mutations in every tab.
 * Protected keys retain their current record or deletion absence. Only full
 * list responses remove omitted unprotected keys. Local revision tombstones
 * must survive drains: an older request may still be in flight in another tab.
 */
export async function applyRecipePull(recipes: Recipe[], fullList: boolean, guard: RecipePullGuard, checkSession?: () => void): Promise<void> {
  await writeTx(['recipes', 'outbox', 'syncMeta'], async (tx) => {
    const store = tx.objectStore('recipes')
    const [ops, local, metadata] = await Promise.all([
      promisifyRequest<OutboxOp[]>(tx.objectStore('outbox').getAll()),
      promisifyRequest<Recipe[]>(store.getAll()),
      promisifyRequest<SyncMetaRecord[]>(tx.objectStore('syncMeta').getAll()),
    ])
    checkSession?.()
    const protectedKeys = new Set([...guard.pendingKeys, ...ops.filter(op => op.entity === 'recipe').map(op => op.key)])
    // A successful push can remove an op before this older GET resolves. Durable
    // per-key generations (including delete tombstones) survive that drain and
    // are shared by every tab; do not roll those keys back to the stale response.
    for (const record of metadata) {
      if (record.key.startsWith(RECIPE_REVISION_PREFIX) && (record.value as number) > guard.generation) {
        protectedKeys.add(record.key.slice(RECIPE_REVISION_PREFIX.length))
      }
    }
    if (fullList) {
      store.clear()
      for (const recipe of local) if (protectedKeys.has(recipe.id)) store.put(recipe)
      tx.objectStore('syncMeta').put({ key: RECIPES_PULLED_AT_KEY, value: Date.now() })
    }
    for (const recipe of recipes) if (!protectedKeys.has(recipe.id)) store.put(recipe)
  })
}

/** Claim the next write generation for one recipe key, inside `tx`. */
async function bumpRecipeRevision(tx: IDBTransaction, key: string): Promise<void> {
  const meta = tx.objectStore('syncMeta')
  const current = await promisifyRequest<SyncMetaRecord | undefined>(meta.get(RECIPE_GENERATION_KEY))
  const generation = ((current?.value as number | undefined) ?? 0) + 1
  meta.put({ key: RECIPE_GENERATION_KEY, value: generation })
  meta.put({ key: `${RECIPE_REVISION_PREFIX}${key}`, value: generation })
}

/** Commit optimistic recipe state and its durable protection together. */
export async function writeRecipeMutation(recipe: Recipe | null, op: OutboxOp): Promise<void> {
  await writeTx(['recipes', 'outbox', 'syncMeta'], async tx => {
    await bumpRecipeRevision(tx, op.key)
    if (recipe) tx.objectStore('recipes').put(recipe)
    else tx.objectStore('recipes').delete(op.key)
    const { seq: _seq, ...record } = op
    tx.objectStore('outbox').add(record)
  })
}

/**
 * Commit a recipe write the server has already applied (photo attach/remove)
 * with the same durable protection a queued mutation gets. Nothing queues, so
 * only the revision marks it: an older recipe GET still in flight would
 * otherwise put its pre-write snapshot back.
 */
export async function writeRecipeRevision(recipe: Recipe): Promise<void> {
  await writeTx(['recipes', 'syncMeta'], async tx => {
    await bumpRecipeRevision(tx, recipe.id)
    tx.objectStore('recipes').put(recipe)
  })
}

/** Replaces the whole recipe collection with the server's list (full pull). */
export async function replaceLocalRecipes(recipes: Recipe[]): Promise<void> {
  await writeTx(['recipes', 'syncMeta'], (tx) => {
    const store = tx.objectStore('recipes')
    store.clear()
    for (const recipe of recipes) store.put(recipe)
    tx.objectStore('syncMeta').put({ key: RECIPES_PULLED_AT_KEY, value: Date.now() })
  })
}

export async function putLocalRecipe(recipe: Recipe): Promise<void> {
  await writeTx(['recipes'], (tx) => {
    tx.objectStore('recipes').put(recipe)
  })
}

export async function deleteLocalRecipe(id: string): Promise<void> {
  await writeTx(['recipes'], (tx) => {
    tx.objectStore('recipes').delete(id)
  })
}

// --- request-relative week protection (shared across tabs and successful drains) ---

type WeekStore = 'mealPlans' | 'shoppingLists'
const WEEK_REVISION_PREFIX = 'weekRevision:'
const weekRevisionKey = (store: WeekStore, week: string) => `${WEEK_REVISION_PREFIX}${store}:${week}`
function weekOps(ops: OutboxOp[], store: WeekStore, week: string): OutboxOp[] {
  return ops.filter(op => store === 'mealPlans'
    ? op.entity === 'mealPlan' && op.key === week
    : op.entity.startsWith('shopping') && opTouchesWeek(op, week))
}
/** A shopping op's week, plus the target week of a move to next week. */
function opTouchesWeek(op: OutboxOp, week: string): boolean {
  const payload = op.payload as { weekId?: string; toWeekId?: string } | undefined
  return payload?.weekId === week || (op.entity === 'shoppingCarryOver' && payload?.toWeekId === week)
}
export interface WeekPullGuard { generation: number; pendingIds: string[] }
export async function beginWeekPull(store: WeekStore, week: string): Promise<WeekPullGuard> {
  return readTx(['syncMeta', 'outbox'], async tx => {
    const [meta, ops] = await Promise.all([
      promisifyRequest<SyncMetaRecord | undefined>(tx.objectStore('syncMeta').get(weekRevisionKey(store, week))),
      promisifyRequest<OutboxOp[]>(tx.objectStore('outbox').getAll()),
    ])
    return { generation: (meta?.value as number) ?? 0, pendingIds: weekOps(ops, store, week).map(op => op.opId) }
  })
}

/** Returns false when a newer local write needs a fresh catch-up snapshot. */
export async function applyWeekPull(store: WeekStore, week: string, server: MealPlanDoc | PersistedShoppingListDoc, guard: WeekPullGuard, checkSession?: () => void): Promise<boolean> {
  let applied = false
  await writeTx([store, 'outbox', 'syncMeta'], async tx => {
    const [meta, ops] = await Promise.all([
      promisifyRequest<SyncMetaRecord | undefined>(tx.objectStore('syncMeta').get(weekRevisionKey(store, week))),
      promisifyRequest<OutboxOp[]>(tx.objectStore('outbox').getAll()),
    ])
    checkSession?.()
    const pending = weekOps(ops, store, week)
    if (((meta?.value as number) ?? 0) !== guard.generation || guard.pendingIds.some(id => !pending.some(op => op.opId === id))) return
    let doc = server
    if (store === 'mealPlans' && pending.length) {
      const first = pending[0].payload as MealPlanOpPayload
      const last = pending[pending.length - 1].payload as MealPlanOpPayload
      doc = mergeMealPlan(first.baseDoc, last.nextDoc, server as MealPlanDoc, week)
    } else if (store === 'shoppingLists') {
      doc = applyShoppingOps(server as PersistedShoppingListDoc, pending, week) ?? server
    }
    tx.objectStore(store).put(doc, week)
    applied = true
  })
  return applied
}

async function queueWeekMutation(tx: IDBTransaction, store: WeekStore, week: string, op: OutboxOp): Promise<void> {
  const meta = tx.objectStore('syncMeta')
  const key = weekRevisionKey(store, week)
  const current = await promisifyRequest<SyncMetaRecord | undefined>(meta.get(key))
  meta.put({ key, value: ((current?.value as number) ?? 0) + 1 })
  const { seq: _seq, ...record } = op
  tx.objectStore('outbox').add(record)
}

export async function writeMealPlanMutation(week: string, nextDoc: MealPlanDoc, op: OutboxOp): Promise<void> {
  await writeTx(['mealPlans', 'outbox', 'syncMeta'], async tx => {
    const store = tx.objectStore('mealPlans')
    const baseDoc = await promisifyRequest<MealPlanDoc | undefined>(store.get(week)) ?? { weekIdentifier: week, defaultPersons: null, assignments: [] }
    store.put(nextDoc, week)
    await queueWeekMutation(tx, 'mealPlans', week, { ...op, payload: { baseDoc, nextDoc } })
  })
}

const PULL_DEMAND_PREFIX = 'pullDemand:'
/** How long demand keeps a view in the background catch-up after its last use. */
const PULL_DEMAND_TTL_MS = 7 * 24 * 60 * 60 * 1000
/** Ceiling on demanded keys; the batch is fetched serially on every pass. */
const MAX_PULL_DEMAND_KEYS = 24
/** Cached weeks refreshed without explicit demand, newest first. */
const MAX_CACHED_WEEKS = 8

/** Persist demand even when the requested week has never existed locally. */
export const rememberPullKey = (key: string) => setSyncMeta(`${PULL_DEMAND_PREFIX}${key}`, Date.now())

/** Newest cached weeks; older ones refresh when they are opened again. */
function recentWeeks(keys: IDBValidKey[]): string[] {
  return keys.filter((key): key is string => typeof key === 'string')
    .sort((a, b) => b.localeCompare(a)).slice(0, MAX_CACHED_WEEKS)
}

/**
 * Keys the background catch-up should refresh. Demand is durable, so it is
 * bounded by recency as well: every key here is GET-ed serially on each pass,
 * and a profile accumulates a key per recipe opened and per week browsed.
 * Evicted demand is deleted, not merely skipped — otherwise it would be
 * re-gathered on every pass forever.
 */
export async function listKnownPullKeys(): Promise<string[]> {
  const { keys, evicted, undated } = await readTx(['syncMeta', 'mealPlans', 'shoppingLists'], async tx => {
    const [meta, plans, shopping] = await Promise.all([
      promisifyRequest<SyncMetaRecord[]>(tx.objectStore('syncMeta').getAll()),
      promisifyRequest<IDBValidKey[]>(tx.objectStore('mealPlans').getAllKeys()),
      promisifyRequest<IDBValidKey[]>(tx.objectStore('shoppingLists').getAllKeys()),
    ])
    const now = Date.now()
    // Demand persisted before keys carried a timestamp starts its window now.
    const undated = meta.filter(row => row.key.startsWith(PULL_DEMAND_PREFIX) && typeof row.value !== 'number')
      .map(row => row.key)
    const demand = meta.filter(row => row.key.startsWith(PULL_DEMAND_PREFIX))
      .map(row => ({ row: row.key, at: typeof row.value === 'number' ? row.value : now }))
      .sort((a, b) => b.at - a.at)
    const kept = demand.filter(entry => now - entry.at < PULL_DEMAND_TTL_MS).slice(0, MAX_PULL_DEMAND_KEYS)
    const keptRows = new Set(kept.map(entry => entry.row))
    return {
      keys: [...new Set(['recipes', ...kept.map(entry => entry.row.slice(PULL_DEMAND_PREFIX.length)),
        ...recentWeeks(plans).map(week => `mealPlan:${week}`),
        ...recentWeeks(shopping).map(week => `shopping:${week}`)])],
      evicted: demand.filter(entry => !keptRows.has(entry.row)).map(entry => entry.row),
      undated: undated.filter(row => keptRows.has(row)),
    }
  })
  if (evicted.length || undated.length) {
    await writeTx(['syncMeta'], tx => {
      const meta = tx.objectStore('syncMeta')
      for (const row of evicted) meta.delete(row)
      for (const row of undated) meta.put({ key: row, value: Date.now() })
    })
  }
  return keys
}

// --- meal plans (keyed by requested weekIdentifier) ---

export async function getLocalMealPlan(weekId: string): Promise<MealPlanDoc | null> {
  return readTx(['mealPlans'], async (tx) => {
    const doc = await promisifyRequest<MealPlanDoc | undefined>(
      tx.objectStore('mealPlans').get(weekId),
    )
    return doc ?? null
  })
}

export async function putLocalMealPlan(weekId: string, doc: MealPlanDoc): Promise<void> {
  await writeTx(['mealPlans'], (tx) => {
    tx.objectStore('mealPlans').put(doc, weekId)
  })
}

// --- shopping lists (keyed by requested weekIdentifier) ---

export async function getLocalShoppingList(
  weekId: string,
): Promise<PersistedShoppingListDoc | null> {
  return readTx(['shoppingLists'], async (tx) => {
    const doc = await promisifyRequest<PersistedShoppingListDoc | undefined>(
      tx.objectStore('shoppingLists').get(weekId),
    )
    return doc ?? null
  })
}

export async function putLocalShoppingList(
  weekId: string,
  doc: PersistedShoppingListDoc,
): Promise<void> {
  await writeTx(['shoppingLists'], (tx) => {
    tx.objectStore('shoppingLists').put(doc, weekId)
  })
}

/**
 * Week ids with a locally cached shopping list. The store is shared by every
 * tab, so this is the cross-tab answer to "which weeks does the app care
 * about" — used by the live-events reconnect catch-up (design #104 D3).
 */
export async function listLocalShoppingListWeeks(): Promise<string[]> {
  return readTx(['shoppingLists'], async (tx) => {
    const keys = await promisifyRequest<IDBValidKey[]>(
      tx.objectStore('shoppingLists').getAllKeys(),
    )
    return keys.filter((key): key is string => typeof key === 'string')
  })
}

/**
 * Read-modify-write of one week's shopping list in a single transaction, for
 * optimistic item mutations. Returning the input doc unchanged (or `null` for
 * a missing doc) still notifies subscribers; that's harmless.
 */
export async function mutateLocalShoppingList(
  weekId: string,
  mutate: (doc: PersistedShoppingListDoc | null) => PersistedShoppingListDoc | null,
  op?: OutboxOp,
): Promise<void> {
  await writeTx(op ? ['shoppingLists', 'outbox', 'syncMeta'] : ['shoppingLists'], async (tx) => {
    const store = tx.objectStore('shoppingLists')
    const current = await promisifyRequest<PersistedShoppingListDoc | undefined>(
      store.get(weekId),
    )
    const next = mutate(current ?? null)
    if (next != null) store.put(next, weekId)
    if (op) await queueWeekMutation(tx, 'shoppingLists', weekId, { ...op, baseVersion: current?.version })
  })
}

/**
 * Apply a move to next week to both weeks' local lists and queue its one op,
 * in a single transaction so the items are never shown on both lists or
 * neither. Both weeks' revisions are bumped, so an older pull of either can't
 * put its pre-move snapshot back.
 */
export async function writeShoppingCarryOver(
  fromWeek: string,
  toWeek: string,
  mutate: (
    from: PersistedShoppingListDoc | null,
    to: PersistedShoppingListDoc | null,
  ) => { from: PersistedShoppingListDoc | null; to: PersistedShoppingListDoc | null },
  op: OutboxOp,
): Promise<void> {
  await writeTx(['shoppingLists', 'outbox', 'syncMeta'], async (tx) => {
    const store = tx.objectStore('shoppingLists')
    const [from, to] = await Promise.all([
      promisifyRequest<PersistedShoppingListDoc | undefined>(store.get(fromWeek)),
      promisifyRequest<PersistedShoppingListDoc | undefined>(store.get(toWeek)),
    ])
    const next = mutate(from ?? null, to ?? null)
    if (next.from != null) store.put(next.from, fromWeek)
    if (next.to != null) store.put(next.to, toWeek)
    const meta = tx.objectStore('syncMeta')
    const key = weekRevisionKey('shoppingLists', toWeek)
    const current = await promisifyRequest<SyncMetaRecord | undefined>(meta.get(key))
    meta.put({ key, value: ((current?.value as number) ?? 0) + 1 })
    await queueWeekMutation(tx, 'shoppingLists', fromWeek, { ...op, baseVersion: from?.version })
  })
}

// --- sync metadata ---

export async function getSyncMeta<T>(key: string): Promise<T | undefined> {
  return readTx(['syncMeta'], async (tx) => {
    const record = await promisifyRequest<SyncMetaRecord | undefined>(
      tx.objectStore('syncMeta').get(key),
    )
    return record?.value as T | undefined
  })
}

export async function setSyncMeta(key: string, value: unknown, checkSession?: () => void): Promise<void> {
  await writeTx(['syncMeta'], (tx) => {
    checkSession?.()
    tx.objectStore('syncMeta').put({ key, value })
  })
}

// --- outbox (durable mutation queue) ---

/**
 * Append a mutation to the outbox. `seq` is left unset so IndexedDB assigns
 * the next FIFO number; the stored record carries it back on read.
 */
export async function appendOutboxOp(op: OutboxOp): Promise<void> {
  await writeTx(['outbox'], (tx) => {
    const { seq: _seq, ...rest } = op
    tx.objectStore('outbox').add(rest)
  })
}

/** All queued ops (parked included), oldest first. */
export async function listOutboxOps(): Promise<OutboxOp[]> {
  return readTx(['outbox'], async (tx) => {
    const ops = await promisifyRequest<OutboxOp[]>(tx.objectStore('outbox').getAll())
    return ops.sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0))
  })
}

/**
 * Queued ops still waiting to be sent, oldest first. Parked ops are excluded:
 * nothing un-parks them, so treating them as pending would stall the queue
 * permanently. Their intent survives in the pull merges instead.
 */
export async function listPendingOutboxOps(): Promise<OutboxOp[]> {
  return (await listOutboxOps()).filter(op => op.parkedAt == null)
}

/** Persist an existing op (must have `seq`), e.g. to record attempts/parking. */
export async function putOutboxOp(op: OutboxOp): Promise<void> {
  await writeTx(['outbox'], (tx) => {
    tx.objectStore('outbox').put(op)
  })
}

/** Remove a drained op by its sequence key. */
export async function deleteOutboxOp(seq: number, checkSession?: () => void): Promise<void> {
  await writeTx(['outbox'], (tx) => {
    checkSession?.()
    tx.objectStore('outbox').delete(seq)
  })
}

export async function countOutboxOps(): Promise<number> {
  return readTx(['outbox'], async (tx) =>
    promisifyRequest<number>(tx.objectStore('outbox').count()),
  )
}

// --- test support ---

/** Closes the cached connection so tests can swap in a fresh IndexedDB. */
export async function __resetLocalDbForTests(): Promise<void> {
  if (dbPromise) {
    const db = await dbPromise.catch(() => null)
    db?.close()
    dbPromise = null
  }
  listeners.clear()
  crossTabUnsubscribe?.()
  crossTabUnsubscribe = null
}
