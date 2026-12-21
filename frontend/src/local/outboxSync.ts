import type { MealPlanDoc, RecipeDoc } from '@/types'
import { sessionFetch as fetch, ensureLiveSession, sessionGuard } from '@/lib/localSession'
import { trackSync, trackSyncRun } from './syncStatus'

import {
  deleteOutboxOp,
  listOutboxOps,
  listPendingOutboxOps,
  type MealPlanOpPayload,
  type OutboxOp,
  putOutboxOp,
  type RecipeUpdatePayload,
  type ShoppingCarryOverPayload,
  type ShoppingItemCreatePayload,
  type ShoppingItemUpdatePayload,
  type ShoppingStatusPayload,
  type ShoppingTripCompletePayload,
  type ShoppingTripCostPayload,
} from './db'
import { isLeader, onBecomeLeader, postCrossTab, startLeaderElection, subscribeCrossTab } from './crossTab'
import { noteShoppingFlush } from './liveEvents'
import { mergeMealPlan } from './mealPlanMerge'
import { mergeRecipe } from './recipeMerge'

/**
 * How many times a single op re-fetches the current version and retries after
 * a `409` before it is left blocked for the next drain (offline-first A5).
 */
const MAX_CONFLICT_RETRIES = 3

/**
 * Outbox sync engine — the push half of the offline-first sync (spec A6).
 * Drains the durable mutation queue against the server in FIFO order, one op
 * at a time, honouring per-entity ordering and classifying failures so the
 * queue is resilient to being offline, to session loss, and to reloads
 * mid-flush.
 *
 * Deliberately independent of `api.ts`: it must never call `reloadForLogin`
 * (offline-first constraint — a lost session is handled by AuthContext, not
 * here) and it needs the raw status code to decide retry vs. park.
 */

const base = import.meta.env.VITE_API_URL ?? ''

/** How a failed op affects the drain. */
type SendResult =
  | { ok: true }
  /** Network unreachable / server down / 401: whole queue waits and retries. */
  | { ok: false; retry: 'queue'; message: string; status?: number }
  /** 409 conflict: this entity waits (phase-4 resolution), others proceed. */
  | { ok: false; retry: 'key'; message: string; status?: number }
  /** Validation/permission 4xx: park this op, keep draining other entities. */
  | { ok: false; retry: 'park'; message: string; status?: number }

function headers(op: OutboxOp): Record<string, string> {
  return {
    'Content-Type': 'application/json',
    // Idempotency key so a reload mid-flush cannot double-apply on replay.
    'X-Client-Op-Id': op.opId,
  }
}

function weekQuery(weekId: string): string {
  return `?week=${encodeURIComponent(weekId)}`
}

/**
 * Classify a failed (non-2xx) response into a retry disposition, shared by all
 * entities. 401/5xx are transient (queue-wide wait); 409 blocks just this key
 * (phase-4 resolution); other 4xx are permanent (park). Never navigates.
 */
function classifyFailure(status: number, body: string): SendResult {
  if (status === 401) return { ok: false, retry: 'queue', message: 'session expired', status }
  if (status === 409) return { ok: false, retry: 'key', message: 'conflict', status }
  if (status >= 500) return { ok: false, retry: 'queue', message: `server error ${status}`, status }
  return { ok: false, retry: 'park', message: body || `HTTP ${status}`, status }
}

// --- recipe ops ---

async function sendRecipeOp(op: OutboxOp): Promise<SendResult> {
  if (op.type === 'update') return sendRecipeUpdate(op)

  const url = op.type === 'create' ? `${base}/api/recipes` : `${base}/api/recipes/${op.key}`
  const init: RequestInit =
    op.type === 'create'
      ? {
          method: 'POST',
          headers: headers(op),
          body: JSON.stringify({ id: op.key, ...(op.payload as RecipeDoc) }),
        }
      : { method: 'DELETE', headers: headers(op) }

  let res: Response
  try {
    res = await fetch(url, init)
  } catch {
    return { ok: false, retry: 'queue', message: 'network unreachable' }
  }
  if (res.ok) return { ok: true }
  // Deleting something the server no longer has is a no-op success (idempotent).
  if (op.type === 'delete' && res.status === 404) return { ok: true }
  return classifyFailure(res.status, await res.text().catch(() => ''))
}

