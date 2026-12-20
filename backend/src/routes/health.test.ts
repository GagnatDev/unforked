import { afterAll, describe, expect, inject, it } from "vitest";
import request from "supertest";
import { Pool } from "pg";
import { buildApp } from "../app.js";
import { createDb, type Db } from "../db/kysely.js";
import { closeTestDb, testDb } from "../test/db.js";

// buildApp needs a db dependency but /health never touches it.
const app = buildApp({ db: {} as Db });

describe("GET /health", () => {
  it("returns a 200 liveness response", async () => {
    const res = await request(app).get("/health");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: "ok" });
  });
});

describe("GET /ready", () => {
  afterAll(closeTestDb);

  it("returns 200 when the database answers", async () => {
    const res = await request(buildApp({ db: testDb() })).get("/ready");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: "ready" });
  });

  it("returns 503 without error details when the database query fails", async () => {
    const pool = new Pool({ connectionString: inject("databaseUrl") });
    await pool.end(); // any query on an ended pool rejects
    const res = await request(buildApp({ db: createDb(pool) })).get("/ready");
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ status: "unavailable" });
  });

  it("returns 503 when the database does not answer within the timeout", async () => {
    // A pool whose connect() never settles simulates a hung database.
    const hungPool = { connect: () => new Promise(() => {}) } as unknown as Pool;
    const res = await request(
      buildApp({ db: createDb(hungPool), readiness: { timeoutMs: 20 } }),
    ).get("/ready");
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ status: "unavailable" });
  });
});
