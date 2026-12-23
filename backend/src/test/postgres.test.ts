import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { PRODUCTION_POSTGRES_MAJOR, TEST_POSTGRES_IMAGE, postgresMajor } from "./postgres.js";

const repoFile = (path: string): string =>
  readFileSync(fileURLToPath(new URL(`../../../${path}`, import.meta.url)), "utf8");

const postgresImages = (text: string): string[] =>
  [...text.matchAll(/image:\s*(postgres:[^\s@]+)/g)].map((m) => m[1]);

describe("Postgres used in tests matches production", () => {
  it("uses the production major for the Testcontainers image", () => {
    expect(TEST_POSTGRES_IMAGE).toBe(`postgres:${PRODUCTION_POSTGRES_MAJOR}-alpine`);
  });

  it.each([".github/workflows/ci.yaml", "docker-compose.yml"])(
    "%s runs the same Postgres image",
    (path) => {
      const images = postgresImages(repoFile(path));
      expect(images.length).toBeGreaterThan(0);
      for (const image of images) expect(image).toBe(TEST_POSTGRES_IMAGE);
    },
  );

  it("parses the major from server_version_num", () => {
    expect(postgresMajor("170005")).toBe(17);
    expect(postgresMajor("160015")).toBe(16);
  });
});