/**
 * PUT a recipe edit under optimistic concurrency. Sends our `baseVersion`; on a
 * `409` the server returns its current doc + version, we field-merge our changes
 * onto it (`mergeRecipe`) and retry with the fresh version. A `404` means the
 * recipe is gone server-side, so the update is a no-op success.
 */
async function sendRecipeUpdate(op: OutboxOp): Promise<SendResult> {
  const { baseDoc, nextDoc } = op.payload as RecipeUpdatePayload
  const url = `${base}/api/recipes/${op.key}`
  let doc = nextDoc
  let baseVersion = op.baseVersion

  for (let attempt = 0; attempt <= MAX_CONFLICT_RETRIES; attempt++) {
    const body = baseVersion === undefined ? doc : { ...doc, baseVersion }
    let res: Response
    try {
      res = await fetch(url, { method: 'PUT', headers: headers(op), body: JSON.stringify(body) })
    } catch {
      return { ok: false, retry: 'queue', message: 'network unreachable' }
    }
    if (res.ok) return { ok: true }
    if (res.status === 404) return { ok: true }
    if (res.status === 409) {
      const conflict = (await res.json().catch(() => null)) as
        | { doc?: RecipeDoc; version?: number }
        | null
      if (!conflict?.doc || conflict.version === undefined) break
      // Re-merge our original edit onto the server's current doc, not the
      // previously-merged one, so our intent stays relative to `baseDoc`.
      doc = mergeRecipe(baseDoc, nextDoc, conflict.doc)
      baseVersion = conflict.version
      continue
    }
    return classifyFailure(res.status, await res.text().catch(() => ''))
  }
  return { ok: false, retry: 'key', message: 'conflict' }
}

// --- meal-plan ops (whole-doc PUT with a day-level merge onto the server doc) ---

const EMPTY_PLAN = (weekId: string): MealPlanDoc => ({
  weekIdentifier: weekId,
  defaultPersons: null,
  assignments: [],
})

/**
 * Push one meal-plan edit under optimistic concurrency. Re-reads the server's
 * current plan (and its version), re-applies only our changed days onto it
 * (so a co-editor's other-day edits survive), then PUTs the merged doc with the
 * server's version as `baseVersion`. On a `409` (someone wrote between our GET
 * and PUT) we simply re-run the GET+merge against the now-current doc and retry;
 * `mergeMealPlan` is idempotent, so this converges. The reconciled state reaches
 * the local store on the next background pull.
 */
async function sendMealPlanOp(op: OutboxOp): Promise<SendResult> {
  const { baseDoc, nextDoc } = op.payload as MealPlanOpPayload
  const weekId = op.key
  const url = `${base}/api/meal-plans/current${weekQuery(weekId)}`

  for (let attempt = 0; attempt <= MAX_CONFLICT_RETRIES; attempt++) {
    let getRes: Response
    try {
      getRes = await fetch(url, { headers: headers(op) })
    } catch {
      return { ok: false, retry: 'queue', message: 'network unreachable' }
    }
    if (!getRes.ok) return classifyFailure(getRes.status, await getRes.text().catch(() => ''))
    const server: MealPlanDoc & { version?: number } =
      ((await getRes.json().catch(() => null)) as (MealPlanDoc & { version?: number }) | null) ??
      EMPTY_PLAN(weekId)

    const merged = mergeMealPlan(baseDoc, nextDoc, server, weekId)
    const body =
      server.version === undefined ? merged : { ...merged, baseVersion: server.version }

    let putRes: Response
    try {
      putRes = await fetch(url, { method: 'PUT', headers: headers(op), body: JSON.stringify(body) })
    } catch {
      return { ok: false, retry: 'queue', message: 'network unreachable' }
    }
    if (putRes.ok) return { ok: true }
    if (putRes.status === 409) continue
    return classifyFailure(putRes.status, await putRes.text().catch(() => ''))
  }
  return { ok: false, retry: 'key', message: 'conflict' }
}

// --- shopping-item ops (per-item create/update/delete) ---

/**
 * Best-known list version per week, learned across a drain from PATCH results
 * and `409` bodies. Lets a batch of stale-based PATCHes converge on the current
 * version without a 409 on every op. Stale entries only ever cost one extra
 * `409` recovery, so it never needs clearing.
 */
const shoppingVersions = new Map<string, number>()

