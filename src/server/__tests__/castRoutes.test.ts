import type Database from "better-sqlite3";
import Fastify from "fastify";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CastStatus } from "../plex/playback.js";
import { registerCastRoutes } from "../routes/cast.js";
import { createTestDb, seedMovie } from "./testDb.js";

const mockCandidates = vi.fn();
const mockCastToCandidate = vi.fn();

vi.mock("../plex/castTarget.js", () => ({
  listCastCandidates: (...args: unknown[]) => mockCandidates(...args),
  castToCandidate: (...args: unknown[]) => mockCastToCandidate(...args),
}));

function buildApp(db: Database.Database) {
  const app = Fastify();
  registerCastRoutes(app, db);
  return app;
}

// Devices with no ipAddress: "active" candidates never need one, and this
// avoids castJobs.ts's real armSleepTimer() (which would otherwise leave a
// live interval/timeout running past the test).
function device(id: string, overrides: Partial<Record<string, unknown>> = {}) {
  return { id, name: `TV ${id}`, plexMachineIdentifier: `m-${id}`, plexProduct: null, ipAddress: null, active: true, ...overrides };
}

describe("cast routes", () => {
  beforeEach(() => {
    mockCandidates.mockReset();
    mockCastToCandidate.mockReset();
  });

  it("404s on an unknown movieId and never resolves candidates", async () => {
    const db = createTestDb();
    const app = buildApp(db);

    const res = await app.inject({ method: "POST", url: "/api/cast", payload: { movieId: "nope" } });

    expect(res.statusCode).toBe(404);
    expect(mockCandidates).not.toHaveBeenCalled();
  });

  it("409s when there are no cast candidates", async () => {
    const db = createTestDb();
    const movieId = seedMovie(db);
    mockCandidates.mockResolvedValue([]);
    const app = buildApp(db);

    const res = await app.inject({ method: "POST", url: "/api/cast", payload: { movieId } });

    expect(res.statusCode).toBe(409);
    expect(mockCastToCandidate).not.toHaveBeenCalled();
  });

  it("returns needsDevice when more than one candidate and no deviceId is given", async () => {
    const db = createTestDb();
    const movieId = seedMovie(db);
    const devices = [device("d1"), device("d2")];
    mockCandidates.mockResolvedValue(devices);
    const app = buildApp(db);

    const res = await app.inject({ method: "POST", url: "/api/cast", payload: { movieId } });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ needsDevice: true, devices });
  });

  it("409s when a supplied deviceId is no longer a candidate", async () => {
    const db = createTestDb();
    const movieId = seedMovie(db);
    mockCandidates.mockResolvedValue([device("d1")]);
    const app = buildApp(db);

    const res = await app.inject({ method: "POST", url: "/api/cast", payload: { movieId, deviceId: "gone" } });

    expect(res.statusCode).toBe(409);
    expect(mockCastToCandidate).not.toHaveBeenCalled();
  });

  it("starts a cast with a single candidate and GET reflects statuses pushed through onStatus", async () => {
    const db = createTestDb();
    const movieId = seedMovie(db);
    mockCandidates.mockResolvedValue([device("d1")]);
    let onStatus: ((s: CastStatus) => void) | undefined;
    mockCastToCandidate.mockImplementation((_device, _ratingKey, cb) => {
      onStatus = cb;
      return Promise.resolve();
    });
    const app = buildApp(db);

    const startRes = await app.inject({ method: "POST", url: "/api/cast", payload: { movieId } });
    expect(startRes.statusCode).toBe(202);
    const started = startRes.json();
    expect(started.castId).toBeTruthy();
    expect(started.state).toBe("LAUNCHING");

    onStatus?.({ state: "PLAYING" });

    const getRes = await app.inject({ method: "GET", url: `/api/cast/${started.castId}` });
    expect(getRes.statusCode).toBe(200);
    expect(getRes.json().state).toBe("PLAYING");
  });

  it("starts a cast when a deviceId is supplied and still a candidate", async () => {
    const db = createTestDb();
    const movieId = seedMovie(db);
    mockCandidates.mockResolvedValue([device("d1"), device("d2")]);
    mockCastToCandidate.mockResolvedValue(undefined);
    const app = buildApp(db);

    const res = await app.inject({ method: "POST", url: "/api/cast", payload: { movieId, deviceId: "d2" } });

    expect(res.statusCode).toBe(202);
    expect(mockCastToCandidate).toHaveBeenCalledWith(expect.objectContaining({ id: "d2" }), [movieId], expect.any(Function));
  });

  it("404s GET for an unknown cast id", async () => {
    const db = createTestDb();
    const app = buildApp(db);

    const res = await app.inject({ method: "GET", url: "/api/cast/unknown" });

    expect(res.statusCode).toBe(404);
  });
});
