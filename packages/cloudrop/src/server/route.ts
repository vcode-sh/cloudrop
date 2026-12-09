import { type CloudropError, configError } from "../errors.ts";
import type { UploadedFile } from "../protocol/types.ts";
import type { DeleteContext } from "./delete-context.ts";
import type { Refusal } from "./refusal.ts";
import type { Authorized, CallbackAuth, ErasedCallbacks, NoExtra, RouteCallbacks } from "./route-callbacks.ts";
import type {
  AdmitUploadContext,
  AuthorizeContext,
  AuthResult,
  BatchCompleteItem,
  CompleteData,
  KeyContext,
  OwnerContext,
  VerifiedAttributes,
} from "./route-context.ts";
import type { RoutePolicy } from "./route-policy.ts";
import type { SchemaInput, SchemaOutput, StandardSchema } from "./schema.ts";
import type { Size } from "./size.ts";
import type { RouteFunction } from "./store-route.ts";

export { forbidden, isRefusal, type Refusal, rateLimited, refusalError, unauthorized } from "./refusal.ts";

export type Awaitable<T> = T | Promise<T>;

// Symbol.for, not Symbol(): an adapter may come from another copy of cloudrop than the server, and the server must still
// recognise the routes it marks.
export const STORE: unique symbol = Symbol.for("cloudrop.store");
/**
 * The brand a transactional store carries, which its route() puts on each route under STORE. It is a property of the
 * store, so a spread copy of the store (a logging wrapper) keeps it and its routes stay its own.
 */
export const STORE_BRAND: unique symbol = Symbol.for("cloudrop.store-brand");

/** `authorize: allowAnyone` makes a route public. It must be written out: public uploads are never a default. */
export function allowAnyone(): object {
  return {};
}

/** What `prefix` and `key` are handed, with the types erased; `fileMetadata` only on a route with that schema. */
type ErasedKeyContext = Omit<KeyContext<object, unknown, unknown>, "fileMetadata"> & { fileMetadata?: unknown };

/** What the server hands every completion callback about one file, with the types erased. */
interface ErasedCompletion {
  file: UploadedFile;
  metadata: unknown;
  fileMetadata?: unknown;
  verifiedAttributes?: VerifiedAttributes;
}

/**
 * A route with its types erased, as the server runs it. Method syntax makes the typed callbacks assignable: route()
 * has already checked each one against its own context type.
 */
export interface RouteDefinition {
  accept: string | readonly string[];
  maxSize: Size;
  maxFiles?: number;
  metadata?: StandardSchema;
  fileMetadata?: StandardSchema;
  maxFileMetadataBytes?: number;
  visibility?: "public" | "private";
  replace?: boolean;
  tokenTtlSeconds?: number;
  urlTtlSeconds?: number;
  confirmationRetryWindowMs?: number;
  multipartThreshold?: Size;
  deferMultipart?: boolean;
  authorize(context: AuthorizeContext<unknown>): Awaitable<unknown>;
  prefix?(context: ErasedKeyContext): string;
  key?(context: ErasedKeyContext): string;
  admit?(context: AdmitUploadContext<object, unknown, unknown>): Awaitable<unknown>;
  owner?(context: OwnerContext<object, unknown>): Awaitable<string | null>;
  onComplete?(context: ErasedCompletion & { request: Request }): unknown;
  onCompleteBatch?(context: {
    request: Request;
    items: readonly BatchCompleteItem<object, unknown, unknown>[];
  }): unknown;
  afterComplete?(context: ErasedCompletion & { request: Request; data: unknown }): unknown;
  afterCompleteBatch?(context: {
    request: Request;
    items: readonly (BatchCompleteItem<object, unknown, unknown> & { data: unknown })[];
  }): unknown;
  onDelete?(context: DeleteContext): unknown;
  /** The brand of the store whose `route()` made this route, whose `tx` its `onComplete` expects. */
  readonly [STORE]?: object;
}

/**
 * `TAuth` is what `authorize` returns, which plugins are checked against; `TDeleted` and `TErased` are the `context`
 * its `onDelete` declares for `api.deleteFile` and `api.eraseOwner`; `TFileMetadataInput` is what a client sends with
 * each file, the input of the route's `fileMetadata` schema.
 */