/** Create / delete: idempotent by item id, so no version precondition applies. */
function shoppingItemInit(op: OutboxOp): { url: string; init: RequestInit } {
  if (op.type === 'create') {
    const { weekId, item } = op.payload as ShoppingItemCreatePayload
    return {
      url: `${base}/api/shopping-lists/items${weekQuery(weekId)}`,
      init: {
        method: 'POST',
        headers: headers(op),
        // The client mints the id; category is omitted so the server
        // (re-)categorizes with its own heuristic + family overrides on sync.
        body: JSON.stringify({
          id: op.key,
          name: item.name,
          quantity: item.quantity,
          unit: item.unit,
        }),
      },
    }
  }
  const { weekId } = op.payload as { weekId: string }
  return {
    url: `${base}/api/shopping-lists/items/${op.key}${weekQuery(weekId)}`,
    init: { method: 'DELETE', headers: headers(op) },
  }
}

async function sendShoppingItemOp(op: OutboxOp): Promise<SendResult> {
  if (op.type === 'update') return sendShoppingItemPatch(op)

  const { url, init } = shoppingItemInit(op)
  let res: Response
  try {
    res = await fetch(url, init)
  } catch {
    return { ok: false, retry: 'queue', message: 'network unreachable' }
  }
  if (res.ok) {
    // The server wrote (and will echo a change event); creates and deletes do
    // not bump the list version, so only the flush recency is worth noting.
    noteShoppingFlush((op.payload as { weekId: string }).weekId)
    return { ok: true }
  }
  // A 404 on delete means the item is already gone server-side — the client's
  // intent is satisfied, so treat it as an idempotent success. No server write
  // happened, so no echo event is expected and nothing is noted.
  if (op.type === 'delete' && res.status === 404) return { ok: true }
  return classifyFailure(res.status, await res.text().catch(() => ''))
}

/**
 * PATCH one shopping-list item under optimistic concurrency (offline-first A5).
 * Sends the list's `baseVersion`; on a `409` (a concurrent item edit bumped the
 * list) the server returns its current version, and we re-send the same
 * single-field patch against it — item-targeted, so a co-editor's other-item
 * change is never clobbered. A `404` means the item is gone (idempotent success).
 */
async function sendShoppingItemPatch(op: OutboxOp): Promise<SendResult> {
  const { weekId, patch } = op.payload as ShoppingItemUpdatePayload
  const url = `${base}/api/shopping-lists/items/${op.key}${weekQuery(weekId)}`
  let baseVersion = shoppingVersions.get(weekId) ?? op.baseVersion

  for (let attempt = 0; attempt <= MAX_CONFLICT_RETRIES; attempt++) {
    const body = baseVersion === undefined ? patch : { ...patch, baseVersion }
    let res: Response
    try {
      res = await fetch(url, { method: 'PATCH', headers: headers(op), body: JSON.stringify(body) })
    } catch {
      return { ok: false, retry: 'queue', message: 'network unreachable' }
    }
    if (res.ok) {
      // The server bumps the list version by exactly one on a matching PATCH.
      const bumped = baseVersion === undefined ? undefined : baseVersion + 1
      if (bumped !== undefined) shoppingVersions.set(weekId, bumped)
      noteShoppingFlush(weekId, bumped)
      return { ok: true }
    }
    if (res.status === 404) return { ok: true }
    if (res.status === 409) {
      const conflict = (await res.json().catch(() => null)) as { version?: number } | null
      if (conflict?.version === undefined) break
      baseVersion = conflict.version
      shoppingVersions.set(weekId, baseVersion)
      continue
    }
    return classifyFailure(res.status, await res.text().catch(() => ''))
  }
  return { ok: false, retry: 'key', message: 'conflict' }
}

// --- shopping-list status ops (approve / reopen, design #104 D4) ---

/**
 * POST an approve/reopen under optimistic concurrency. On a `409` the server
 * returns its current doc + version; if its status already matches our intent
 * (someone approved before us, or already reopened) the op is satisfied — a
 * concurrent approval loses cleanly and the next pull shows the real approver.
 * Otherwise we retry against the fresh version (e.g. items changed since we
 * queued the approval). A `404` means the week has no list row server-side;
 * there is nothing to mark, so the intent is treated as spent (idempotent
 * success, mirroring item PATCH/DELETE 404 handling).
 */
