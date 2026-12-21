import request from "supertest";
import { beforeEach, describe, expect, it } from "vitest";
import type { RecipeDoc, ShoppingListEntry } from "../domain/types.js";
import { subscribeFamily, type ShoppingListEvent } from "../service/changeEvents.js";
import { buildTestApp, setupAdmin, withAuth, type TestIdentity } from "../test/app.js";
import { useCleanDb } from "../test/db.js";

useCleanDb();
const app = buildTestApp();

const week = "2026-W10";
const otherWeek = "2026-W11";
let token: TestIdentity;
beforeEach(async () => {
  token = await setupAdmin(app);
});

async function createRecipe(doc: Partial<RecipeDoc>): Promise<string> {
  const res = await withAuth(request(app).post("/api/recipes"), token).send(doc);
  return res.body.id as string;
}

async function setPlan(assignments: unknown[], weekId = week): Promise<void> {
  await withAuth(request(app).put(`/api/meal-plans/current?week=${weekId}`), token).send({
    weekIdentifier: weekId,
    assignments,
  });
}

async function getList(weekId = week, identity = token): Promise<request.Response> {
  return withAuth(request(app).get(`/api/shopping-lists?week=${weekId}`), identity);
}

function findItem(res: request.Response, name: string): ShoppingListEntry {
  const item = (res.body.items as ShoppingListEntry[]).find(
    (i) => i.name.toLowerCase() === name.toLowerCase(),
  );
  expect(item, `item "${name}" missing from list`).toBeDefined();
  return item!;
}

describe("GET /api/shopping-lists", () => {
  it("returns an empty list when there is no meal plan", async () => {
    const res = await getList();
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ weekIdentifier: week, items: [], version: 0 });
  });

  it("aggregates ingredients across the week's recipes", async () => {
    const id1 = await createRecipe({
      name: "A",
      ingredients: [{ name: "flour", quantity: "200", unit: "g" }],
      servings: 4,
    });
    const id2 = await createRecipe({
      name: "B",
      ingredients: [{ name: "flour", quantity: "0.5", unit: "kg" }],
      servings: 4,
    });
    await setPlan([
      { day: "monday", recipeId: id1, recipeName: "A" },
      { day: "tuesday", recipeId: id2, recipeName: "B" },
    ]);

    const res = await getList();
    expect(res.status).toBe(200);
    const flour = findItem(res, "flour");
    expect(flour).toMatchObject({ quantity: "700", unit: "g" });
    expect(flour.recipeIds).toHaveLength(2);
  });

  it("scales quantities by persons / servings", async () => {
    const id = await createRecipe({
      name: "Scaled",
      ingredients: [{ name: "rice", quantity: "200", unit: "g" }],
      servings: 4,
    });
    // 2 persons / 4 servings = 0.5 → 100 g
    await setPlan([{ day: "monday", recipeId: id, recipeName: "Scaled", persons: 2 }]);

    const res = await getList();
    const rice = findItem(res, "rice");
    expect(rice).toMatchObject({ quantity: "100", unit: "g" });
  });

  it("returns persisted entries with stable ids and auto-assigned categories", async () => {
    const id = await createRecipe({
      name: "Stir-fry",
      ingredients: [{ name: "chicken breast", quantity: "400", unit: "g" }],
      servings: 4,
    });
    await setPlan([{ day: "monday", recipeId: id, recipeName: "Stir-fry" }]);

    const first = await getList();
    const chicken = findItem(first, "chicken breast");
    expect(chicken).toMatchObject({ category: "meat", checked: false, manual: false });
    expect(chicken.id).toBeTypeOf("string");

    const second = await getList();
    expect(findItem(second, "chicken breast").id).toBe(chicken.id);
  });

  it("keeps id and checked state when a plan edit changes quantities", async () => {
    const id = await createRecipe({
      name: "Bolognese",
      ingredients: [{ name: "minced beef", quantity: "500", unit: "g" }],
      servings: 4,
    });
    await setPlan([{ day: "monday", recipeId: id, recipeName: "Bolognese" }]);
    const beef = findItem(await getList(), "minced beef");
    await withAuth(request(app).patch(`/api/shopping-lists/items/${beef.id}?week=${week}`), token)
      .send({ checked: true })
      .expect(200);

    // Second assignment doubles the quantity and flips the display unit to kg.
    await setPlan([
      { day: "monday", recipeId: id, recipeName: "Bolognese" },
      { day: "tuesday", recipeId: id, recipeName: "Bolognese" },
    ]);

    const updated = findItem(await getList(), "minced beef");
    expect(updated).toMatchObject({ id: beef.id, checked: true, quantity: "1", unit: "kg" });
  });

  it("drops recipe items that leave the plan", async () => {
    const id = await createRecipe({
      name: "Soup",
      ingredients: [{ name: "carrot", quantity: "2", unit: "" }],
      servings: 4,
    });
    await setPlan([{ day: "monday", recipeId: id, recipeName: "Soup" }]);
    await getList();

    await setPlan([]);
    const res = await getList();
    expect(res.body.items).toEqual([]);
  });

  it("401s without a token", async () => {
    const res = await request(app).get("/api/shopping-lists");
    expect(res.status).toBe(401);
  });
});

