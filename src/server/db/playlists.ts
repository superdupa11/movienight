import { randomUUID } from "node:crypto";
import type Database from "better-sqlite3";

export type PlaylistSummaryRow = { id: string; name: string; itemCount: number; updatedAt: number };
export type PlaylistRow = { id: string; name: string };

const SUMMARY_SELECT = `SELECT p.id AS id, p.name AS name, p.updated_at AS updatedAt, COUNT(pi.movie_id) AS itemCount
   FROM playlist p
   LEFT JOIN playlist_item pi ON pi.playlist_id = p.id`;

export function listPlaylists(db: Database.Database): PlaylistSummaryRow[] {
  return db.prepare(`${SUMMARY_SELECT} GROUP BY p.id ORDER BY p.created_at`).all() as PlaylistSummaryRow[];
}

export function getPlaylistSummary(db: Database.Database, id: string): PlaylistSummaryRow | undefined {
  return db.prepare(`${SUMMARY_SELECT} WHERE p.id = ? GROUP BY p.id`).get(id) as PlaylistSummaryRow | undefined;
}

export function getPlaylist(db: Database.Database, id: string): PlaylistRow | undefined {
  return db.prepare("SELECT id, name FROM playlist WHERE id = ?").get(id) as PlaylistRow | undefined;
}

/** Ordered by `position` — the order a playlist casts and displays in. */
export function getPlaylistMovieIds(db: Database.Database, id: string): string[] {
  const rows = db
    .prepare("SELECT movie_id AS movieId FROM playlist_item WHERE playlist_id = ? ORDER BY position")
    .all(id) as { movieId: string }[];
  return rows.map((r) => r.movieId);
}

export function createPlaylist(db: Database.Database, name: string): PlaylistSummaryRow {
  const id = randomUUID();
  const now = Date.now();
  db.prepare("INSERT INTO playlist (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)").run(id, name, now, now);
  return { id, name, itemCount: 0, updatedAt: now };
}

export function renamePlaylist(db: Database.Database, id: string, name: string): void {
  db.prepare("UPDATE playlist SET name = ?, updated_at = ? WHERE id = ?").run(name, Date.now(), id);
}

export function deletePlaylist(db: Database.Database, id: string): void {
  db.prepare("DELETE FROM playlist WHERE id = ?").run(id);
}

/** Replaces a playlist's items wholesale: dedupes while preserving
 * first-seen order, then re-numbers `position` sequentially from 0. */
export function setPlaylistItems(db: Database.Database, id: string, movieIds: string[]): void {
  const deduped = [...new Set(movieIds)];
  const run = db.transaction(() => {
    db.prepare("DELETE FROM playlist_item WHERE playlist_id = ?").run(id);
    const insert = db.prepare("INSERT INTO playlist_item (playlist_id, movie_id, position) VALUES (?, ?, ?)");
    deduped.forEach((movieId, position) => insert.run(id, movieId, position));
    db.prepare("UPDATE playlist SET updated_at = ? WHERE id = ?").run(Date.now(), id);
  });
  run();
}

/**
 * Membership fingerprint for the given playlists — folded into the deckHash
 * so editing a playlist invalidates any deck cached from it (libraryVersion
 * alone only moves on nightly ingest). Content-based rather than
 * `updated_at`, which can collide for two edits in the same millisecond.
 */
export function getPlaylistStamp(db: Database.Database, ids: string[]): string {
  if (ids.length === 0) return "";
  const placeholders = ids.map(() => "?").join(",");
  const rows = db
    .prepare(
      `SELECT playlist_id AS playlistId, movie_id AS movieId FROM playlist_item
       WHERE playlist_id IN (${placeholders}) ORDER BY playlist_id, movie_id`,
    )
    .all(...ids) as { playlistId: string; movieId: string }[];
  return rows.map((r) => `${r.playlistId}:${r.movieId}`).join(",");
}