async function sendShoppingStatusOp(op: OutboxOp): Promise<SendResult> {
  const { weekId, status } = op.payload as ShoppingStatusPayload
  const url = `${base}/api/shopping-lists/status${weekQuery(weekId)}`
  let baseVersion = shoppingVersions.get(weekId) ?? op.baseVersion

  for (let attempt = 0; attempt <= MAX_CONFLICT_RETRIES; attempt++) {
    const body = baseVersion === undefined ? { status } : { status, baseVersion }
    let res: Response
    try {
      res = await fetch(url, { method: 'POST', headers: headers(op), body: JSON.stringify(body) })
    } catch {
      return { ok: false, retry: 'queue', message: 'network unreachable' }
    }
    if (res.ok) {
      // A genuine transition bumps the version; the response carries it. Feed
      // the version map and the live-events echo gate (phase-2 handoff on #106).
      const server = (await res.json().catch(() => null)) as { version?: number } | null
      if (server?.version !== undefined) shoppingVersions.set(weekId, server.version)
      noteShoppingFlush(weekId, server?.version)
      return { ok: true }
    }
    if (res.status === 404) return { ok: true }
    if (res.status === 409) {
      const conflict = (await res.json().catch(() => null)) as
        | { version?: number; status?: 'open' | 'ready' | 'approved' }
        | null
      if (conflict?.version === undefined) break
      shoppingVersions.set(weekId, conflict.version)
      // The server is already in our target state: intent satisfied. No write
      // of ours happened, so nothing is noted for the echo gate.
      if ((conflict.status ?? 'open') === status) return { ok: true }
      baseVersion = conflict.version
      continue
    }
    return classifyFailure(res.status, await res.text().catch(() => ''))
  }
  return { ok: false, retry: 'key', message: 'conflict' }
}

// --- shopping-trip ops ("Shopping done" / undo) ---

/**
 * Push a "Shopping done" (POST, idempotent on the client-minted trip id) or an
 * undo (DELETE) under the same optimistic-concurrency contract as status ops.
 * On a `409` the server returns its current doc + version: if our trip id is
 * already in its history the intent is satisfied; otherwise we retry against
 * the fresh version (the server archives whatever is checked *now*, which is
 * what the queue's earlier item ops produced). A `404` means the week has no
 * list (nothing to complete) or the trip is already gone (undo satisfied, and
 * a cost amendment has nothing left to amend).
 *
 * Recording what a trip cost (`update`, PATCH) is keyed by trip id and has no
 * version precondition: it touches one field of one archived trip, so there is
 * nothing for a concurrent item edit to clobber.
 */
async function sendShoppingTripOp(op: OutboxOp): Promise<SendResult> {
  const { weekId } = op.payload as { weekId: string }
  if (op.type === 'delete' || op.type === 'update') {
    const init: RequestInit =
      op.type === 'delete'
        ? { method: 'DELETE', headers: headers(op) }
        : {
            method: 'PATCH',
            headers: headers(op),
            body: JSON.stringify({ totalCost: (op.payload as ShoppingTripCostPayload).totalCost }),
          }
    let res: Response
    try {
      res = await fetch(`${base}/api/shopping-lists/trips/${op.key}${weekQuery(weekId)}`, init)
    } catch {
      return { ok: false, retry: 'queue', message: 'network unreachable' }
    }
    if (res.ok) {
      const server = (await res.json().catch(() => null)) as { version?: number } | null
      if (server?.version !== undefined) shoppingVersions.set(weekId, server.version)
      noteShoppingFlush(weekId, server?.version)
      return { ok: true }
    }
    if (res.status === 404) return { ok: true }
    return classifyFailure(res.status, await res.text().catch(() => ''))
  }

  const { completedAt, totalCost } = op.payload as ShoppingTripCompletePayload
  const url = `${base}/api/shopping-lists/trips${weekQuery(weekId)}`
  let baseVersion = shoppingVersions.get(weekId) ?? op.baseVersion

  for (let attempt = 0; attempt <= MAX_CONFLICT_RETRIES; attempt++) {
    const body = {
      id: op.key,
      completedAt,
      ...(totalCost === undefined ? {} : { totalCost }),
      ...(baseVersion === undefined ? {} : { baseVersion }),
    }
    let res: Response
    try {
      res = await fetch(url, { method: 'POST', headers: headers(op), body: JSON.stringify(body) })
    } catch {
      return { ok: false, retry: 'queue', message: 'network unreachable' }
    }
    if (res.ok) {
      const server = (await res.json().catch(() => null)) as { version?: number } | null
      if (server?.version !== undefined) shoppingVersions.set(weekId, server.version)
      noteShoppingFlush(weekId, server?.version)
      return { ok: true }
    }
    if (res.status === 404) return { ok: true }
    if (res.status === 409) {
      const conflict = (await res.json().catch(() => null)) as
        | { version?: number; trips?: { id: string }[] }
        | null
      if (conflict?.version === undefined) break
      shoppingVersions.set(weekId, conflict.version)
      if (conflict.trips?.some((t) => t.id === op.key)) return { ok: true }
      baseVersion = conflict.version
      continue
    }
    return classifyFailure(res.status, await res.text().catch(() => ''))
  }
  return { ok: false, retry: 'key', message: 'conflict' }
}

