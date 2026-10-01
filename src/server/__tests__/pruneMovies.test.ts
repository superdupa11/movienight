import { describe, expect, it } from "vitest";
import { pruneMissingMovies } from "../db/movies.js";
import { createPlaylist, setPlaylistItems } from "../db/playlists.js";
import { createTestDb, seedMovie } from "./testDb.js";

describe("pruneMissingMovies", () => {
  it("removes rows Plex no longer lists and keeps the rest", () => {
    const db = createTestDb();
    const kept = seedMovie(db, { title: "Frozen" });
    const replaced = seedMovie(db, { title: "Frozen" });

    const pruned = pruneMissingMovies(db, new Set([kept]));

    expect(pruned).toEqual([replaced]);
    const ids = db.prepare("SELECT id FROM movies").pluck().all();
    expect(ids).toEqual([kept]);
  });

  it("cascades categories, people links, and playlist items", () => {
    const db = createTestDb();
    const gone = seedMovie(db);
    const personId = db.prepare("INSERT INTO person (name, plex_tag_id) VALUES ('A', 1)").run().lastInsertRowid;
    db.prepare("INSERT INTO movie_person (movie_id, person_id, role) VALUES (?, ?, 'ACTOR')").run(gone, personId);
    const playlist = createPlaylist(db, "Faves");
    setPlaylistItems(db, playlist.id, [gone]);

    pruneMissingMovies(db, new Set(["something-else"]));

    for (const table of ["movie_category", "movie_person", "playlist_item"]) {
      expect(db.prepare(`SELECT COUNT(*) FROM ${table}`).pluck().get()).toBe(0);
    }
  });

  it("is a no-op when every row was seen", () => {
    const db = createTestDb();
    const a = seedMovie(db);
    const b = seedMovie(db);

    expect(pruneMissingMovies(db, new Set([a, b]))).toEqual([]);
  });
});