describe("PATCH /api/shopping-lists/items/:id", () => {
  async function itemFromPlan(name = "milk"): Promise<ShoppingListEntry> {
    const id = await createRecipe({
      name: "R",
      ingredients: [{ name, quantity: "1", unit: "l" }],
      servings: 4,
    });
    await setPlan([{ day: "monday", recipeId: id, recipeName: "R" }]);
    return findItem(await getList(), name);
  }

  it("persists check-off across GETs", async () => {
    const milk = await itemFromPlan();
    const res = await withAuth(
      request(app).patch(`/api/shopping-lists/items/${milk.id}?week=${week}`),
      token,
    ).send({ checked: true });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ id: milk.id, checked: true });

    expect(findItem(await getList(), "milk").checked).toBe(true);
  });

  it("remembers a category override for other weeks' lists", async () => {
    const milk = await itemFromPlan();
    expect(milk.category).toBe("dairy");
    await withAuth(request(app).patch(`/api/shopping-lists/items/${milk.id}?week=${week}`), token)
      .send({ category: "beverages" })
      .expect(200);

    expect(findItem(await getList(), "milk").category).toBe("beverages");

    // A different week's list picks up the family override on first build.
    const id = await createRecipe({
      name: "R2",
      ingredients: [{ name: "milk", quantity: "2", unit: "l" }],
      servings: 4,
    });
    await setPlan([{ day: "monday", recipeId: id, recipeName: "R2" }], otherWeek);
    expect(findItem(await getList(otherWeek), "milk").category).toBe("beverages");
  });

  it("lets two family members check off different items concurrently", async () => {
    const recipeId = await createRecipe({
      name: "Dinner",
      ingredients: [
        { name: "salmon", quantity: "400", unit: "g" },
        { name: "potatoes", quantity: "800", unit: "g" },
      ],
      servings: 4,
    });
    await setPlan([{ day: "monday", recipeId, recipeName: "Dinner" }]);
    const list = await getList();
    const salmon = findItem(list, "salmon");
    const potatoes = findItem(list, "potatoes");

    // Second member joins the family via the invite flow.
    const partner: TestIdentity = { id: "hs-partner", email: "partner@example.com", role: "user" };
    await setupAdmin(app, partner);
    const invite = await withAuth(request(app).post("/api/family/invites"), token).send({
      email: partner.email,
    });
    await withAuth(request(app).post("/api/family/invites/accept"), partner)
      .send({ token: invite.body.token })
      .expect(200);

    const [a, b] = await Promise.all([
      withAuth(
        request(app).patch(`/api/shopping-lists/items/${salmon.id}?week=${week}`),
        token,
      ).send({ checked: true }),
      withAuth(
        request(app).patch(`/api/shopping-lists/items/${potatoes.id}?week=${week}`),
        partner,
      ).send({ checked: true }),
    ]);
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);

    const after = await getList();
    expect(findItem(after, "salmon").checked).toBe(true);
    expect(findItem(after, "potatoes").checked).toBe(true);
  });

  it("404s for an unknown item id", async () => {
    await itemFromPlan();
    const res = await withAuth(
      request(app).patch(
        `/api/shopping-lists/items/00000000-0000-4000-8000-000000000000?week=${week}`,
      ),
      token,
    ).send({ checked: true });
    expect(res.status).toBe(404);
  });

  it("bumps the list version on a matching patch and 409s a stale baseVersion", async () => {
    const milk = await itemFromPlan();
    // The list built by the first GET starts at version 0.
    const first = await withAuth(
      request(app).patch(`/api/shopping-lists/items/${milk.id}?week=${week}`),
      token,
    ).send({ checked: true, baseVersion: 0 });
    expect(first.status).toBe(200);
    expect(first.body.version).toBe(1);

    // A second writer whose baseVersion is still 0 is rejected with the current list.
    const stale = await withAuth(
      request(app).patch(`/api/shopping-lists/items/${milk.id}?week=${week}`),
      token,
    ).send({ checked: false, baseVersion: 0 });
    expect(stale.status).toBe(409);
    expect(stale.body).toMatchObject({ error: "conflict", version: 1 });
    expect(stale.body.items.find((i: { id: string }) => i.id === milk.id).checked).toBe(true);

    // Retried with the fresh version, it applies.
    const retried = await withAuth(
      request(app).patch(`/api/shopping-lists/items/${milk.id}?week=${week}`),
      token,
    ).send({ checked: false, baseVersion: 1 });
    expect(retried.status).toBe(200);
    expect(retried.body.version).toBe(2);
  });

  it("does not bump the version on sync-on-read GETs", async () => {
    const milk = await itemFromPlan();
    await withAuth(request(app).patch(`/api/shopping-lists/items/${milk.id}?week=${week}`), token)
      .send({ checked: true, baseVersion: 0 })
      .expect(200);
    // Two reads in a row must leave the version untouched (version 1 from the
    // single patch above), so a client's baseVersion stays valid across reads.
    await getList();
    const res = await getList();
    expect(res.body.version).toBe(1);
  });

  it("400s on an empty body", async () => {
    const milk = await itemFromPlan();
    const res = await withAuth(
      request(app).patch(`/api/shopping-lists/items/${milk.id}?week=${week}`),
      token,
    ).send({});
    expect(res.status).toBe(400);
  });

  it("edits name, quantity and unit of a manual item", async () => {
    const created = await withAuth(
      request(app).post(`/api/shopping-lists/items?week=${week}`),
      token,
    ).send({ name: "Kaffe" });

    const res = await withAuth(
      request(app).patch(`/api/shopping-lists/items/${created.body.id}?week=${week}`),
      token,
    ).send({ name: "Filterkaffe", quantity: "2", unit: "poser" });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ name: "Filterkaffe", quantity: "2", unit: "poser" });

    const stored = findItem(await getList(), "Filterkaffe");
    expect(stored).toMatchObject({ id: created.body.id, quantity: "2", unit: "poser" });
  });

  it("rejects editing name/quantity/unit on a recipe-derived item", async () => {
    const milk = await itemFromPlan();
    const res = await withAuth(
      request(app).patch(`/api/shopping-lists/items/${milk.id}?week=${week}`),
      token,
    ).send({ name: "Skummet melk" });
    expect(res.status).toBe(400);

    // The recipe item is untouched.
    expect(findItem(await getList(), "milk").name.toLowerCase()).toBe("milk");
  });

  it("still lets a recipe item change category", async () => {
    const milk = await itemFromPlan();
    const res = await withAuth(
      request(app).patch(`/api/shopping-lists/items/${milk.id}?week=${week}`),
      token,
    ).send({ category: "beverages" });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ category: "beverages" });
  });

  it("400s when editing a manual item to a blank name", async () => {
    const created = await withAuth(
      request(app).post(`/api/shopping-lists/items?week=${week}`),
      token,
    ).send({ name: "Kaffe" });
    const res = await withAuth(
      request(app).patch(`/api/shopping-lists/items/${created.body.id}?week=${week}`),
      token,
    ).send({ name: "   " });
    expect(res.status).toBe(400);
  });
});