// --- move remaining to next week ---

/**
 * Push a "Move remaining to next week" (POST, idempotent on the client-minted
 * move id). It carries no version precondition: the items are named
 * explicitly and the server only moves those still unchecked on the list, so
 * a concurrent edit can't be clobbered. A `404` means the week has no list
 * any more — nothing to move.
 */
async function sendShoppingCarryOverOp(op: OutboxOp): Promise<SendResult> {
  const { weekId, toWeekId, movedAt, items } = op.payload as ShoppingCarryOverPayload
  const body = {
    id: op.key,
    movedAt,
    items: items.map(({ sourceId, item }) => ({ sourceId, id: item.id })),
  }
  let res: Response
  try {
    res = await fetch(`${base}/api/shopping-lists/carry-overs${weekQuery(weekId)}`, {
      method: 'POST',
      headers: headers(op),
      body: JSON.stringify(body),
    })
  } catch {
    return { ok: false, retry: 'queue', message: 'network unreachable' }
  }
  if (res.ok) {
    const server = (await res.json().catch(() => null)) as { version?: number } | null
    if (server?.version !== undefined) shoppingVersions.set(weekId, server.version)
    noteShoppingFlush(weekId, server?.version)
    noteShoppingFlush(toWeekId)
    return { ok: true }
  }
  if (res.status === 404) return { ok: true }
  return classifyFailure(res.status, await res.text().catch(() => ''))
}

async function sendOp(op: OutboxOp): Promise<SendResult> {
  switch (op.entity) {
    case 'recipe':
      return sendRecipeOp(op)
    case 'mealPlan':
      return sendMealPlanOp(op)
    case 'shoppingItem':
      return sendShoppingItemOp(op)
    case 'shoppingStatus':
      return sendShoppingStatusOp(op)
    case 'shoppingTrip':
      return sendShoppingTripOp(op)
    case 'shoppingCarryOver':
      return sendShoppingCarryOverOp(op)
    default:
      return { ok: false, retry: 'park', message: `unsupported entity: ${op.entity as string}` }
  }
}

// --- retry/backoff ---

const INITIAL_BACKOFF_MS = 2_000
const MAX_BACKOFF_MS = 60_000
let backoffMs = 0
let retryTimer: ReturnType<typeof setTimeout> | null = null

function scheduleRetry(): void {
  // While offline, rely on the `online` event rather than a timer that would
  // only fail the same way.
  if (retryTimer != null) return
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return
  backoffMs = backoffMs === 0 ? INITIAL_BACKOFF_MS : Math.min(backoffMs * 2, MAX_BACKOFF_MS)
  retryTimer = setTimeout(() => {
    retryTimer = null
    if (isLeader()) kickOutboxSync()
  }, backoffMs)
}

function resetBackoff(): void {
  backoffMs = 0
  if (retryTimer != null) {
    clearTimeout(retryTimer)
    retryTimer = null
  }
}

// --- drain loop ---

export type PushOutcome = {
  canPull: boolean
  /** Views the server may have changed while applying what we just pushed. */
  pushedKeys: string[]
}
let drainPromise: Promise<PushOutcome> | null = null
let drainFailure: Error | null = null
let rerunRequested = false
const drainPushed = new Set<string>()

/**
 * The pull key a pushed op leaves to reconcile: the server re-categorizes
 * items, bumps list versions and records trips, so the view the write touched
 * is worth refreshing once it lands. Nothing else is.
 */
