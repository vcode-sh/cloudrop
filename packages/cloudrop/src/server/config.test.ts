import { afterEach, describe, expect, it, vi } from "vitest";
import { r2 } from "../storage/presets.ts";
import { type CloudropOptions, readConfig } from "./config.ts";
import { allowAnyone, type Route, route } from "./route.ts";
import { importTokenKey, signToken, verifyToken } from "./token.ts";

const storage = r2({
  bucket: "uploads",
  accountId: "0123456789abcdef0123456789abcdef",
  accessKeyId: "k",
  secretAccessKey: "s",
});
const publicStorage = r2({
  bucket: "uploads",
  accountId: "0123456789abcdef0123456789abcdef",
  accessKeyId: "k",
  secretAccessKey: "s",
  publicUrl: "https://cdn.example.com",
});
const files = route({ accept: "*/*", maxSize: "1MB", authorize: allowAnyone });

const SECRET = "test-secret-0123456789abcdef0123456789";

afterEach(() => {
  vi.unstubAllEnvs();
});

/** readConfig, as createCloudrop calls it, with sound defaults and one override, called the way plain JavaScript may call it. */
function create(overrides: Record<string, unknown>) {
  return () =>
    readConfig({ storage, secret: SECRET, routes: { files }, ...overrides } as CloudropOptions<Record<string, Route>>);
}

function invalidRoute(options: Record<string, unknown>) {
  return create({
    routes: { avatar: { definition: { accept: "*/*", maxSize: "1MB", authorize: allowAnyone, ...options } } },
  });
}

describe("readConfig errors", () => {
  it.for<{ name: string; make: () => unknown; message: string }>([
    {
      name: "no routes",
      make: create({ routes: {} }),
      message: "Pass at least one route: routes: { avatar: route({ ... }) }.",
    },
    {
      name: "a maxSize of 0",
      make: invalidRoute({ maxSize: 0 }),
      message: 'Route "avatar": maxSize must be between 1 byte and 5115 GiB, such as 5242880 or "5MB".',
    },
    {
      name: "a public route without publicUrl",
      make: invalidRoute({ visibility: "public" }),
      message:
        'Route "avatar" is public, but the storage has no publicUrl. Pass publicUrl to the storage preset, or make the route private.',
    },
    // "*" would hand every site a credentialed CORS answer.
    {
      name: 'a trusted origin of "*"',
      make: create({ trustedOrigins: ["*"] }),
      message:
        'trustedOrigins: "*" is a pattern, not an origin. Name each origin your pages upload from, such as https://app.example.com.',
    },
    // The URL parser accepts "*" in a host, and no browser ever sends one: the pattern would match no request (M11-R40).
    {
      name: "a trusted origin with a wildcard host",
      make: create({ trustedOrigins: ["https://*.example.org"] }),
      message:
        'trustedOrigins: "https://*.example.org" is a pattern, not an origin. Name each origin your pages upload from, such as https://app.example.com.',
    },
    {
      name: "two plugins with one id",
      make: create({ plugins: [{ id: "a" }, { id: "a" }] }),
      message: "Every plugin needs its own id. Pass each plugin once.",
    },
    {
      name: "a 31-character secret",
      make: create({ secret: "s".repeat(31) }),
      message:
        "Each upload token secret must be text of at least 32 characters. Generate one with `openssl rand -base64 32`.",
    },
    {
      name: "an empty secret list",
      make: create({ secret: [] }),
      message:
        "Missing the upload token secret. Set CLOUDROP_SECRET or pass secret to createCloudrop(); generate one with `openssl rand -base64 32`.",
    },
  ])("throws INVALID_CONFIG for $name", ({ make, message }) => {
    expect(make).toThrow(expect.objectContaining({ code: "INVALID_CONFIG", message }));
  });

  it("accepts a 32-character secret", () => {
    expect(create({ secret: "s".repeat(32) })).not.toThrow();
  });

  // createCloudrop throws only INVALID_CONFIG: a plugin's own error is kept as the cause.
  it("lets a plugin refuse a route it cannot serve", () => {
    const refusal = new Error("images() cannot serve route files");
    const plugin = {
      id: "images",
      server: {
        extendRoute: () => {
          throw refusal;
        },
      },
    };
    expect(create({ plugins: [plugin] })).toThrow(
      expect.objectContaining({
        code: "INVALID_CONFIG",
        message:
          'Plugin "images": extendRoute failed for route "files". Its cause says why; fix the plugin or the route.',
        cause: refusal,
      }),
    );
  });

  // Plugins and the logger see a configuration only once every check has passed.
  it("checks the secret before it warns or calls extendRoute", () => {
    const events: string[] = [];
    const logger = { error: () => {}, warn: () => void events.push("warn") };
    const plugin = { id: "spy", server: { extendRoute: () => void events.push("extendRoute") } };
    const privateFiles = route({ accept: "*/*", maxSize: "1MB", authorize: allowAnyone, visibility: "private" });
    const make = () =>
      readConfig({ storage: publicStorage, secret: "short", routes: { privateFiles }, plugins: [plugin], logger });
    expect(make).toThrow(expect.objectContaining({ code: "INVALID_CONFIG" }));
    expect(events).toEqual([]);
  });
});

