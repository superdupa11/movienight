import type Database from "better-sqlite3";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AppServer } from "../rooms/ioTypes.js";
import { Room } from "../rooms/Room.js";
import { addDevice, updateDevice } from "../db/devices.js";
import { createTestDb, seedMovie } from "./testDb.js";

// Same reasoning as room.test.ts: keep prewarm real-but-network-free.
vi.mock("../deck/prewarm.js", async () => {
  const filters = await import("../deck/filters.js");
  const dbIndex = await import("../db/index.js");
  const deckHashMod = await import("../deck/deckHash.js");
  return {
    prewarmDeck: async (
      db: Database.Database,
      f: import("../../shared/types.js").DeckFilters,
      categoryGroups: import("../../shared/types.js").CategoryId[][],
    ) => {
      const qualifyingCount = filters.countQualifying(db, f, categoryGroups);
      return {
        deckHash: deckHashMod.computeDeckHash(f, categoryGroups, dbIndex.getLibraryVersion(db)),
        qualifyingCount,
        deckSize: qualifyingCount,
        categories: filters.getCategoryOptions(db, f),
      };
    },
  };
});

// The whole point of this file: simulate the Plex/TV layer throwing, and
// prove Room never leaves a cast unresolved (no unhandled rejection, and a
// terminal plex:castStatus ERROR always reaches the room).
vi.mock("../plex/playback.js", () => ({
  listActiveDevices: async () => [],
  castToTv: async () => {
    throw new Error("boom");
  },
  castToActiveDevice: async () => {
    throw new Error("boom");
  },
}));

type EmittedEvent = { target: string; event: string; payload: unknown };

function fakeIo() {
  const emitted: EmittedEvent[] = [];
  const io = {
    to: (target: string) => ({
      emit: (event: string, payload: unknown) => emitted.push({ target, event, payload }),
    }),
  };
  return { io: io as unknown as AppServer, emitted };
}

function joinPlayer(room: Room, userId: string) {
  const result = room.join(userId, false);
  room.setSocketId(userId, `socket-${userId}`);
  return result;
}

function deckHashFor(emitted: EmittedEvent[], userId: string): string {
  const last = emitted.filter((e) => e.target === `socket-${userId}` && e.event === "deck:manifest").at(-1);
  return (last?.payload as { deckHash: string } | undefined)?.deckHash ?? "";
}

async function buildAndDeal(room: Room, playerIds: string[], emitted: EmittedEvent[]) {
  await vi.advanceTimersByTimeAsync(500);
  const start = await room.startSession(playerIds[0] as string);
  expect(start.ok).toBe(true);
  for (const id of playerIds) room.clientReady(id, deckHashFor(emitted, id));
  expect(room.phase).toBe("VOTING");
}

async function resolvedRoom(): Promise<{ room: Room; emitted: EmittedEvent[]; db: Database.Database }> {
  vi.useFakeTimers();
  const db = createTestDb();
  const ids = Array.from({ length: 10 }, () => seedMovie(db));
  const { io, emitted } = fakeIo();
  const room = new Room("ABCD", "host", io, db);
  joinPlayer(room, "host");
  joinPlayer(room, "p2");
  await buildAndDeal(room, ["host", "p2"], emitted);

  const target = ids[0] as string;
  room.castVote("host", target, true);
  room.castVote("p2", target, true);
  expect(room.phase).toBe("RESOLVED");
  return { room, emitted, db };
}

describe("Room casting never strands the room on a rejected cast", () => {
  beforeEach(() => {
    vi.useRealTimers();
  });

  it("openOnTv on a RESOLVED room with a saved IP device emits a terminal ERROR even when playback.js throws", async () => {
    const { room, emitted, db } = await resolvedRoom();
    vi.useRealTimers(); // done driving the room clock — flush the cast's microtasks for real below
    const device = addDevice(db, "Living Room TV", "tv-machine-id", "Plex for Samsung");
    updateDevice(db, device.id, { ipAddress: "10.0.0.50" });

    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    try {
      const result = room.openOnTv("host");
      expect(result.ok).toBe(true);

      // Flush the microtask chain (castCandidates -> castToCandidate ->
      // castToTv -> the .catch() Room attaches) without relying on fake timers.
      await new Promise((resolve) => setTimeout(resolve, 0));
    } finally {
      process.off("unhandledRejection", unhandled);
    }

    expect(unhandled).not.toHaveBeenCalled();
    const terminal = emitted.filter((e) => e.event === "plex:castStatus").at(-1);
    expect(terminal?.payload).toEqual(expect.objectContaining({ state: "ERROR" }));
  });
});