function pulledAfterPush(op: OutboxOp): string[] {
  switch (op.entity) {
    case 'recipe':
      return ['recipes']
    case 'mealPlan':
      return [`mealPlan:${op.key}`]
    case 'shoppingItem':
    case 'shoppingStatus':
    case 'shoppingTrip': {
      const { weekId } = (op.payload ?? {}) as { weekId?: string }
      return weekId ? [`shopping:${weekId}`] : []
    }
    case 'shoppingCarryOver': {
      // One move, two lists: both weeks changed on the server.
      const { weekId, toWeekId } = op.payload as ShoppingCarryOverPayload
      return [`shopping:${weekId}`, `shopping:${toWeekId}`]
    }
    default:
      return []
  }
}

/**
 * Drain the outbox once: walk active ops in FIFO order, applying each and
 * removing it on success. Returns whether a transient failure asked us to
 * retry the whole queue later.
 */
async function drainOnce(): Promise<{ retryLater: boolean }> {
  const ops = await listOutboxOps()
  const active = ops.filter((op) => op.parkedAt == null)
  if (active.length === 0) return { retryLater: false }

  // Keys we must not advance past this round, to preserve per-entity ordering
  // (a create must precede its later update) without blocking other entities.
  const blockedKeys = new Set(ops.filter(op => op.parkedAt != null).map(op => `${op.entity}:${op.key}`))

  for (const op of active) {
    const keyId = `${op.entity}:${op.key}`
    if (blockedKeys.has(keyId)) continue

    const check = sessionGuard()
    const result = await sendOp(op)
    check()
    if (result.ok) {
      await deleteOutboxOp(op.seq!, check)
      for (const pulled of pulledAfterPush(op)) drainPushed.add(pulled)
      continue
    }

    drainFailure ??= result.message === 'network unreachable'
      ? new TypeError(result.message)
      : Object.assign(new Error(result.message), { status: result.status ?? (result.retry === 'key' ? 409 : 400) })
    const attempted: OutboxOp = { ...op, attempts: op.attempts + 1, lastError: result.message }
    if (result.retry === 'park') {
      await putOutboxOp({ ...attempted, parkedAt: Date.now() })
      blockedKeys.add(keyId)
      continue
    }
    if (result.retry === 'key') {
      await putOutboxOp(attempted)
      blockedKeys.add(keyId)
      continue
    }
    // 'queue' — network/session-wide problem; record the attempt and stop.
    await putOutboxOp(attempted)
    return { retryLater: true }
  }

  return { retryLater: false }
}

/**
 * Drain the outbox, coalescing concurrent callers into a single loop and
 * re-running once more if a mutation was kicked while a drain was in flight.
 */
export function drainOutbox(): Promise<PushOutcome> {
  if (drainPromise) {
    rerunRequested = true
    return drainPromise
  }
  drainPromise = trackSync('outbox', async () => {
    if (!await ensureLiveSession()) throw Object.assign(new Error('Sync needs a matching live session'), { status: 401 })
    drainPushed.clear()
    let retryLater = false
    do {
      rerunRequested = false
      drainFailure = null
      retryLater = (await drainOnce()).retryLater
    } while (rerunRequested && !retryLater)
    if (retryLater) scheduleRetry()
    else resetBackoff()
    if (drainFailure) throw drainFailure
  }).catch(error => {
    // Send failures already chose their retry policy above. Only unexpected
    // store failures need a timer here; parked/conflicting ops do not gain one.
    if (error !== drainFailure) scheduleRetry()
  }).then(async () => ({ canPull: (await listPendingOutboxOps()).length === 0, pushedKeys: [...drainPushed] }))
    .catch(() => ({ canPull: false, pushedKeys: [...drainPushed] }))
    .finally(() => { drainPromise = null })
  return drainPromise
}

/**
 * Fire-and-forget drain, e.g. right after appending a mutation. Only the leader
 * tab drains, so multiple open tabs never double-flush the shared outbox (phase
 * 6); a follower asks the leader to drain instead.
 */
export function kickOutboxSync(): void {
  if (started) scheduleSync()
  else if (isLeader()) void drainOutbox()
  else postCrossTab({ kind: 'outbox-kick', keys: [] })
}

// One reconciliation owner for manual runs, lifecycle events, demand and writes.
const manualKeys = new Set<string>()
let manualRun: Promise<void> | null = null
let syncRequested = false
let catchUpRequested = false
let scheduleTimer: ReturnType<typeof setTimeout> | undefined