describe("POST /api/shopping-lists/items", () => {
  it("adds a manual item that survives plan changes", async () => {
    const id = await createRecipe({
      name: "R",
      ingredients: [{ name: "bread", quantity: "1", unit: "" }],
      servings: 4,
    });
    await setPlan([{ day: "monday", recipeId: id, recipeName: "R" }]);
    await getList();

    const created = await withAuth(
      request(app).post(`/api/shopping-lists/items?week=${week}`),
      token,
    ).send({ name: "Kaffe" });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({
      name: "Kaffe",
      category: "beverages",
      manual: true,
      checked: false,
      recipeIds: [],
    });

    // Plan emptied: recipe items go, the manual item stays.
    await setPlan([]);
    const res = await getList();
    expect(res.body.items).toHaveLength(1);
    expect(res.body.items[0]).toMatchObject({ id: created.body.id, name: "Kaffe" });
  });

  it("creates the week's list on the fly when none exists yet", async () => {
    const created = await withAuth(
      request(app).post(`/api/shopping-lists/items?week=${week}`),
      token,
    ).send({ name: "Kaffe" });
    expect(created.status).toBe(201);

    const res = await getList();
    expect(res.body.items).toHaveLength(1);
    expect(res.body.items[0]).toMatchObject({ name: "Kaffe", manual: true });
  });

  it("400s on a blank name", async () => {
    const res = await withAuth(
      request(app).post(`/api/shopping-lists/items?week=${week}`),
      token,
    ).send({ name: "   " });
    expect(res.status).toBe(400);
  });

  it("honours a client-minted item id (offline-first)", async () => {
    const clientId = "11111111-1111-4111-8111-111111111111";
    const created = await withAuth(
      request(app).post(`/api/shopping-lists/items?week=${week}`),
      token,
    ).send({ id: clientId, name: "Kaffe" });
    expect(created.status).toBe(201);
    expect(created.body.id).toBe(clientId);

    const res = await getList();
    expect(res.body.items).toHaveLength(1);
    expect(res.body.items[0].id).toBe(clientId);
  });

  it("is idempotent when the same client id is replayed", async () => {
    const clientId = "22222222-2222-4222-8222-222222222222";
    const first = await withAuth(
      request(app).post(`/api/shopping-lists/items?week=${week}`),
      token,
    ).send({ id: clientId, name: "Kaffe" });
    const second = await withAuth(
      request(app).post(`/api/shopping-lists/items?week=${week}`),
      token,
    ).send({ id: clientId, name: "Kaffe (renamed after replay)" });

    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    // The replay returns the original item, unchanged, and does not duplicate it.
    expect(second.body.id).toBe(clientId);
    expect(second.body.name).toBe("Kaffe");
    const res = await getList();
    expect(res.body.items).toHaveLength(1);
  });

  it("400s on a malformed client id", async () => {
    const res = await withAuth(
      request(app).post(`/api/shopping-lists/items?week=${week}`),
      token,
    ).send({ id: "not-a-uuid", name: "Kaffe" });
    expect(res.status).toBe(400);
  });
});

describe("DELETE /api/shopping-lists/items/:id", () => {
  it("deletes manual items but rejects recipe items", async () => {
    const id = await createRecipe({
      name: "R",
      ingredients: [{ name: "bread", quantity: "1", unit: "" }],
      servings: 4,
    });
    await setPlan([{ day: "monday", recipeId: id, recipeName: "R" }]);
    const bread = findItem(await getList(), "bread");
    const manual = await withAuth(
      request(app).post(`/api/shopping-lists/items?week=${week}`),
      token,
    ).send({ name: "Kaffe" });

    await withAuth(
      request(app).delete(`/api/shopping-lists/items/${manual.body.id}?week=${week}`),
      token,
    ).expect(204);
    await withAuth(
      request(app).delete(`/api/shopping-lists/items/${bread.id}?week=${week}`),
      token,
    ).expect(400);

    const res = await getList();
    expect(res.body.items).toHaveLength(1);
    expect(res.body.items[0].name.toLowerCase()).toBe("bread");
  });

  it("404s for an unknown item id", async () => {
    const id = await createRecipe({
      name: "R",
      ingredients: [{ name: "bread", quantity: "1", unit: "" }],
      servings: 4,
    });
    await setPlan([{ day: "monday", recipeId: id, recipeName: "R" }]);
    await getList();
    const res = await withAuth(
      request(app).delete(
        `/api/shopping-lists/items/00000000-0000-4000-8000-000000000000?week=${week}`,
      ),
      token,
    );
    expect(res.status).toBe(404);
  });
});

describe("POST /api/shopping-lists/status (design #104 D4)", () => {
  async function listWithItem(name = "milk"): Promise<ShoppingListEntry> {
    const id = await createRecipe({
      name: "R",
      ingredients: [{ name, quantity: "1", unit: "l" }],
      servings: 4,
    });
    await setPlan([{ day: "monday", recipeId: id, recipeName: "R" }]);
    return findItem(await getList(), name);
  }

  async function setStatus(
    body: { status: string; baseVersion?: number },
    identity = token,
  ): Promise<request.Response> {
    return withAuth(request(app).post(`/api/shopping-lists/status?week=${week}`), identity).send(
      body,
    );
  }

  async function joinPartner(): Promise<TestIdentity> {
    const partner: TestIdentity = { id: "hs-partner", email: "partner@example.com", role: "user" };
    await setupAdmin(app, partner);
    const invite = await withAuth(request(app).post("/api/family/invites"), token).send({
      email: partner.email,
    });
    await withAuth(request(app).post("/api/family/invites/accept"), partner)
      .send({ token: invite.body.token })
      .expect(200);
    return partner;
  }

  it("approves the week's list, recording who + when and bumping the version", async () => {
    await listWithItem();
    const res = await setStatus({ status: "approved", baseVersion: 0 });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      weekIdentifier: week,
      status: "approved",
      approvedByEmail: token.email,
      version: 1,
    });
    expect(res.body.approvedBy).toBeTypeOf("string");
    expect(new Date(res.body.approvedAt).getTime()).not.toBeNaN();

    // Every family member (and the machine API) sees it on the next read.
    const list = await getList();
    expect(list.body).toMatchObject({
      status: "approved",
      approvedByEmail: token.email,
      approvedAt: res.body.approvedAt,
      version: 1,
    });
  });

  it("404s when the week has no list", async () => {
    const res = await setStatus({ status: "approved" });
    expect(res.status).toBe(404);
  });

  it("409s a stale baseVersion with the current doc", async () => {
    const milk = await listWithItem();
    await withAuth(request(app).patch(`/api/shopping-lists/items/${milk.id}?week=${week}`), token)
      .send({ checked: true, baseVersion: 0 })
      .expect(200);

    const res = await setStatus({ status: "approved", baseVersion: 0 });
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ error: "conflict", version: 1, weekIdentifier: week });
    // Still open — the stale writer must retry against the current version.
    expect(res.body.status).toBeUndefined();
  });

  it("409s approving an already-approved list (concurrent approval loses cleanly)", async () => {
    await listWithItem();
    await setStatus({ status: "approved", baseVersion: 0 }).then((r) => expect(r.status).toBe(200));

    const partner = await joinPartner();
    const res = await setStatus({ status: "approved", baseVersion: 1 }, partner);
    expect(res.status).toBe(409);
    // The conflict body carries the winner so the loser can display them.
    expect(res.body).toMatchObject({
      error: "conflict",
      version: 1,
      status: "approved",
      approvedByEmail: token.email,
    });

    expect((await getList()).body.approvedByEmail).toBe(token.email);
  });

  it("lets any family member reopen, clearing the approval fields", async () => {
    await listWithItem();
    await setStatus({ status: "approved", baseVersion: 0 }).then((r) => expect(r.status).toBe(200));

    const partner = await joinPartner();
    const res = await setStatus({ status: "open", baseVersion: 1 }, partner);
    expect(res.status).toBe(200);
    expect(res.body.version).toBe(2);
    expect(res.body.status).toBeUndefined();
    expect(res.body.approvedBy).toBeUndefined();
    expect(res.body.approvedByEmail).toBeUndefined();
    expect(res.body.approvedAt).toBeUndefined();

    const list = await getList();
    expect(list.body.status).toBeUndefined();
    expect(list.body.version).toBe(2);
  });

  it("treats reopening an already-open list as a no-op (no version bump)", async () => {
    await listWithItem();
    const res = await setStatus({ status: "open" });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ weekIdentifier: week, version: 0 });
    expect((await getList()).body.version).toBe(0);
  });

  it("400s on an unknown status value", async () => {
    await listWithItem();
    const res = await setStatus({ status: "shopping" });
    expect(res.status).toBe(400);
  });

  it("preserves the status fields verbatim across sync-on-read plan changes", async () => {
    const recipeId = await createRecipe({
      name: "Soup",
      ingredients: [{ name: "carrot", quantity: "2", unit: "" }],
      servings: 4,
    });
    await setPlan([{ day: "monday", recipeId, recipeName: "Soup" }]);
    await getList();
    const approved = await setStatus({ status: "approved", baseVersion: 0 });
    expect(approved.status).toBe(200);

    // A plan edit regenerates the items on the next GET; the trip state and
    // version must ride through untouched.
    await setPlan([]);
    const res = await getList();
    expect(res.body.items).toEqual([]);
    expect(res.body).toMatchObject({
      status: "approved",
      approvedByEmail: token.email,
      approvedAt: approved.body.approvedAt,
      version: 1,
    });
  });
});