// Contract: M14-F4, M14-F12. Each limit added in 1.1 is a whole number within its bounds; one step outside is refused
// at start-up, naming the option, never accepted as a token that is born expired or a body cap of nothing.
describe("readConfig limits added in 1.1", () => {
  const fileMetadata = { "~standard": { version: 1, vendor: "test", validate: (value: unknown) => ({ value }) } };
  const routeWith = (options: Record<string, unknown>) => invalidRoute({ fileMetadata, ...options });

  it.for<{ option: string; inside: number[]; outside: number[]; make: (value: number) => () => unknown }>([
    {
      option: "tokenTtlSeconds",
      inside: [300, 604_800],
      outside: [299, 604_801, 300.5],
      make: (v) => routeWith({ tokenTtlSeconds: v }),
    },
    { option: "urlTtlSeconds", inside: [60, 3600], outside: [59, 3601], make: (v) => routeWith({ urlTtlSeconds: v }) },
    {
      option: "maxFileMetadataBytes",
      inside: [1, 4096],
      outside: [0, 4097],
      make: (v) => routeWith({ maxFileMetadataBytes: v }),
    },
    {
      option: "maxBodyBytes",
      inside: [65_536, 1_048_576],
      outside: [65_535, 1_048_577],
      make: (v) => create({ maxBodyBytes: v }),
    },
    {
      option: "verifyConcurrency",
      inside: [1, 32],
      outside: [0, 33, 1.5],
      make: (v) => create({ verifyConcurrency: v }),
    },
    {
      option: "firstBytes",
      inside: [1, 4096],
      outside: [0, 4097, 1.5],
      make: (v) => create({ plugins: [{ id: "sniffer", server: { firstBytes: v } }] }),
    },
  ])("takes $option at $inside and refuses $outside", ({ option, inside, outside, make }) => {
    for (const value of inside) expect(make(value)).not.toThrow();
    expect(
      outside.map((value) => {
        try {
          make(value)();
          return "accepted";
        } catch (error) {
          const { code, message } = error as { code?: string; message: string };
          return code === "INVALID_CONFIG" && message.includes(option) ? "refused" : message;
        }
      }),
    ).toEqual(outside.map(() => "refused"));
  });

  it("refuses a per-file metadata limit on a route without the schema it limits", () => {
    expect(invalidRoute({ maxFileMetadataBytes: 1024 })).toThrow(expect.objectContaining({ code: "INVALID_CONFIG" }));
  });
});

describe("readConfig defaults", () => {
  const payload = {
    v: 1,
    route: "files",
    id: "f",
    key: "k",
    name: "n",
    size: 1,
    type: "text/plain",
    owner: {},
    metadata: null,
    exp: 2,
  } as const;

  it("signs tokens with the secret from CLOUDROP_SECRET", async () => {
    vi.stubEnv("CLOUDROP_SECRET", SECRET);
    const ready = await readConfig({ storage, routes: { files } }).ready();
    if (ready.error) throw ready.error;
    const token = await signToken(payload, ready.data.signing);
    expect((await verifyToken(token, [await importTokenKey(SECRET)], 1)).data).toEqual(payload);
  });

  it("makes a route public when the storage has a publicUrl, and private otherwise", () => {
    expect([
      readConfig({ storage: publicStorage, secret: SECRET, routes: { files } }).routes.get("files")?.visibility,
      readConfig({ storage, secret: SECRET, routes: { files } }).routes.get("files")?.visibility,
    ]).toEqual(["public", "private"]);
  });

  it("warns when a private route stores files on a bucket with a public URL", () => {
    const warnings: string[] = [];
    const logger = { error: () => {}, warn: (message: string) => void warnings.push(message) };
    const privateFiles = route({ accept: "*/*", maxSize: "1MB", authorize: allowAnyone, visibility: "private" });
    readConfig({ storage: publicStorage, secret: SECRET, routes: { privateFiles }, logger });
    expect(warnings).toEqual([
      'cloudrop: route "privateFiles" is private, but the storage has a publicUrl, so anyone who learns a key can read the file. Serve private files from a bucket without a public domain.',
    ]);
  });
});
