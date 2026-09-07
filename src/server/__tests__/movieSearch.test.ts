import { describe, expect, it } from "vitest";
import { searchMovies, setArtStatus } from "../db/movies.js";
import { createTestDb, seedMovie } from "./testDb.js";

describe("searchMovies", () => {
  it("matches case-insensitively as a substring", () => {
    const db = createTestDb();
    const matrix = seedMovie(db, { title: "The Matrix" });
    seedMovie(db, { title: "Unrelated Title" });

    const results = searchMovies(db, "mAt", 20);

    expect(results.map((r) => r.id)).toEqual([matrix]);
  });

  it("ranks prefix matches ahead of mid-title substring matches", () => {
    const db = createTestDb();
    const prefixed = seedMovie(db, { title: "Matrix Reloaded" });
    const substring = seedMovie(db, { title: "The Matrix" });

    const results = searchMovies(db, "matrix", 20);

    expect(results[0]?.id).toBe(prefixed);
    expect(results.map((r) => r.id)).toContain(substring);
  });

  it("returns nothing for a query under 2 characters", () => {
    const db = createTestDb();
    seedMovie(db, { title: "Matrix" });

    expect(searchMovies(db, "m", 20)).toEqual([]);
    expect(searchMovies(db, "", 20)).toEqual([]);
  });

  it("excludes rows without cached art", () => {
    const db = createTestDb();
    const withPoster = seedMovie(db, { title: "Matrix One" });
    const withoutPoster = seedMovie(db, { title: "Matrix Two" });
    setArtStatus(db, withoutPoster, false, false);

    const results = searchMovies(db, "matrix", 20);

    expect(results.map((r) => r.id)).toEqual([withPoster]);
  });

  it("treats a literal % or _ in the query as a literal character, not a LIKE wildcard", () => {
    const db = createTestDb();
    const percent = seedMovie(db, { title: "50% Off" });
    seedMovie(db, { title: "Completely Unrelated" });

    const results = searchMovies(db, "50%", 20);

    expect(results.map((r) => r.id)).toEqual([percent]);
  });

  it("respects the limit", () => {
    const db = createTestDb();
    for (let i = 0; i < 5; i++) seedMovie(db, { title: `Matrix ${i}` });

    expect(searchMovies(db, "matrix", 3)).toHaveLength(3);
  });
});