describe("change-event emission (design #104 D1)", () => {
  // Subscribing straight to the in-process bus observes emission per mutation
  // path without a live SSE stream; the stream itself is covered in
  // events.test.ts. Publishing happens before the response is sent, so an
  // awaited request has already delivered its event here.
  async function captureEvents(): Promise<{ events: ShoppingListEvent[]; stop: () => void }> {
    const me = await withAuth(request(app).get("/api/auth/me"), token);
    const events: ShoppingListEvent[] = [];
    const stop = subscribeFamily(me.body.familyId as string, (evt) => events.push(evt));
    return { events, stop };
  }

  async function planItem(name = "milk"): Promise<ShoppingListEntry> {
    const id = await createRecipe({
      name: "R",
      ingredients: [{ name, quantity: "1", unit: "l" }],
      servings: 4,
    });
    await setPlan([{ day: "monday", recipeId: id, recipeName: "R" }]);
    return findItem(await getList(), name);
  }

  it("PATCH emits exactly one event carrying the bumped version and the user actor", async () => {
    const milk = await planItem();
    const { events, stop } = await captureEvents();
    try {
      await withAuth(request(app).patch(`/api/shopping-lists/items/${milk.id}?week=${week}`), token)
        .send({ checked: true })
        .expect(200);
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        type: "shopping-list.changed",
        week,
        version: 1,
        actor: { kind: "user", label: token.email },
      });
      expect(events[0].actor.id).toBeTypeOf("string");
    } finally {
      stop();
    }
  });

  it("rejected PATCHes (404, 409, 400) emit nothing", async () => {
    const milk = await planItem();
    const { events, stop } = await captureEvents();
    try {
      await withAuth(
        request(app).patch(
          `/api/shopping-lists/items/00000000-0000-4000-8000-000000000000?week=${week}`,
        ),
        token,
      )
        .send({ checked: true })
        .expect(404);
      await withAuth(request(app).patch(`/api/shopping-lists/items/${milk.id}?week=${week}`), token)
        .send({ checked: true, baseVersion: 99 })
        .expect(409);
      await withAuth(request(app).patch(`/api/shopping-lists/items/${milk.id}?week=${week}`), token)
        .send({ name: "not manual" })
        .expect(400);
      expect(events).toEqual([]);
    } finally {
      stop();
    }
  });

  it("POST emits one event; an idempotent replay of the same client id stays silent", async () => {
    const clientId = "33333333-3333-4333-8333-333333333333";
    const { events, stop } = await captureEvents();
    try {
      await withAuth(request(app).post(`/api/shopping-lists/items?week=${week}`), token)
        .send({ id: clientId, name: "Kaffe" })
        .expect(201);
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        type: "shopping-list.changed",
        week,
        actor: { kind: "user", label: token.email },
      });

      // Replaying the outbox create appends nothing, so no second event.
      await withAuth(request(app).post(`/api/shopping-lists/items?week=${week}`), token)
        .send({ id: clientId, name: "Kaffe" })
        .expect(201);
      expect(events).toHaveLength(1);
    } finally {
      stop();
    }
  });

  it("DELETE emits for a manual item and stays silent on a rejected delete", async () => {
    const bread = await planItem("bread");
    const created = await withAuth(
      request(app).post(`/api/shopping-lists/items?week=${week}`),
      token,
    ).send({ name: "Kaffe" });

    const { events, stop } = await captureEvents();
    try {
      await withAuth(
        request(app).delete(`/api/shopping-lists/items/${created.body.id}?week=${week}`),
        token,
      ).expect(204);
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ type: "shopping-list.changed", week });

      await withAuth(
        request(app).delete(`/api/shopping-lists/items/${bread.id}?week=${week}`),
        token,
      ).expect(400);
      expect(events).toHaveLength(1);
    } finally {
      stop();
    }
  });

  it("approve and reopen emit shopping-list.status with the bumped version", async () => {
    await planItem();
    const { events, stop } = await captureEvents();
    try {
      await withAuth(request(app).post(`/api/shopping-lists/status?week=${week}`), token)
        .send({ status: "approved", baseVersion: 0 })
        .expect(200);
      await withAuth(request(app).post(`/api/shopping-lists/status?week=${week}`), token)
        .send({ status: "open", baseVersion: 1 })
        .expect(200);
      expect(events).toHaveLength(2);
      expect(events[0]).toMatchObject({
        type: "shopping-list.status",
        week,
        version: 1,
        actor: { kind: "user", label: token.email },
      });
      expect(events[1]).toMatchObject({ type: "shopping-list.status", week, version: 2 });
    } finally {
      stop();
    }
  });

  it("rejected and no-op status writes (404, 409, reopen-when-open) emit nothing", async () => {
    await planItem();
    const { events, stop } = await captureEvents();
    try {
      await withAuth(request(app).post(`/api/shopping-lists/status?week=${otherWeek}`), token)
        .send({ status: "approved" })
        .expect(404);
      await withAuth(request(app).post(`/api/shopping-lists/status?week=${week}`), token)
        .send({ status: "approved", baseVersion: 99 })
        .expect(409);
      await withAuth(request(app).post(`/api/shopping-lists/status?week=${week}`), token)
        .send({ status: "open" })
        .expect(200);
      expect(events).toEqual([]);
    } finally {
      stop();
    }
  });

  it("sync-on-read GETs never emit (no event storms on reads)", async () => {
    await planItem();
    const { events, stop } = await captureEvents();
    try {
      await getList();
      await getList();
      expect(events).toEqual([]);
    } finally {
      stop();
    }
  });
});

