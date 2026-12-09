import type { ClientOptions } from "cloudrop/client";
import styles from "./lab.module.css";

/** The lab offers "auto" and fixed numbers; the option also takes `{ start, max }`, which the lab has no control for. */
type Concurrency = Extract<NonNullable<ClientOptions["concurrency"]>, string | number>;
type Order = NonNullable<ClientOptions["order"]>;

/**
 * How each run sends: through the lab's fetch or XMLHttpRequest, the client's concurrency and order, and the options
 * cloudrop 1.1 added, each off unless ticked.
 */
export interface Settings {
  putsWithFetch: boolean;
  concurrency: Concurrency;
  order: Order;
  /** The run's metadata, `{ album }`; "" sends none. The unfinished uploads are listed by it. */
  album: string;
  /** `prepareFile` hashes each file before /upload and sends the SHA-256 as the file's own metadata. */
  hashFiles: boolean;
  /** The client's `batchComplete`: one /complete-batch for the files that finish together. */
  batchComplete: boolean;
  /** The client's `persist: { includeSingle, sources }`: single PUTs are kept too, each with its file. */
  keepFiles: boolean;
}

export const DEFAULT_SETTINGS: Settings = {
  putsWithFetch: false,
  concurrency: "auto",
  order: "added",
  album: "",
  hashFiles: false,
  batchComplete: false,
  keepFiles: false,
};

/** What the lab's route takes as an album's name (lib/cloudrop.ts). */
const ALBUM = /[^a-z0-9-]/g;

const SWITCHES: { setting: "hashFiles" | "batchComplete" | "keepFiles"; label: string; effect: string }[] = [
  {
    setting: "hashFiles",
    label: "Hash each file before /upload (prepareFile)",
    effect:
      "The run passes prepareFile, which computes each file's SHA-256 while the file is `preparing` and sends it as that file's own metadata. The route's fileMetadata schema validates it, the upload token carries it, and onComplete answers it back in the file's result.",
  },
  {
    setting: "batchComplete",
    label: "Confirm files in batches (batchComplete)",
    effect:
      "The client confirms the files that finish around the same time through one /complete-batch instead of one /complete each; the server answers each file as /complete would.",
  },
  {
    setting: "keepFiles",
    label: "Keep the files for a resume (persist.includeSingle and persist.sources)",
    effect:
      "The client also records uploads sent in one PUT, and keeps each recorded upload's file in IndexedDB through indexedDbBlobStore() of cloudrop/persistence. After a reload such an upload resumes from the kept file, with nothing picked again.",
  },
];

/** The choices for the client's concurrency: how many bucket PUTs it sends at once, across all its files. */
const CONCURRENCY_CHOICES: readonly Concurrency[] = ["auto", 1, 2, 4, 8, 16];
const ORDER_CHOICES: readonly Order[] = ["added", "smallest-first"];

// Every control here and in fault-panel.tsx has autoComplete="off": Firefox otherwise restores a control's value and
// tick after a reload, into inputs whose state the page has reset, and a box would show ticked while its setting is off.
interface Props {
  settings: Settings;
  disabled: boolean;
  onChange(settings: Settings): void;
}

export function RunSettings({ settings, disabled, onChange }: Props) {
  return (
    <>
      <p>
        <label>
          <input
            autoComplete="off"
            type="checkbox"
            checked={settings.putsWithFetch}
            disabled={disabled}
            onChange={(event) => onChange({ ...settings, putsWithFetch: event.target.checked })}
          />{" "}
          Send PUTs with fetch (no progress while sending)
        </label>
      </p>
      <p className={styles.muted}>
        Off, the client sends bucket PUTs with XMLHttpRequest, whose upload events move the bars while bytes leave. On,
        the lab passes its fetch to createCloudropClient, the client sends everything through it, and a PUT&apos;s bytes
        count only once the bucket answers, so a bar moves a part at a time.
      </p>
      <div className={styles.row}>
        <label htmlFor="connections">Connections</label>
        <select
          autoComplete="off"
          id="connections"
          value={settings.concurrency}
          disabled={disabled}
          onChange={(event) => {
            const { value } = event.target;
            onChange({ ...settings, concurrency: value === "auto" ? "auto" : Number(value) });
          }}
        >
          {CONCURRENCY_CHOICES.map((choice) => (
            <option key={choice}>{choice}</option>
          ))}
        </select>
        <label htmlFor="order">Order</label>
        <select
          autoComplete="off"
          id="order"
          value={settings.order}
          disabled={disabled}
          onChange={(event) =>
            onChange({ ...settings, order: event.target.value === "added" ? "added" : "smallest-first" })
          }
        >
          {ORDER_CHOICES.map((choice) => (
            <option key={choice}>{choice}</option>
          ))}
        </select>
      </div>
      <div className={styles.row}>
        <label htmlFor="album">Album</label>
        <input
          autoComplete="off"
          id="album"
          value={settings.album}
          maxLength={32}
          disabled={disabled}
          onChange={(event) => onChange({ ...settings, album: event.target.value.toLowerCase().replace(ALBUM, "") })}
        />
      </div>
      <p className={styles.muted}>
        Sent as the run&apos;s metadata, {"{ album }"}, when not empty. The record of an unfinished upload keeps it, and
        the list above shows only the uploads of the album named here, through client.resumable(&quot;files&quot;,{" "}
        {"{ where }"}); empty, it lists them all.
      </p>
      {SWITCHES.map(({ setting, label, effect }) => (
        <div key={setting} className={styles.fault}>
          <label>
            <input
              autoComplete="off"
              type="checkbox"
              checked={settings[setting]}
              disabled={disabled}
              onChange={(event) => onChange({ ...settings, [setting]: event.target.checked })}
            />{" "}
            {label}
          </label>
          <p className={styles.muted}>{effect}</p>
        </div>
      ))}
      <p className={styles.muted}>
        Connections is the most bucket PUTs the client sends at once across its files, never more than 4 parts of one
        file. Auto, the default, starts at 4, adds one every 2 s while the bytes sent per second rise by 10 % or more
        and PUTs wait, up to 12 (past 8 only on a fast link), and halves after a network error, a stalled PUT or a busy
        bucket. Order chooses which waiting PUT goes next: the files in the order they were added, or the smallest file
        first.
      </p>
    </>
  );
}
