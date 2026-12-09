// What plain JavaScript can get wrong in upload() and start(), refused before any request (S17, ruling S-2).

import { fail, ok, type Result } from "../errors.ts";
import { invalidInput, isPlainObject } from "../input.ts";
import { createGate, type Gate } from "./gate.ts";
import type { FileInput, UploadOptions } from "./upload-options.ts";

/** The steps a job runs on its files before /upload (prepare.ts), present when the call asked for one. */
export interface Pipeline extends Pick<UploadOptions, "prepareFile" | "beforeStart" | "chunkSize"> {
  /** One for the job: `prepareConcurrency` prepareFile calls at once, whatever chunk they belong to. */
  prepareGate: Gate;
  /** `chunkConcurrency` chunks between the start of their preparing and their /upload's answer. */
  chunkGate: Gate;
}

export interface Arguments {
  route: string;
  /** Each file with its own metadata, undefined for a file passed without. */
  files: FileInput[];
  metadata: unknown;
  signal: AbortSignal;
  pipeline: Pipeline | null;
}

/**
 * What `read` returns, or undefined when it threw: reading a caller's value runs the caller's code (a getter, a proxy),
 * and its throw must not leave a call that answers with an error (M11-R84).
 */
export function tryRead<T>(read: () => T): T | undefined {
  try {
    return read();
  } catch {
    return undefined;
  }
}

/** A list of files as a caller passes it: an array, `input.files`, or any other object with a numeric `length`. */
export const isList = (value: unknown): value is ArrayLike<unknown> =>
  tryRead(
    () => typeof value === "object" && value !== null && "length" in value && typeof value.length === "number",
  ) === true;

const refuse = (message: string) => fail(invalidInput(message));

export function encodesAsJson(value: unknown): boolean {
  try {
    JSON.stringify(value);
    return true;
  } catch {
    return false;
  }
}

function readFiles(files: unknown): Result<FileInput[]> {
  if (files instanceof File) return ok([{ file: files }]);
  if (!isList(files)) return refuse('Pass the file as a File, such as one from <input type="file">.');
  // Read one by one and refused at the first that is no File, never copied first: Array.from throws for a length of
  // Infinity or 2 ** 32 and runs out of memory just below it (M11-R84).
  const list: FileInput[] = [];
  const { length } = files;
  for (let index = 0; index < length; index++) {
    const given = files[index];
    // A file with its own metadata, { file, metadata } (M14-C3): only in a list, as the types say.
    const input: Record<string, unknown> = isPlainObject(given) ? given : { file: given };
    const { file, metadata } = input;
    if (!(file instanceof File)) {
      return refuse(
        'Pass the files as File objects, such as input.files from <input type="file" multiple>, or as { file, metadata } objects.',
      );
    }
    list.push({ file, metadata });
  }
  return list.length === 0 ? refuse("Pass at least one file to upload.") : ok(list);
}

const isFunction = (value: unknown) => value === undefined || typeof value === "function";

/** A whole number from 1 to `most`, which without one is the largest a number holds exactly. */
export const isCount = (value: unknown, most: number = Number.MAX_SAFE_INTEGER): value is number =>
  Number.isInteger(value) && (value as number) >= 1 && (value as number) <= most;

/** The steps before /upload, or null when the call asked for none; undefined when one of their options is wrong. */
function readPipeline(options: Record<string, unknown>): Pipeline | null | undefined {
  const { prepareFile, beforeStart, chunkSize, prepareConcurrency = 4, chunkConcurrency = 2 } = options;
  if (
    !isFunction(prepareFile) ||
    !isFunction(beforeStart) ||
    !(chunkSize === undefined || isCount(chunkSize, Infinity)) ||
    !isCount(prepareConcurrency, 32) ||
    !isCount(chunkConcurrency, 6)
  ) {
    return undefined;
  }
  if (!prepareFile && !beforeStart && !chunkSize) return null;
  return {
    prepareFile,
    beforeStart,
    chunkSize,
    prepareGate: createGate(prepareConcurrency as number),
    chunkGate: createGate(chunkConcurrency as number),
  } as Pipeline;
}

function read(route: unknown, files: unknown, options: unknown): Result<Arguments> {
  if (typeof route !== "string" || route === "") {
    return refuse('Name the upload route as text, such as upload("avatar", file).');
  }
  const listed = readFiles(files);
  if (listed.error) return listed;
  if (options !== undefined && !isPlainObject(options)) {
    return refuse("Pass the upload options as an object, such as { metadata, signal }.");
  }
  // A signal per call, not one module-level object: the package declares sideEffects: false.
  const { metadata, signal = new AbortController().signal } = options ?? {};
  if (!(signal instanceof AbortSignal)) {
    return refuse("options.signal must be an AbortSignal, such as new AbortController().signal.");
  }
  // Retrying cannot fix a BigInt or a cycle, so it is the caller's mistake, not a network failure.
  if (!encodesAsJson(metadata)) {
    return refuse(
      "options.metadata must be JSON data, such as objects, strings and numbers: it holds a value JSON cannot encode, such as a BigInt or a circular reference.",
    );
  }
  if (!encodesAsJson(listed.data.map((file) => file.metadata))) {
    return refuse(
      "Each file's metadata must be JSON data, such as objects, strings and numbers: one holds a value JSON cannot encode, such as a BigInt or a circular reference.",
    );
  }
  const pipeline = readPipeline(options ?? {});
  if (pipeline === undefined) {
    return refuse(
      "options.prepareFile and options.beforeStart must be functions, chunkSize a whole number of 1 or more, prepareConcurrency a whole number from 1 to 32 and chunkConcurrency one from 1 to 6.",
    );
  }
  return ok({ route, files: listed.data, metadata, signal, pipeline });
}

export function readArguments(route: unknown, files: unknown, options: unknown): Result<Arguments> {
  return (
    tryRead(() => read(route, files, options)) ??
    refuse("An argument threw an error while it was read. Pass plain values: a route name, File objects and options.")
  );
}
