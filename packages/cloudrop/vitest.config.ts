import { configDefaults, defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: "unit",
          include: ["src/**/*.test.ts", "../../scripts/**/*.test.ts"],
          exclude: [...configDefaults.exclude, "src/**/*.integration.test.ts"],
        },
      },
      {
        // Live services: uploads of several MiB and container start-up need longer limits.
        test: {
          name: "integration",
          include: ["src/**/*.integration.test.ts"],
          exclude: [...configDefaults.exclude, "src/**/*.chaos.integration.test.ts", "src/**/*.db.integration.test.ts"],
          testTimeout: 60_000,
          hookTimeout: 120_000,
        },
      },
      {
        // Postgres in Docker and SQLite through node:sqlite (scripts/test-db.sh).
        test: {
          name: "db",
          include: ["src/**/*.db.integration.test.ts"],
          testTimeout: 30_000,
          hookTimeout: 60_000,
        },
      },
      {
        // RustFS behind the chaos proxy (scripts/test-chaos.sh); a row may wait out a Retry-After or a slow link.
        test: {
          name: "chaos",
          include: ["src/**/*.chaos.integration.test.ts"],
          testTimeout: 60_000,
          hookTimeout: 120_000,
        },
      },
    ],
  },
});