describe("POST /api/shopping-lists/trips — shopping a week in several rounds", () => {
  async function setChecked(itemId: string, checked = true, identity = token): Promise<void> {
    await withAuth(request(app).patch(`/api/shopping-lists/items/${itemId}?week=${week}`), identity)
      .send({ checked })
      .expect(200);
  }

  async function completeTrip(
    body: { id?: string; completedAt?: string; totalCost?: number; baseVersion?: number } = {},
    identity = token,
  ): Promise<request.Response> {
    return withAuth(request(app).post(`/api/shopping-lists/trips?week=${week}`), identity).send(body);
  }

  async function addManual(name: string): Promise<ShoppingListEntry> {
    const res = await withAuth(request(app).post(`/api/shopping-lists/items?week=${week}`), token)
      .send({ name })
      .expect(201);
    return res.body as ShoppingListEntry;
  }

  function names(res: request.Response): string[] {
    return (res.body.items as ShoppingListEntry[]).map((i) => i.name.toLowerCase()).sort();
  }

  it("supports plan two days → shop → plan two more → shop again → ad-hoc top-up", async () => {
    const bolognese = await createRecipe({
      name: "Bolognese",
      ingredients: [
        { name: "onion", quantity: "2", unit: "" },
        { name: "minced beef", quantity: "500", unit: "g" },
      ],
      servings: 4,
    });
    const soup = await createRecipe({
      name: "Soup",
      ingredients: [
        { name: "onion", quantity: "3", unit: "" },
        { name: "carrot", quantity: "4", unit: "" },
      ],
      servings: 4,
    });

    // Day 1: only Monday and Tuesday are planned; a couple of extras are added.
    await setPlan([
      { day: "monday", recipeId: bolognese, recipeName: "Bolognese" },
      { day: "tuesday", recipeId: soup, recipeName: "Soup" },
    ]);
    const coffee = await addManual("Coffee");
    const toothpaste = await addManual("Toothpaste");
    let list = await getList();
    expect(names(list)).toEqual(["carrot", "coffee", "minced beef", "onion", "toothpaste"]);
    expect(findItem(list, "onion").quantity).toBe("5");

    // Shop right away: everything except toothpaste (out of stock) goes in the cart.
    for (const item of list.body.items as ShoppingListEntry[]) {
      if (item.id !== toothpaste.id) await setChecked(item.id);
    }
    const trip1 = await completeTrip({ baseVersion: list.body.version + 4 });
    expect(trip1.status).toBe(201);
    expect(trip1.body.trips).toHaveLength(1);
    expect(trip1.body.trips[0]).toMatchObject({
      completedByEmail: token.email,
      items: expect.arrayContaining([expect.objectContaining({ id: coffee.id, checked: true })]),
    });
    expect(trip1.body.trips[0].items).toHaveLength(4);
    expect(new Date(trip1.body.trips[0].completedAt).getTime()).not.toBeNaN();
    // Only the unbought extra remains open; bought recipe items don't come back on read.
    list = await getList();
    expect(names(list)).toEqual(["toothpaste"]);
    expect(list.body.trips).toHaveLength(1);

    // Day 2: two more dinners later in the week — Bolognese again on Saturday,
    // so onion and beef reappear, but only Saturday's share.
    await setPlan([
      { day: "monday", recipeId: bolognese, recipeName: "Bolognese" },
      { day: "tuesday", recipeId: soup, recipeName: "Soup" },
      { day: "thursday", recipeId: soup, recipeName: "Soup" },
      { day: "saturday", recipeId: bolognese, recipeName: "Bolognese" },
    ]);
    list = await getList();
    expect(names(list)).toEqual(["carrot", "minced beef", "onion", "toothpaste"]);
    expect(findItem(list, "onion")).toMatchObject({ quantity: "5", recipeIds: [soup, bolognese] });
    expect(findItem(list, "onion").sources).toEqual([
      { day: "thursday", recipeId: soup },
      { day: "saturday", recipeId: bolognese },
    ]);
    expect(findItem(list, "minced beef")).toMatchObject({ quantity: "500", unit: "g" });

    // Shop again a day later: this time everything.
    for (const item of list.body.items as ShoppingListEntry[]) await setChecked(item.id);
    const trip2 = await completeTrip();
    expect(trip2.status).toBe(201);
    expect(trip2.body.trips).toHaveLength(2);
    list = await getList();
    expect(list.body.items).toEqual([]);
    expect(list.body.trips).toHaveLength(2);

    // Ad hoc: forgot a few things — add, shop, done. Three rounds in one week.
    const batteries = await addManual("Batteries");
    const bread = await addManual("Bread");
    await setChecked(batteries.id);
    await setChecked(bread.id);
    const trip3 = await completeTrip();
    expect(trip3.status).toBe(201);
    expect(trip3.body.trips).toHaveLength(3);
    expect(trip3.body.trips[2].items.map((i: ShoppingListEntry) => i.name).sort()).toEqual([
      "Batteries",
      "Bread",
    ]);
    expect((await getList()).body.items).toEqual([]);
  });

  it("swapping a day's recipe after shopping brings only the new recipe's ingredients back", async () => {
    const bolognese = await createRecipe({
      name: "Bolognese",
      ingredients: [{ name: "onion", quantity: "2", unit: "" }],
      servings: 4,
    });
    const tacos = await createRecipe({
      name: "Tacos",
      ingredients: [
        { name: "onion", quantity: "1", unit: "" },
        { name: "tortillas", quantity: "8", unit: "" },
      ],
      servings: 4,
    });
    await setPlan([{ day: "monday", recipeId: bolognese, recipeName: "Bolognese" }]);
    const onion = findItem(await getList(), "onion");
    await setChecked(onion.id);
    await completeTrip().then((r) => expect(r.status).toBe(201));

    await setPlan([{ day: "monday", recipeId: tacos, recipeName: "Tacos" }]);
    const list = await getList();
    expect(names(list)).toEqual(["onion", "tortillas"]);
    expect(findItem(list, "onion")).toMatchObject({ quantity: "1", checked: false });
  });

  it("ends the claimed trip: status fields are cleared and the version bumps", async () => {
    const id = await createRecipe({
      name: "R",
      ingredients: [{ name: "milk", quantity: "1", unit: "l" }],
      servings: 4,
    });
    await setPlan([{ day: "monday", recipeId: id, recipeName: "R" }]);
    const milk = findItem(await getList(), "milk");
    await withAuth(request(app).post(`/api/shopping-lists/status?week=${week}`), token)
      .send({ status: "approved", baseVersion: 0 })
      .expect(200);
    await setChecked(milk.id);

    const res = await completeTrip({ baseVersion: 2 });
    expect(res.status).toBe(201);
    expect(res.body.version).toBe(3);
    expect(res.body.status).toBeUndefined();
    expect(res.body.approvedBy).toBeUndefined();
    expect(res.body.approvedByEmail).toBeUndefined();
    expect(res.body.approvedAt).toBeUndefined();
    expect(res.body.items).toEqual([]);
  });

  it("with nothing checked, 'done' on a claimed list just ends the trip (200, no history entry)", async () => {
    const id = await createRecipe({
      name: "R",
      ingredients: [{ name: "milk", quantity: "1", unit: "l" }],
      servings: 4,
    });
    await setPlan([{ day: "monday", recipeId: id, recipeName: "R" }]);
    await getList();
    await withAuth(request(app).post(`/api/shopping-lists/status?week=${week}`), token)
      .send({ status: "approved" })
      .expect(200);

    const res = await completeTrip();
    expect(res.status).toBe(200);
    expect(res.body.status).toBeUndefined();
    expect(res.body.trips).toBeUndefined();
    expect(res.body.version).toBe(2);
  });

  it("with nothing checked on an open list it is a no-op (no version bump)", async () => {
    await addManual("Coffee");
    const res = await completeTrip();
    expect(res.status).toBe(200);
    expect(res.body.trips).toBeUndefined();
    expect(res.body.version).toBe(0);
  });

  it("honours a client-minted trip id and completion time, and replays idempotently", async () => {
    const coffee = await addManual("Coffee");
    await setChecked(coffee.id);
    const tripId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const completedAt = "2026-03-03T17:30:00.000Z";

    const first = await completeTrip({ id: tripId, completedAt });
    expect(first.status).toBe(201);
    expect(first.body.trips[0]).toMatchObject({ id: tripId, completedAt });
    expect(first.body.version).toBe(2);

    // The replay (e.g. an outbox flush after a reload) archives nothing more.
    const bread = await addManual("Bread");
    await setChecked(bread.id);
    const replay = await completeTrip({ id: tripId });
    expect(replay.status).toBe(200);
    expect(replay.body.trips).toHaveLength(1);
    expect(replay.body.items.map((i: ShoppingListEntry) => i.id)).toEqual([bread.id]);
  });

  it("409s a stale baseVersion with the current doc and archives nothing", async () => {
    const coffee = await addManual("Coffee");
    await setChecked(coffee.id);
    const res = await completeTrip({ baseVersion: 0 });
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ error: "conflict", version: 1, weekIdentifier: week });
    expect((await getList()).body.trips).toBeUndefined();
  });

  it("404s when the week has no list, 400s a malformed id or time", async () => {
    expect((await completeTrip()).status).toBe(404);
    await addManual("Coffee");
    expect((await completeTrip({ id: "nope" })).status).toBe(400);
    expect((await completeTrip({ completedAt: "yesterday" })).status).toBe(400);
  });

  it("any family member can complete, and the trip names who did", async () => {
    const coffee = await addManual("Coffee");
    await setChecked(coffee.id);
    const partner: TestIdentity = { id: "hs-partner", email: "partner@example.com", role: "user" };
    await setupAdmin(app, partner);
    const invite = await withAuth(request(app).post("/api/family/invites"), token).send({
      email: partner.email,
    });
    await withAuth(request(app).post("/api/family/invites/accept"), partner)
      .send({ token: invite.body.token })
      .expect(200);

    const res = await completeTrip({}, partner);
    expect(res.status).toBe(201);
    expect(res.body.trips[0]).toMatchObject({ completedByEmail: partner.email });
    expect((await getList()).body.trips[0].completedByEmail).toBe(partner.email);
  });

  describe("DELETE /api/shopping-lists/trips/:id — undo", () => {
    it("moves the trip's items back onto the open list, still checked, and regenerates their plan share", async () => {
      const bolognese = await createRecipe({
        name: "Bolognese",
        ingredients: [{ name: "onion", quantity: "2", unit: "" }],
        servings: 4,
      });
      await setPlan([{ day: "monday", recipeId: bolognese, recipeName: "Bolognese" }]);
      const onion = findItem(await getList(), "onion");
      const coffee = await addManual("Coffee");
      await setChecked(onion.id);
      await setChecked(coffee.id);
      const done = await completeTrip();
      const tripId = done.body.trips[0].id as string;
      expect((await getList()).body.items).toEqual([]);

      const undo = await withAuth(
        request(app).delete(`/api/shopping-lists/trips/${tripId}?week=${week}`),
        token,
      );
      expect(undo.status).toBe(200);
      expect(undo.body.trips).toBeUndefined();
      expect(undo.body.version).toBe(done.body.version + 1);

      const list = await getList();
      expect(names(list)).toEqual(["coffee", "onion"]);
      expect(findItem(list, "onion")).toMatchObject({ id: onion.id, checked: true, quantity: "2" });
      expect(findItem(list, "coffee")).toMatchObject({ id: coffee.id, checked: true, manual: true });
    });

    it("404s for an unknown trip", async () => {
      await addManual("Coffee");
      const res = await withAuth(
        request(app).delete(
          `/api/shopping-lists/trips/00000000-0000-4000-8000-000000000000?week=${week}`,
        ),
        token,
      );
      expect(res.status).toBe(404);
    });
  });

  describe("what the trip cost", () => {
    async function checkedCoffee(): Promise<void> {
      const coffee = await addManual("Coffee");
      await setChecked(coffee.id);
    }

    function patchCost(tripId: string, totalCost: number | null, identity = token) {
      return withAuth(
        request(app).patch(`/api/shopping-lists/trips/${tripId}?week=${week}`),
        identity,
      ).send({ totalCost });
    }

    it("records the amount paid when the trip is completed", async () => {
      await checkedCoffee();
      const done = await completeTrip({ totalCost: 349.5 });
      expect(done.status).toBe(201);
      expect(done.body.trips[0].totalCost).toBe(349.5);
      expect((await getList()).body.trips[0].totalCost).toBe(349.5);
    });

    it("leaves the amount off when the shopper skipped it", async () => {
      await checkedCoffee();
      const done = await completeTrip();
      expect(done.body.trips[0]).not.toHaveProperty("totalCost");
    });

    it("rejects negative, absurd and non-numeric amounts", async () => {
      await checkedCoffee();
      for (const totalCost of [-1, 2_000_000, "349" as unknown as number]) {
        const res = await completeTrip({ totalCost });
        expect(res.status, `totalCost ${String(totalCost)}`).toBe(400);
      }
      expect((await getList()).body.trips).toBeUndefined();
    });

    it("PATCH adds the amount to a trip later, from any member, and bumps the version", async () => {
      await checkedCoffee();
      const done = await completeTrip();
      const tripId = done.body.trips[0].id as string;
      const partner: TestIdentity = { id: "hs-partner", email: "partner@example.com", role: "user" };
      await setupAdmin(app, partner);
      const invite = await withAuth(request(app).post("/api/family/invites"), token).send({
        email: partner.email,
      });
      await withAuth(request(app).post("/api/family/invites/accept"), partner)
        .send({ token: invite.body.token })
        .expect(200);

      const res = await patchCost(tripId, 1249, partner);
      expect(res.status).toBe(200);
      expect(res.body.trips[0]).toMatchObject({ id: tripId, totalCost: 1249 });
      expect(res.body.version).toBe(done.body.version + 1);
      expect((await getList()).body.trips[0].totalCost).toBe(1249);
    });

    it("PATCH with null clears a recorded amount; repeating the same amount is a no-op", async () => {
      await checkedCoffee();
      const done = await completeTrip({ totalCost: 200 });
      const tripId = done.body.trips[0].id as string;

      const same = await patchCost(tripId, 200);
      expect(same.status).toBe(200);
      expect(same.body.version).toBe(done.body.version);

      const cleared = await patchCost(tripId, null);
      expect(cleared.status).toBe(200);
      expect(cleared.body.trips[0]).not.toHaveProperty("totalCost");
      expect(cleared.body.version).toBe(done.body.version + 1);
    });

    it("PATCH 404s for an unknown trip and 400s for a bad amount", async () => {
      await checkedCoffee();
      const done = await completeTrip();
      const tripId = done.body.trips[0].id as string;
      const unknown = await patchCost("00000000-0000-4000-8000-000000000000", 10);
      expect(unknown.status).toBe(404);
      const bad = await withAuth(
        request(app).patch(`/api/shopping-lists/trips/${tripId}?week=${week}`),
        token,
      ).send({});
      expect(bad.status).toBe(400);
    });

    it("another family cannot see or amend the trip", async () => {
      await checkedCoffee();
      const done = await completeTrip({ totalCost: 100 });
      // A fresh identity is JIT-provisioned into a family of its own.
      const stranger = await setupAdmin(app, {
        id: "hs-stranger",
        email: "stranger@example.com",
        role: "user",
      });
      const res = await patchCost(done.body.trips[0].id as string, 1, stranger);
      expect(res.status).toBe(404);
      expect((await getList()).body.trips[0].totalCost).toBe(100);
    });
  });

  describe("events", () => {
    it("a completed trip emits shopping-list.status; undo emits shopping-list.changed; no-ops stay silent", async () => {
      const coffee = await addManual("Coffee");
      const me = await withAuth(request(app).get("/api/auth/me"), token);
      const events: ShoppingListEvent[] = [];
      const stop = subscribeFamily(me.body.familyId as string, (evt) => events.push(evt));
      try {
        await completeTrip().then((r) => expect(r.status).toBe(200)); // nothing checked → no-op
        expect(events).toEqual([]);

        await setChecked(coffee.id);
        events.length = 0;
        const done = await completeTrip();
        expect(events).toHaveLength(1);
        expect(events[0]).toMatchObject({
          type: "shopping-list.status",
          week,
          version: done.body.version,
          actor: { kind: "user", label: token.email },
        });

        await withAuth(
          request(app).delete(`/api/shopping-lists/trips/${done.body.trips[0].id}?week=${week}`),
          token,
        ).expect(200);
        expect(events).toHaveLength(2);
        expect(events[1]).toMatchObject({ type: "shopping-list.changed", week });
      } finally {
        stop();
      }
    });
  });
});

