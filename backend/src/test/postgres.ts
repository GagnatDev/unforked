// The PostgreSQL major production runs. Every Postgres the code is tested
// against (Testcontainers in unit tests and the Playwright backend, the CI
// `image` job's service, docker compose) must use this major, so a version
// mismatch shows up here and not in production. See postgres.test.ts.
export const PRODUCTION_POSTGRES_MAJOR = 17;

export const TEST_POSTGRES_IMAGE = `postgres:${PRODUCTION_POSTGRES_MAJOR}-alpine`;

/** Major version from `SHOW server_version_num` (e.g. "170005" → 17). */
export function postgresMajor(serverVersionNum: string): number {
  return Math.floor(Number(serverVersionNum) / 10000);
}
