// sqlStore's identifier-injection guard and transactional route branding.
// Everything a store does is proven by the store contract on real databases (sql.db.integration.test.ts).

import { expect, test } from "vitest";
import { brandOf, storeOfRoute } from "../server/store-route.ts";
import { pgExecutor, type SqlExecutor, sqlStore } from "./sql.ts";

const executor = (dialect: string): SqlExecutor =>
  ({
    dialect,
    query: async () => [],
    batch: async () => [],
  }) as SqlExecutor;

test("a table name with a quote is refused with INVALID_CONFIG naming the option", () => {
  expect(() => sqlStore(executor("postgres"), { tables: { files: 'files"; DROP TABLE x; --' } })).toThrow(
    expect.objectContaining({
      code: "INVALID_CONFIG",
      message:
        'The files table name "files\\"; DROP TABLE x; --" is not allowed. Use letters, digits and "_", not starting with a digit: { tables: { files: "..." } }.',
    }),
  );
});

test("routes of a transactional store are branded with that store", () => {
  const pool = { query: async () => ({ rows: [] }), connect: async () => ({ ...pool, release() {} }) };
  const pgStore = sqlStore(pgExecutor(pool), { transaction: true });
  const pgRoute = pgStore.route(
    { accept: "image/*", maxSize: 5_000_000, authorize: () => ({ userId: "u-1" }) },
    { onComplete: async () => {} },
  );
  expect(storeOfRoute(pgRoute.definition)).toBe(brandOf(pgStore));
});
