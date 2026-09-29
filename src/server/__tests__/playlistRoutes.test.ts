import type Database from "better-sqlite3";
import Fastify from "fastify";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { DECK_LIMIT_MAX, PLAYLIST_PLAY_ALL_MAX } from "../../shared/types.js";
import { setPlaylistItems } from "../db/playlists.js";
import type { CastStatus } from "../plex/playback.js";
import { registerPlaylistRoutes } from "../routes/playlists.js";
import { createTestDb, seedMovie } from "./testDb.js";

const mockCandidates = vi.fn();
const mockCastToCandidate = vi.fn();

vi.mock("../plex/castTarget.js", () => ({
  listCastCandidates: (...args: unknown[]) => mockCandidates(...args),
  castToCandidate: (...args: unknown[]) => mockCastToCandidate(...args),
}));

function buildApp(db: Database.Database) {
  const app = Fastify();
  registerPlaylistRoutes(app, db);
  return app;
}

// No ipAddress, same reasoning as castRoutes.test.ts: avoids castJobs.ts's
// real armSleepTimer() leaving a live interval/timeout past the test.
function device(id: string, overrides: Partial<Record<string, unknown>> = {}) {
  return { id, name: `TV ${id}`, plexMachineIdentifier: `m-${id}`, plexProduct: null, ipAddress: null, active: true, ...overrides };
}

async function createViaRoute(app: ReturnType<typeof buildApp>, name: string) {
  const res = await app.inject({ method: "POST", url: "/api/playlists", payload: { name } });
  return res.json() as { id: string; name: string; itemCount: number; updatedAt: number };
}

