import {
  PostgreSqlContainer,
  type StartedPostgreSqlContainer,
} from "@testcontainers/postgresql";
import { Client } from "pg";
import type { TestProject } from "vitest/node";
import { runMigrations } from "../db/migrate.js";
import { PRODUCTION_POSTGRES_MAJOR, TEST_POSTGRES_IMAGE, postgresMajor } from "./postgres.js";

// Expose the container connection URI to test files via Vitest's inject().
declare module "vitest" {
  export interface ProvidedContext {
    databaseUrl: string;
  }
}

let container: StartedPostgreSqlContainer | undefined;

// One real Postgres for the whole test run; migrations applied once. Tests get
// isolation via TRUNCATE between cases (see test/db.ts).
//
// TEST_DATABASE_URL points the run at an existing (empty!) database instead of
// a Testcontainers one — for environments without Docker. Tests truncate its
// tables, so never point it at real data.
export async function setup(project: TestProject): Promise<void> {
  let uri = process.env.TEST_DATABASE_URL;
  if (!uri) {
    container = await new PostgreSqlContainer(TEST_POSTGRES_IMAGE).start();
    uri = container.getConnectionUri();
    await assertProductionMajor(uri);
  }
  await runMigrations(uri);
  project.provide("databaseUrl", uri);
}

// The image tag pins the major, but check the server itself so a mis-tagged or
// replaced image can't silently test against another major. Skipped for
// TEST_DATABASE_URL, which may be any local stand-in (see AGENTS.md).
async function assertProductionMajor(uri: string): Promise<void> {
  const client = new Client({ connectionString: uri });
  await client.connect();
  try {
    const { rows } = await client.query<{ server_version_num: string }>("SHOW server_version_num");
    const major = postgresMajor(rows[0].server_version_num);
    if (major !== PRODUCTION_POSTGRES_MAJOR) {
      throw new Error(
        `Testcontainers Postgres is ${major}, production is ${PRODUCTION_POSTGRES_MAJOR}`,
      );
    }
  } finally {
    await client.end();
  }
}

export async function teardown(): Promise<void> {
  await container?.stop();
}
