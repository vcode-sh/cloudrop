// The JSON form of a type, shared by the server's contexts and the plugin contract: what a value signed into the upload
// token looks like when a later request reads it back.

/**
 * Approximately what a value becomes after JSON.stringify and JSON.parse, for JSON-shaped data such as an authorize
 * result or schema output: a `toJSON` value (a Date) becomes its JSON form, function, symbol and undefined
 * properties vanish, and a property that may be undefined is optional, since JSON leaves out its key. It does not model
 * every JavaScript object: in arrays JSON turns undefined and functions into null, NaN and Infinity become null, and a
 * Map, a Set or a class instance is typed by its own fields while JSON keeps only own enumerable properties (a Map
 * becomes `{}`). Return plain data.
 */
// T is only ever the type being checked, never the one it is checked against, so TypeScript relates Jsonified<A> to
// Jsonified<B> whenever A relates to B: a plugin for { userId } is checked against the routes' results (M12-T5).
// `unknown` reaches the last branch and stays unknown.
export type Jsonified<T> = T extends { toJSON(): infer J }
  ? Jsonified<J>
  : T extends string | number | boolean | null
    ? T
    : // void, not undefined: it covers undefined too, and an onComplete that returns nothing has the result void, which
      // would otherwise reach the `unknown` branch.
      T extends void
      ? never
      : T extends symbol | bigint | ((...args: never[]) => unknown)
        ? never
        : T extends readonly (infer E)[]
          ? Jsonified<E>[]
          : T extends object
            ? // Two maps, the keys JSON always keeps and the ones it may leave out, flattened back into one object.
              Flattened<
                {
                  [K in keyof T as K extends string | number
                    ? Jsonified<T[K]> extends never
                      ? never
                      : undefined extends T[K]
                        ? never
                        : K
                    : never]: Jsonified<T[K]>;
                } & {
                  [K in keyof T as K extends string | number
                    ? Jsonified<T[K]> extends never
                      ? never
                      : undefined extends T[K]
                        ? K
                        : never
                    : never]?: Jsonified<Exclude<T[K], undefined>>;
                }
              >
            : unknown;

/** An intersection of object types as the one object type it describes, the shape editors and type tests show. */
type Flattened<T> = { [K in keyof T]: T[K] };
