// The lab's store of files kept for a resume: the files of unfinished uploads in this browser's IndexedDB, through
// indexedDbBlobStore() of cloudrop/persistence. As a client's `persist.sources` it lets client.resume(upload) go on
// after a reload without the file being picked again.
import { type FileSourceStore, indexedDbBlobStore } from "cloudrop/persistence";

/**
 * The namespace of every client of the lab, which a client with a source store must name: whose uploads and kept files
 * these are. The demo has one user, "demo" (app/api/demo-sign-in/route.ts), and its cookie is HttpOnly, so the page
 * cannot read it; a real app passes the signed-in user's id, and each user's files stay apart on a shared browser.
 */
export const LAB_NAMESPACE = "demo";

// Made with the module, on the server too: the store reaches for IndexedDB only when one of its methods is called.
const store = indexedDbBlobStore();

/**
 * The store for a client of the lab. Every client finds the files kept earlier, and drops one when its upload ends;
 * only a client made with `keep` writes new ones. `onPut` is called each time a file was written, with null, or was
 * refused, with the browser's error: the client drops a failed write without a word, since an upload must not fail for
 * it, and the page shows both, since a reload finds only the files that were written.
 */
export function keptFiles(keep: boolean, onPut?: (refused: unknown) => void): FileSourceStore {
  return {
    ...store,
    async put(...args) {
      if (!keep) return;
      try {
        await store.put(...args);
      } catch (error) {
        onPut?.(error ?? new Error("The browser gave no reason."));
        throw error;
      }
      onPut?.(null);
    },
  };
}

/** `prepareFile` for the lab: the file's SHA-256 as the file's own metadata, which the route's schema validates. */
export async function withSha256(file: File): Promise<{ metadata: { sha256: string } }> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", await file.arrayBuffer()));
  return { metadata: { sha256: Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("") } };
}
