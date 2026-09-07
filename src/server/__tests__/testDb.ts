import Database from "better-sqlite3";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { setArtStatus, upsertMovie, type UpsertMovieInput } from "../db/movies.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_DIR = join(__dirname, "../db/migrations");

export function createTestDb(): Database.Database {
  const db = new Database(":memory:");
  db.pragma("foreign_keys = ON");
  const files = readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith(".sql"))
    .sort();
  for (const file of files) {
    db.exec(readFileSync(join(MIGRATIONS_DIR, file), "utf8"));
  }
  return db;
}

let seq = 0;

export function seedMovie(db: Database.Database, overrides: Partial<UpsertMovieInput> = {}) {
  seq += 1;
  const input: UpsertMovieInput = {
    id: `movie-${seq}`,
    title: `Test Movie ${seq}`,
    year: 2020,
    runtime: 100,
    genres: ["Comedy"],
    categories: ["COMEDY"],
    contentRating: "PG-13",
    tagline: null,
    summary: "A test movie.",
    audienceRating: 7.5,
    criticRating: 7,
    viewCount: 0,
    plexThumbPath: `/library/metadata/${seq}/thumb/1`,
    plexArtPath: `/library/metadata/${seq}/art/1`,
    plexUpdatedAt: Date.now(),
    ...overrides,
  };
  upsertMovie(db, input);
  setArtStatus(db, input.id, true, true); // pretend art is already cached, no filesystem/network needed
  return input.id;
}