export interface Route<
  TMetadataInput = unknown,
  TResult = unknown,
  TAuth = object,
  TDeleted = unknown,
  TErased = TDeleted,
  TFileMetadataInput = unknown,
> {
  readonly definition: RouteDefinition;
  /** Type-only: never set at runtime. */
  readonly "~types"?: {
    readonly metadata: TMetadataInput;
    readonly result: TResult;
    readonly auth: TAuth;
    readonly deleted: TDeleted;
    readonly erased: TErased;
    readonly fileMetadata: TFileMetadataInput;
  };
}

export const ROUTE_CALLBACKS = [
  "prefix",
  "key",
  "admit",
  "owner",
  "onComplete",
  "onCompleteBatch",
  "afterComplete",
  "afterCompleteBatch",
  "onDelete",
] as const;
const POLICY = [
  "accept",
  "maxSize",
  "maxFiles",
  "metadata",
  "fileMetadata",
  "maxFileMetadataBytes",
  "visibility",
  "replace",
  "tokenTtlSeconds",
  "urlTtlSeconds",
  "confirmationRetryWindowMs",
  "multipartThreshold",
  "deferMultipart",
  "authorize",
] as const;

/** JavaScript callers get no type error for an option in the wrong argument, and there it would do nothing. */
function checkPlacement(policy: object, callbacks: object): void {
  const callback = ROUTE_CALLBACKS.find((name) => Object.hasOwn(policy, name));
  if (callback) {
    throw configError(
      `route(): ${callback} belongs in the second argument, which holds the callbacks (${ROUTE_CALLBACKS.join(", ")}): route({ accept, maxSize, authorize }, { ${callback} }).`,
    );
  }
  const option = POLICY.find((name) => Object.hasOwn(callbacks, name));
  if (option) {
    throw configError(
      `route(): ${option} belongs in the first argument, which holds the route's options (${POLICY.join(", ")}). The second takes only the callbacks.`,
    );
  }
}

/**
 * An upload route: `route({ accept, maxSize, authorize }, { prefix, onComplete })`. The second argument is optional
 * and typed from what `authorize` returns.
 */
export function route<
  // The refusals too: a function that only refuses infers its refusal here, which Authorized then removes.
  TAuth extends AuthResult | Refusal | CloudropError,
  TSchema extends StandardSchema | undefined = undefined,
  TResult = null,
  TDeleted = unknown,
  TErased = TDeleted,
  TFileSchema extends StandardSchema | undefined = undefined,
>(
  policy: RoutePolicy<TAuth, TSchema, TFileSchema>,
  callbacks?: RouteCallbacks<
    CallbackAuth<TAuth>,
    SchemaOutput<TSchema>,
    TResult,
    NoExtra,
    TDeleted,
    TErased,
    SchemaOutput<TFileSchema>
  >,
  // NoInfer: written inside createCloudrop({ routes }), the call would otherwise infer TResult from the expected Route
  // and type a route without onComplete as unknown, not null.
): NoInfer<
  Route<
    SchemaInput<TSchema>,
    CompleteData<Awaited<TResult>>,
    Authorized<TAuth>,
    TDeleted,
    TErased,
    SchemaInput<TFileSchema>
  >
> {
  // Plain JavaScript may pass anything; createCloudrop reports a definition without authorize or accept.
  const given: object = policy ?? {};
  checkPlacement(given, callbacks ?? {});
  // The checker cannot relate onComplete's context while TAuth is generic (Jsonified<TAuth> stays deferred); the
  // handler builds exactly the contexts typed above.
  return { definition: { ...given, ...callbacks } as RouteDefinition };
}

/**
 * For store adapters: a route() whose routes carry `brand`, the store's STORE_BRAND, so their `onComplete` and
 * `onDelete` are typed with `TExtra` (the store's `tx`). createCloudrop refuses such a route unless its store carries
 * that brand and has a transaction.
 */
export function routeFor<TExtra extends object>(brand: object): RouteFunction<TExtra> {
  return (policy, callbacks) => ({
    definition: { ...route(policy, callbacks as ErasedCallbacks).definition, [STORE]: brand },
  });
}