describe("POST /api/shopping-lists/status — ready", () => {
  async function listWithItem(): Promise<void> {
    await withAuth(request(app).post(`/api/shopping-lists/items?week=${week}`), token)
      .send({ name: "Coffee" })
      .expect(201);
  }

  async function setStatus(
    body: { status: string; baseVersion?: number },
    identity = token,
  ): Promise<request.Response> {
    return withAuth(request(app).post(`/api/shopping-lists/status?week=${week}`), identity).send(
      body,
    );
  }

  it("marks an open list ready, recording who + when, and bumps the version", async () => {
    await listWithItem();
    const res = await setStatus({ status: "ready", baseVersion: 0 });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: "ready", readyByEmail: token.email, version: 1 });
    expect(res.body.readyBy).toBeTypeOf("string");
    expect(new Date(res.body.readyAt).getTime()).not.toBeNaN();
    expect((await getList()).body).toMatchObject({ status: "ready", readyByEmail: token.email });
  });

  it("marking ready twice is a no-op; approving a ready list clears the ready fields", async () => {
    await listWithItem();
    await setStatus({ status: "ready" }).then((r) => expect(r.status).toBe(200));
    const again = await setStatus({ status: "ready" });
    expect(again.status).toBe(200);
    expect(again.body.version).toBe(1);

    const approved = await setStatus({ status: "approved", baseVersion: 1 });
    expect(approved.status).toBe(200);
    expect(approved.body).toMatchObject({ status: "approved", approvedByEmail: token.email, version: 2 });
    expect(approved.body.readyBy).toBeUndefined();
    expect(approved.body.readyByEmail).toBeUndefined();
    expect(approved.body.readyAt).toBeUndefined();
  });

  it("marking ready while someone is shopping is a satisfied intent, not a conflict", async () => {
    await listWithItem();
    await setStatus({ status: "approved" }).then((r) => expect(r.status).toBe(200));
    const res = await setStatus({ status: "ready" });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: "approved", version: 1 });
  });

  it("reopening a ready list clears the ready fields", async () => {
    await listWithItem();
    await setStatus({ status: "ready" }).then((r) => expect(r.status).toBe(200));
    const res = await setStatus({ status: "open", baseVersion: 1 });
    expect(res.status).toBe(200);
    expect(res.body.status).toBeUndefined();
    expect(res.body.readyBy).toBeUndefined();
    expect(res.body.version).toBe(2);
  });

  it("emits shopping-list.status for a ready transition", async () => {
    await listWithItem();
    const me = await withAuth(request(app).get("/api/auth/me"), token);
    const events: ShoppingListEvent[] = [];
    const stop = subscribeFamily(me.body.familyId as string, (evt) => events.push(evt));
    try {
      await setStatus({ status: "ready" }).then((r) => expect(r.status).toBe(200));
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ type: "shopping-list.status", week, version: 1 });
    } finally {
      stop();
    }
  });
});

