import { createHash } from "node:crypto";
import type { DeckFilters, PickId } from "../../shared/types.js";
import { canonicalizeFilters } from "./filters.js";

/**
 * sha1(canonicalize(filters+categoryGroups) + libraryVersion + playlistStamp) —
 * a nightly ingest bump invalidates every cached deck for free, and
 * `playlistStamp` (a membership fingerprint, see db/playlists.ts
 * getPlaylistStamp) does the same for a playlist edit, which libraryVersion
 * never sees.
 */
export function computeDeckHash(
  filters: DeckFilters,
  categoryGroups: PickId[][],
  libraryVersion: number,
  playlistStamp = "",
): string {
  return createHash("sha1")
    .update(`${canonicalizeFilters(filters, categoryGroups)}:${libraryVersion}:${playlistStamp}`)
    .digest("hex");
}