describe("playlist routes", () => {
  beforeEach(() => {
    mockCandidates.mockReset();
    mockCastToCandidate.mockReset();
  });

  it("creates, lists, and fetches a playlist with movies in stored order", async () => {
    const db = createTestDb();
    const a = seedMovie(db);
    const b = seedMovie(db);
    const app = buildApp(db);

    const created = await createViaRoute(app, "Movie Night");
    expect(created.name).toBe("Movie Night");
    expect(created.itemCount).toBe(0);

    setPlaylistItems(db, created.id, [b, a]);

    const listRes = await app.inject({ method: "GET", url: "/api/playlists" });
    expect(listRes.json()).toEqual([expect.objectContaining({ id: created.id, itemCount: 2 })]);

    const getRes = await app.inject({ method: "GET", url: `/api/playlists/${created.id}` });
    expect(getRes.json().movies.map((m: { id: string }) => m.id)).toEqual([b, a]);
  });

  it("404s GET and PATCH for an unknown playlist", async () => {
    const db = createTestDb();
    const app = buildApp(db);

    expect((await app.inject({ method: "GET", url: "/api/playlists/nope" })).statusCode).toBe(404);
    expect((await app.inject({ method: "PATCH", url: "/api/playlists/nope", payload: { name: "x" } })).statusCode).toBe(404);
  });

  it("PATCH renames and replaces items, rejecting a body with neither field", async () => {
    const db = createTestDb();
    const movieId = seedMovie(db);
    const app = buildApp(db);
    const created = await createViaRoute(app, "Original");

    const badRes = await app.inject({ method: "PATCH", url: `/api/playlists/${created.id}`, payload: {} });
    expect(badRes.statusCode).toBe(400);

    const patchRes = await app.inject({
      method: "PATCH",
      url: `/api/playlists/${created.id}`,
      payload: { name: "Renamed", movieIds: [movieId] },
    });
    expect(patchRes.statusCode).toBe(200);
    expect(patchRes.json()).toEqual(expect.objectContaining({ name: "Renamed", itemCount: 1 }));
  });

  it("DELETE removes the playlist", async () => {
    const db = createTestDb();
    const app = buildApp(db);
    const created = await createViaRoute(app, "Gone Soon");

    expect((await app.inject({ method: "DELETE", url: `/api/playlists/${created.id}` })).statusCode).toBe(204);
    expect((await app.inject({ method: "GET", url: `/api/playlists/${created.id}` })).statusCode).toBe(404);
  });

  it("cast: 404s an unknown playlist without resolving candidates", async () => {
    const db = createTestDb();
    const app = buildApp(db);

    const res = await app.inject({ method: "POST", url: "/api/playlists/nope/cast", payload: {} });

    expect(res.statusCode).toBe(404);
    expect(mockCandidates).not.toHaveBeenCalled();
  });

  it("cast: 400s an empty playlist without resolving candidates", async () => {
    const db = createTestDb();
    const app = buildApp(db);
    const created = await createViaRoute(app, "Empty");

    const res = await app.inject({ method: "POST", url: `/api/playlists/${created.id}/cast`, payload: {} });

    expect(res.statusCode).toBe(400);
    expect(mockCandidates).not.toHaveBeenCalled();
  });

  it("cast: 409s when there are no candidates", async () => {
    const db = createTestDb();
    const movieId = seedMovie(db);
    const app = buildApp(db);
    const created = await createViaRoute(app, "Solo");
    setPlaylistItems(db, created.id, [movieId]);
    mockCandidates.mockResolvedValue([]);

    const res = await app.inject({ method: "POST", url: `/api/playlists/${created.id}/cast`, payload: {} });

    expect(res.statusCode).toBe(409);
  });

  it("cast: needsDevice when multiple candidates and no deviceId is given", async () => {
    const db = createTestDb();
    const movieId = seedMovie(db);
    const app = buildApp(db);
    const created = await createViaRoute(app, "Pick One");
    setPlaylistItems(db, created.id, [movieId]);
    const devices = [device("d1"), device("d2")];
    mockCandidates.mockResolvedValue(devices);

    const res = await app.inject({ method: "POST", url: `/api/playlists/${created.id}/cast`, payload: {} });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ needsDevice: true, devices });
  });

  it("cast: starts a job with the playlist's full ordered ratingKeys when a single candidate exists", async () => {
    const db = createTestDb();
    const a = seedMovie(db);
    const b = seedMovie(db);
    const c = seedMovie(db);
    const app = buildApp(db);
    const created = await createViaRoute(app, "Triple Feature");
    setPlaylistItems(db, created.id, [c, a, b]);
    mockCandidates.mockResolvedValue([device("d1")]);
    let onStatus: ((s: CastStatus) => void) | undefined;
    mockCastToCandidate.mockImplementation((_device, _ratingKeys, cb) => {
      onStatus = cb;
      return Promise.resolve();
    });

    const res = await app.inject({ method: "POST", url: `/api/playlists/${created.id}/cast`, payload: {} });

    expect(res.statusCode).toBe(202);
    expect(res.json().state).toBe("LAUNCHING");
    expect(mockCastToCandidate).toHaveBeenCalledWith(expect.objectContaining({ id: "d1" }), [c, a, b], expect.any(Function));
    onStatus?.({ state: "PLAYING" });
  });

  it("PATCH accepts up to DECK_LIMIT_MAX titles (playlists double as deck sources) and rejects more", async () => {
    const db = createTestDb();
    const movieIds = Array.from({ length: DECK_LIMIT_MAX + 1 }, () => seedMovie(db));
    const app = buildApp(db);
    const created = await createViaRoute(app, "Big List");

    const tooMany = await app.inject({ method: "PATCH", url: `/api/playlists/${created.id}`, payload: { movieIds } });
    expect(tooMany.statusCode).toBe(400);

    const atCap = await app.inject({
      method: "PATCH",
      url: `/api/playlists/${created.id}`,
      payload: { movieIds: movieIds.slice(0, DECK_LIMIT_MAX) },
    });
    expect(atCap.statusCode).toBe(200);
    expect(atCap.json().itemCount).toBe(DECK_LIMIT_MAX);
  });

  it("cast: Play all queues only the first PLAYLIST_PLAY_ALL_MAX titles, in order", async () => {
    const db = createTestDb();
    const movieIds = Array.from({ length: PLAYLIST_PLAY_ALL_MAX + 10 }, () => seedMovie(db));
    const app = buildApp(db);
    const created = await createViaRoute(app, "Marathon");
    setPlaylistItems(db, created.id, movieIds);
    mockCandidates.mockResolvedValue([device("d1")]);
    let onStatus: ((s: CastStatus) => void) | undefined;
    mockCastToCandidate.mockImplementation((_device, _ratingKeys, cb) => {
      onStatus = cb;
      return Promise.resolve();
    });

    const res = await app.inject({ method: "POST", url: `/api/playlists/${created.id}/cast`, payload: {} });

    expect(res.statusCode).toBe(202);
    expect(mockCastToCandidate).toHaveBeenCalledWith(
      expect.objectContaining({ id: "d1" }),
      movieIds.slice(0, PLAYLIST_PLAY_ALL_MAX),
      expect.any(Function),
    );
    onStatus?.({ state: "PLAYING" });
  });
});