describe("POST /api/shopping-lists/carry-overs — move remaining items to next week", () => {
  async function moveRemaining(
    body: { id?: string; movedAt?: string; items?: { sourceId: string; id: string }[] } = {},
    weekId = week,
  ): Promise<request.Response> {
    return withAuth(request(app).post(`/api/shopping-lists/carry-overs?week=${weekId}`), token).send(
      body,
    );
  }

  async function addManual(name: string, weekId = week): Promise<ShoppingListEntry> {
    const res = await withAuth(request(app).post(`/api/shopping-lists/items?week=${weekId}`), token)
      .send({ name })
      .expect(201);
    return res.body as ShoppingListEntry;
  }

  async function setChecked(itemId: string): Promise<void> {
    await withAuth(request(app).patch(`/api/shopping-lists/items/${itemId}?week=${week}`), token)
      .send({ checked: true })
      .expect(200);
  }

  function names(res: request.Response): string[] {
    return (res.body.items as ShoppingListEntry[]).map((i) => i.name.toLowerCase()).sort();
  }

  it("moves unchecked items to next week as manual items and leaves checked ones", async () => {
    const soup = await createRecipe({
      name: "Soup",
      ingredients: [
        { name: "onion", quantity: "3", unit: "" },
        { name: "carrot", quantity: "4", unit: "" },
      ],
      servings: 4,
    });
    await setPlan([{ day: "monday", recipeId: soup, recipeName: "Soup" }]);
    const coffee = await addManual("Coffee");
    await addManual("Toothpaste");
    await setChecked(findItem(await getList(), "onion").id);
    await setChecked(coffee.id);
    await withAuth(
      request(app).patch(
        `/api/shopping-lists/items/${findItem(await getList(), "carrot").id}?week=${week}`,
      ),
      token,
    )
      .send({ category: "frozen" })
      .expect(200);

    const res = await moveRemaining();
    expect(res.status).toBe(201);
    expect(res.body.toWeek).toBe(otherWeek);
    expect(names(res)).toEqual(["coffee", "onion"]);
    expect(res.body.carryOvers).toHaveLength(1);
    expect(res.body.carryOvers[0]).toMatchObject({ toWeek: otherWeek, movedByEmail: token.email });

    // The recipe-derived carrot does not come back on this week's next sync.
    const thisWeek = await getList();
    expect(names(thisWeek)).toEqual(["coffee", "onion"]);

    const nextWeek = await getList(otherWeek);
    expect(names(nextWeek)).toEqual(["carrot", "toothpaste"]);
    expect(findItem(nextWeek, "carrot")).toMatchObject({
      quantity: "4",
      category: "frozen",
      manual: true,
      checked: false,
      recipeIds: [],
    });
  });

  it("adds to an existing next-week list and stays idempotent on the move id", async () => {
    await addManual("Milk", otherWeek);
    const toothpaste = await addManual("Toothpaste");
    const id = "11111111-1111-4111-8111-111111111111";
    const nextId = "22222222-2222-4222-8222-222222222222";
    const body = { id, items: [{ sourceId: toothpaste.id, id: nextId }] };

    expect((await moveRemaining(body)).status).toBe(201);
    const replay = await moveRemaining(body);
    expect(replay.status).toBe(200);
    expect(replay.body.carryOvers).toHaveLength(1);

    const nextWeek = await getList(otherWeek);
    expect(names(nextWeek)).toEqual(["milk", "toothpaste"]);
    expect(findItem(nextWeek, "toothpaste").id).toBe(nextId);
  });

  it("moves only the listed items that are still unchecked", async () => {
    const coffee = await addManual("Coffee");
    const tea = await addManual("Tea");
    const jam = await addManual("Jam");
    await setChecked(tea.id);
    const res = await moveRemaining({
      items: [
        { sourceId: coffee.id, id: "33333333-3333-4333-8333-333333333333" },
        { sourceId: tea.id, id: "44444444-4444-4444-8444-444444444444" },
      ],
    });
    expect(res.status).toBe(201);
    expect(names(res)).toEqual(["jam", "tea"]);
    expect(names(await getList(otherWeek))).toEqual(["coffee"]);
    expect(jam.checked).toBe(false);
  });

  it("is a no-op when nothing is left, 404s without a list, 400s bad input", async () => {
    expect((await moveRemaining()).status).toBe(404);
    const coffee = await addManual("Coffee");
    await setChecked(coffee.id);
    const noop = await moveRemaining();
    expect(noop.status).toBe(200);
    expect(noop.body.carryOvers).toBeUndefined();
    expect((await getList(otherWeek)).body.items).toEqual([]);
    expect((await moveRemaining({ id: "nope" })).status).toBe(400);
    expect((await moveRemaining({ items: [{ sourceId: "x", id: "y" }] })).status).toBe(400);
  });

  it("crosses the year boundary", async () => {
    await addManual("Candles", "2026-W53");
    const res = await moveRemaining({}, "2026-W53");
    expect(res.body.toWeek).toBe("2027-W01");
    expect(names(await getList("2027-W01"))).toEqual(["candles"]);
  });

  it("emits a change event for both weeks", async () => {
    await addManual("Coffee");
    const me = await withAuth(request(app).get("/api/auth/me"), token);
    const events: ShoppingListEvent[] = [];
    const stop = subscribeFamily(me.body.familyId as string, (evt) => events.push(evt));
    try {
      expect((await moveRemaining()).status).toBe(201);
      expect(events.map((e) => [e.type, e.week])).toEqual([
        ["shopping-list.changed", week],
        ["shopping-list.changed", otherWeek],
      ]);
    } finally {
      stop();
    }
  });
});
