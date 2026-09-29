import type Database from "better-sqlite3";
import {
  CATEGORY_IDS,
  CATEGORY_LABELS,
  DECK_LIMIT_MAX,
  isPlaylistPick,
  playlistIdOf,
  playlistPickId,
  type CategoryOption,
  type DeckFilters,
  type PickId,
  type PlaylistOption,
} from "../../shared/types.js";
import { listPlaylists } from "../db/playlists.js";

type WhereClause = { sql: string; params: (string | number)[] };

/**
 * Builds the shared WHERE clause. `categoryGroups` is one array of picks per
 * player: OR-combined *within* a group (one person's own multi-select), AND
 * across groups (SHARED mode's cross-player overlap) — a movie must satisfy
 * every non-empty group. Empty groups impose no constraint (a player who
 * hasn't picked yet doesn't shrink the intersection); an empty group list
 * matches any genre, same as before. A group can mix genres and playlists
 * (§3 "Playlists as picks") — both halves are OR'd together within it.
 */
function buildWhereClause(filters: DeckFilters, categoryGroups: PickId[][]): WhereClause {
  const clauses: string[] = [];
  const params: (string | number)[] = [];

  for (const group of categoryGroups) {
    if (group.length === 0) continue;
    const categoryIds = group.filter((p) => !isPlaylistPick(p));
    const playlistIds = group.filter(isPlaylistPick).map(playlistIdOf);
    const alternatives: string[] = [];
    if (categoryIds.length > 0) {
      alternatives.push(
        `EXISTS (SELECT 1 FROM movie_category mc WHERE mc.movie_id = movies.id AND mc.category_id IN (${categoryIds.map(() => "?").join(",")}))`,
      );
      params.push(...categoryIds);
    }
    if (playlistIds.length > 0) {
      alternatives.push(
        `EXISTS (SELECT 1 FROM playlist_item pi WHERE pi.movie_id = movies.id AND pi.playlist_id IN (${playlistIds.map(() => "?").join(",")}))`,
      );
      params.push(...playlistIds);
    }
    clauses.push(`(${alternatives.join(" OR ")})`);
  }

  if (filters.directors && filters.directors.length > 0) {
    const placeholders = filters.directors.map(() => "?").join(",");
    clauses.push(
      `EXISTS (SELECT 1 FROM movie_person mp WHERE mp.movie_id = movies.id AND mp.role = 'DIRECTOR' AND mp.person_id IN (${placeholders}))`,
    );
    params.push(...filters.directors);
  }

  if (filters.cast && filters.cast.length > 0) {
    const placeholders = filters.cast.map(() => "?").join(",");
    clauses.push(
      `EXISTS (SELECT 1 FROM movie_person mp2 WHERE mp2.movie_id = movies.id AND mp2.role = 'ACTOR' AND mp2.person_id IN (${placeholders}))`,
    );
    params.push(...filters.cast);
  }

  if (filters.maxRuntime != null) {
    clauses.push("movies.runtime <= ? AND movies.runtime > 0");
    params.push(filters.maxRuntime);
  }

  if (filters.unwatchedOnly) {
    clauses.push("movies.view_count = 0");
  }

  if (filters.yearMin != null) {
    clauses.push("movies.year >= ?");
    params.push(filters.yearMin);
  }

  if (filters.yearMax != null) {
    clauses.push("movies.year <= ?");
    params.push(filters.yearMax);
  }

  // Broken-art movies never make it into a deck (§3 "the broken-art check").
  clauses.push("movies.has_poster = 1");

  return { sql: clauses.length ? `WHERE ${clauses.join(" AND ")}` : "", params };
}

export function countQualifying(db: Database.Database, filters: DeckFilters, categoryGroups: PickId[][]): number {
  const { sql, params } = buildWhereClause(filters, categoryGroups);
  const row = db.prepare(`SELECT COUNT(*) AS n FROM movies ${sql}`).get(...params) as { n: number };
  return row.n;
}

/**
 * Deterministic, pre-shuffle candidate ids — the *full* matching set (no
 * default-40 trim), capped at DECK_LIMIT_MAX only as a technical safety
 * ceiling against a pathological "every category" selection.
 */
export function getQualifyingMovieIds(db: Database.Database, filters: DeckFilters, categoryGroups: PickId[][]): string[] {
  const { sql, params } = buildWhereClause(filters, categoryGroups);
  const rows = db
    .prepare(`SELECT movies.id AS id FROM movies ${sql} ORDER BY movies.id LIMIT ?`)
    .all(...params, DECK_LIMIT_MAX) as { id: string }[];
  return rows.map((r) => r.id);
}

/**
 * Live per-category counts against the host-controlled filters only
 * (runtime/unwatched/people) — multi-select means there's no single "current
 * category" to exclude the way single-select did, so this is now a plain,
 * mode-independent computation reused for every viewer. Unaffected by the
 * cross-player intersection logic: each chip's count is just "how many movies
 * are in this one category," regardless of what anyone has picked.
 */
export function getCategoryOptions(db: Database.Database, filters: DeckFilters): CategoryOption[] {
  return CATEGORY_IDS.map((id) => {
    const count = countQualifying(db, filters, [[id]]);
    return { id, label: CATEGORY_LABELS[id], count };
  });
}

/** Per-playlist counts, same filter-aware semantics as getCategoryOptions. */
export function getPlaylistOptions(db: Database.Database, filters: DeckFilters): PlaylistOption[] {
  return listPlaylists(db).map((p) => {
    const id = playlistPickId(p.id);
    return { id, label: p.name, count: countQualifying(db, filters, [[id]]) };
  });
}

/** Group order doesn't matter (which player contributed which group), so it's normalized away for cache-hash stability. */
export function canonicalizeFilters(filters: DeckFilters, categoryGroups: PickId[][]): string {
  const normalizedGroups = categoryGroups
    .map((g) => [...new Set(g)].sort())
    .filter((g) => g.length > 0)
    .sort((a, b) => {
      const [ja, jb] = [a.join(","), b.join(",")];
      return ja < jb ? -1 : ja > jb ? 1 : 0;
    });
  const normalized = {
    categoryGroups: normalizedGroups,
    directors: [...(filters.directors ?? [])].sort((a, b) => a - b),
    cast: [...(filters.cast ?? [])].sort((a, b) => a - b),
    maxRuntime: filters.maxRuntime ?? null,
    unwatchedOnly: !!filters.unwatchedOnly,
    yearMin: filters.yearMin ?? null,
    yearMax: filters.yearMax ?? null,
  };
  return JSON.stringify(normalized);
}

export const _testables = { buildWhereClause };