/**
 * Reconcile exactly `keys` (plus whatever the push turns out to touch): what a
 * mounted view, a realtime hint or a local write asks for. Bursts coalesce, and
 * an in-flight run gets one trailing push→pull pass.
 *
 * A pass over *everything* the profile still demands is a lifecycle event, not
 * a per-view one — see `scheduleCatchUp`.
 */
export function scheduleSync(keys: string[] = []): void {
  if (!started) return
  if (!isLeader()) {
    postCrossTab({ kind: 'outbox-kick', keys, catchUp: catchUpRequested })
    return
  }
  keys.forEach(key => manualKeys.add(key))
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return
  if (manualRun) { syncRequested = true; return }
  if (scheduleTimer !== undefined) return
  scheduleTimer = setTimeout(() => {
    scheduleTimer = undefined
    void runManualSync([]).catch(() => {})
  }, 0)
}

/**
 * Refresh everything the profile still demands: startup, leadership takeover,
 * reconnect, focus, becoming visible and the manual retry. Navigation is not
 * one of these — a route change reconciles its own views through
 * `scheduleSync`/`requestSync`, so opening a page never replays every week and
 * recipe the profile has ever visited.
 */
export function scheduleCatchUp(): void {
  catchUpRequested = true
  scheduleSync()
}

async function runManualSync(
  keys: string[],
  options: { recover?: boolean; catchUp?: boolean } = {},
): Promise<void> {
  let recover = options.recover ?? false
  if (options.catchUp) catchUpRequested = true
  keys.forEach(key => manualKeys.add(key))
  if (manualRun) { syncRequested = true; return manualRun }
  clearTimeout(scheduleTimer)
  scheduleTimer = undefined
  manualRun = (async () => {
    // One status run for the whole serialized pass: its per-key GETs must not
    // flicker the header between "syncing" and "synced" on every hop.
    const endRun = trackSyncRun()
    try {
      const { getObservedPullKeys, retryPullKeys } = await import('./sync')
      const { listKnownPullKeys } = await import('./db')
      do {
        syncRequested = false
        if (!isLeader() || (typeof navigator !== 'undefined' && navigator.onLine === false)) break
        if (!await ensureLiveSession(recover)) break
        recover = false
        const catchUp = catchUpRequested
        catchUpRequested = false
        if (catchUp) {
          getObservedPullKeys().forEach(key => manualKeys.add(key))
          // Startup discovers existing caches as well as demand persisted before
          // a failed/absent pull. No route needs to mount to keep those fresh.
          if (started) (await listKnownPullKeys()).forEach(key => manualKeys.add(key))
        }
        const push = await drainOutbox() // Includes an already-running drain.
        // What we just pushed may read back differently (server categories,
        // versions, trips), so its view joins this pass — nothing else does.
        push.pushedKeys.forEach(key => manualKeys.add(key))
        const batch = [...manualKeys]
        manualKeys.clear()
        // Retain the conservative manual push-first barrier. Recipe application
        // also protects writes queued after this check, while GETs are in flight.
        if (push.canPull) await retryPullKeys(batch)
      } while (syncRequested || manualKeys.size > 0 || catchUpRequested)
    } finally {
      endRun()
      // Release ownership in the same microtask as the final loop check. A
      // promise .finally() leaves a gap where a kick sees a finished owner.
      manualRun = null
    }
  })()
  return manualRun
}

export const MANUAL_SYNC_TIMEOUT_MS = 60_000
const pendingManual = new Map<string, {
  keys: string[]; catchUp: boolean; resolve: () => void; reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>
}>()
let stopManualMessages: (() => void) | undefined
let stopManualTakeover: (() => void) | undefined

function finishManual(requestId: string, failed: boolean) {
  const pending = pendingManual.get(requestId)
  if (!pending) return
  clearTimeout(pending.timer)
  pendingManual.delete(requestId)
  // Views render this reason directly, so it must map to a translatable
  // transport failure, not an internal English sentence: an unanswered
  // cross-tab request is the leader being unreachable.
  if (failed) pending.reject(new DOMException('Manual sync did not complete', 'TimeoutError'))
  else pending.resolve()
}

