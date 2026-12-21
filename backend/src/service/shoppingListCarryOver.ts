import { randomUUID } from "node:crypto";
import type { Db } from "../db/kysely.js";
import { shiftWeekIdentifier } from "../domain/weekIdentifier.js";
import type {
  PersistedShoppingListDoc,
  ShoppingCarryOver,
  ShoppingListEntry,
  ShoppingListStatus,
} from "../domain/types.js";
import { ShoppingListRepository } from "../storage/shoppingListRepository.js";

export interface CarryOverInput {
  /**
   * Client-minted UUID (offline-first). A replay of an id already recorded on
   * the week is a no-op, so a reload mid-flush cannot move items twice.
   */
  id?: string;
  /** Client clock at the move, so an offline move keeps its real time. */
  movedAt?: string;
  /**
   * Which items to move, and the id each gets on next week's list (minted by
   * the client so its optimistic copy matches the server's). Only items still
   * on this week's open list and unchecked are moved. Omitted: move every
   * unchecked item, with server-minted ids.
   */
  items?: { sourceId: string; id: string }[];
}

export type CarryOverOutcome =
  | { status: "notFound" }
  /** Nothing to move (replayed id, or nothing unchecked left): no write, no event. */
  | { status: "noop"; doc: PersistedShoppingListDoc; version: number; toWeek: string }
  | {
      status: "ok";
      doc: PersistedShoppingListDoc;
      version: number;
      carryOver: ShoppingCarryOver;
      /** Trip state of this week's list after the write, for the notification policy. */
      listStatus: ShoppingListStatus;
      approvedBy?: string;
      toWeek: string;
      target: {
        /** Items appended to next week's list (an idempotent replay appends none). */
        added: number;
        version: number;
        status: ShoppingListStatus;
        approvedBy?: string;
      };
    };

function isUniqueViolation(err: unknown): boolean {
  return typeof err === "object" && err !== null && (err as { code?: string }).code === "23505";
}

/** The moved item as it appears on next week's list: a plain, unchecked manual entry. */
function asNextWeekItem(item: ShoppingListEntry, id: string): ShoppingListEntry {
  return {
    id,
    name: item.name,
    quantity: item.quantity,
    unit: item.unit,
    recipeIds: [],
    category: item.category,
    checked: false,
    manual: true,
  };
}

/**
 * "Move remaining to next week": take what is still unchecked on a week's
 * open list off it and put it on the following week's list, in one
 * transaction so the items are never on both lists or on neither.
 *
 * On next week the items become manual entries (editable, deletable, and
 * kept across plan syncs there). On this week the move is recorded in
 * `carryOvers`; recipe-derived items keep their `sources` there, so the sync
 * stops regenerating them here — exactly as a completed trip does — while
 * anything newly planned still shows up.
 *
 * Rows are locked in week order (this week, then the next), so concurrent
 * moves out of consecutive weeks can't deadlock.
 */
export async function carryOverRemainingItems(
  db: Db,
  familyId: string,
  weekId: string,
  input: CarryOverInput,
  user: { id: string; email: string },
): Promise<CarryOverOutcome> {
  const toWeek = shiftWeekIdentifier(weekId, 1);
  if (!toWeek) return { status: "notFound" };
  const shoppingLists = new ShoppingListRepository(db);

  const run = () =>
    db.transaction().execute(async (trx): Promise<CarryOverOutcome> => {
      const row = await shoppingLists.findRowByWeekForUpdate(trx, familyId, weekId);
      if (!row) return { status: "notFound" };
      const noop = { status: "noop" as const, doc: row.doc, version: row.version, toWeek };
      if (input.id && (row.doc.carryOvers ?? []).some((c) => c.id === input.id)) return noop;

      const remaining = row.doc.items.filter((item) => !item.checked);
      let moves: { item: ShoppingListEntry; id: string }[];
      if (input.items) {
        const byId = new Map(remaining.map((item) => [item.id, item]));
        moves = input.items.flatMap(({ sourceId, id }) => {
          const item = byId.get(sourceId);
          byId.delete(sourceId); // a sourceId listed twice moves once
          return item ? [{ item, id }] : [];
        });
      } else {
        moves = remaining.map((item) => ({ item, id: randomUUID() }));
      }
      if (moves.length === 0) return noop;

      const carryOver: ShoppingCarryOver = {
        id: input.id ?? randomUUID(),
        movedAt: input.movedAt ?? new Date().toISOString(),
        movedBy: user.id,
        movedByEmail: user.email,
        toWeek,
        items: moves.map((m) => m.item),
      };
      const movedIds = new Set(carryOver.items.map((item) => item.id));
      row.doc.items = row.doc.items.filter((item) => !movedIds.has(item.id));
      row.doc.carryOvers = [...(row.doc.carryOvers ?? []), carryOver];
      await shoppingLists.updateDoc(trx, row.id, row.doc, { bumpVersion: true });

      const target = await shoppingLists.findRowByWeekForUpdate(trx, familyId, toWeek);
      const present = new Set((target?.doc.items ?? []).map((item) => item.id));
      const appended = moves
        .filter((m) => !present.has(m.id))
        .map((m) => asNextWeekItem(m.item, m.id));
      if (target) {
        if (appended.length > 0) {
          target.doc.items.push(...appended);
          // Appends don't bump the version, as with any manual add.
          await shoppingLists.updateDoc(trx, target.id, target.doc);
        }
      } else {
        await shoppingLists.insert(trx, familyId, { weekIdentifier: toWeek, items: appended });
      }

      return {
        status: "ok",
        doc: row.doc,
        version: row.version + 1,
        carryOver,
        listStatus: row.doc.status ?? "open",
        approvedBy: row.doc.approvedBy,
        toWeek,
        target: {
          added: appended.length,
          version: target?.version ?? 0,
          status: target?.doc.status ?? "open",
          approvedBy: target?.doc.approvedBy,
        },
      };
    });

  // Next week's row may be created concurrently by its first read or add;
  // the loser of that unique-index race retries once and takes the update path.
  return run().catch((err) => {
    if (!isUniqueViolation(err)) throw err;
    return run();
  });
}
