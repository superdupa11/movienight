import { describe, expect, it } from "vitest";
import { createPlaylist, deletePlaylist, getPlaylistMovieIds, getPlaylistSummary, listPlaylists, setPlaylistItems } from "../db/playlists.js";
import { createTestDb, seedMovie } from "./testDb.js";

describe("playlist db layer", () => {
  it("setPlaylistItems dedupes while preserving first-seen order", () => {
    const db = createTestDb();
    const [a, b, c] = [seedMovie(db), seedMovie(db), seedMovie(db)];
    const playlist = createPlaylist(db, "Movie Night");

    setPlaylistItems(db, playlist.id, [a, b, a, c, b]);

    expect(getPlaylistMovieIds(db, playlist.id)).toEqual([a, b, c]);
  });

  it("a later setPlaylistItems call reorders instead of appending", () => {
    const db = createTestDb();
    const [a, b, c] = [seedMovie(db), seedMovie(db), seedMovie(db)];
    const playlist = createPlaylist(db, "Movie Night");
    setPlaylistItems(db, playlist.id, [a, b, c]);

    setPlaylistItems(db, playlist.id, [c, a, b]);

    expect(getPlaylistMovieIds(db, playlist.id)).toEqual([c, a, b]);
  });

  it("setPlaylistItems updates itemCount and updated_at on the summary", () => {
    const db = createTestDb();
    const movieId = seedMovie(db);
    const playlist = createPlaylist(db, "Movie Night");
    expect(getPlaylistSummary(db, playlist.id)).toEqual(expect.objectContaining({ itemCount: 0 }));

    setPlaylistItems(db, playlist.id, [movieId]);

    const summary = getPlaylistSummary(db, playlist.id);
    expect(summary).toEqual(expect.objectContaining({ itemCount: 1 }));
    expect(summary!.updatedAt).toBeGreaterThanOrEqual(playlist.updatedAt);
  });

  it("deleting a playlist cascades to its items", () => {
    const db = createTestDb();
    const movieId = seedMovie(db);
    const playlist = createPlaylist(db, "Movie Night");
    setPlaylistItems(db, playlist.id, [movieId]);

    deletePlaylist(db, playlist.id);

    const orphaned = db.prepare("SELECT COUNT(*) AS n FROM playlist_item WHERE playlist_id = ?").get(playlist.id) as {
      n: number;
    };
    expect(orphaned.n).toBe(0);
    expect(listPlaylists(db)).toEqual([]);
  });
});