function startManualRequests() {
  if (stopManualMessages) return
  stopManualMessages = subscribeCrossTab(message => {
    if (message.kind === 'sync-complete') finishManual(message.requestId, message.failed)
    if (message.kind === 'sync-now' && isLeader()) {
      void runManualSync(message.keys, { recover: true, catchUp: message.catchUp }).then(
        () => postCrossTab({ kind: 'sync-complete', requestId: message.requestId, failed: false }),
        () => postCrossTab({ kind: 'sync-complete', requestId: message.requestId, failed: true }),
      )
    }
  })
  stopManualTakeover = onBecomeLeader(() => {
    for (const [id, pending] of pendingManual) {
      void runManualSync(pending.keys, { recover: true, catchUp: pending.catchUp })
        .then(() => finishManual(id, false), () => finishManual(id, true))
    }
  })
}

/** Run reconciliation here, or in the leader tab, and resolve when it is done. */
async function requestSyncRun(keys: string[], catchUp: boolean): Promise<void> {
  startManualRequests()
  if (catchUp) {
    // Views are observed per tab, so a follower forwards its own rather than
    // leave them to whatever overlap the leader's persisted demand happens to have.
    const { getObservedPullKeys } = await import('./sync')
    keys = [...new Set([...getObservedPullKeys(), ...keys])]
  }
  if (isLeader()) return runManualSync(keys, { recover: true, catchUp })
  const requestId = crypto.randomUUID()
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => finishManual(requestId, true), MANUAL_SYNC_TIMEOUT_MS)
    pendingManual.set(requestId, { keys, catchUp, resolve, reject, timer })
    postCrossTab({ kind: 'sync-now', requestId, keys, catchUp })
  })
}

/** Manual retry: reconcile the whole profile, including keys that last failed. */
export const syncNow = (requestedKeys: string[] = []): Promise<void> =>
  requestSyncRun(requestedKeys, true)

/**
 * Demand from a mounted view or a realtime hint: reconcile those keys only.
 * Navigating between pages must cost the pages' own GETs, nothing more.
 */
export const requestSync = (keys: string[]): Promise<void> => requestSyncRun(keys, false)

// --- lifecycle / triggers ---

let started = false
let stopLifecycle: (() => void) | undefined

/**
 * Register drain triggers and flush anything that survived a reload. Idempotent
 * so it is safe to call once at app startup.
 *
 * Only the elected leader tab drains (phase 6): the reconnect/focus triggers and
 * cross-tab kicks are all gated on leadership so multiple open tabs never
 * double-flush the shared outbox, and a tab that becomes the leader (now, or
 * later when the prior leader's tab closes) flushes whatever is queued.
 */
export function startOutboxSync(): void {
  if (started || typeof window === 'undefined') return
  started = true

  // Elect the single tab that drives draining and re-auth.
  startLeaderElection()
  startManualRequests()

  const onOnline = () => { resetBackoff(); scheduleCatchUp() }
  const onFocus = () => scheduleCatchUp()
  const onVisible = () => { if (document.visibilityState === 'visible') scheduleCatchUp() }
  window.addEventListener('online', onOnline)
  window.addEventListener('focus', onFocus)
  document.addEventListener('visibilitychange', onVisible)
  const stopMessages = subscribeCrossTab(message => {
    if (message.kind !== 'outbox-kick' || !isLeader()) return
    if (message.catchUp) scheduleCatchUp()
    else scheduleSync(message.keys)
  })
  const stopLeader = onBecomeLeader(() => scheduleCatchUp())
  // Followers also request an initial refresh/status from the current leader.
  if (!isLeader()) scheduleCatchUp()
  stopLifecycle = () => {
    window.removeEventListener('online', onOnline)
    window.removeEventListener('focus', onFocus)
    document.removeEventListener('visibilitychange', onVisible)
    stopMessages()
    stopLeader()
  }
}

/** Test hook: clear the module-level drain/backoff state between cases. */
export function __resetOutboxSyncForTests(): void {
  drainPromise = null
  drainFailure = null
  rerunRequested = false
  started = false
  stopLifecycle?.()
  stopLifecycle = undefined
  clearTimeout(scheduleTimer)
  scheduleTimer = undefined
  syncRequested = false
  catchUpRequested = false
  drainPushed.clear()
  shoppingVersions.clear()
  manualKeys.clear()
  manualRun = null
  stopManualMessages?.()
  stopManualTakeover?.()
  stopManualMessages = undefined
  stopManualTakeover = undefined
  for (const pending of pendingManual.values()) clearTimeout(pending.timer)
  pendingManual.clear()
  resetBackoff()
}
