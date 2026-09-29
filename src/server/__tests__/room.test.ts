import type Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DECK_MIN_PLAYLIST_TO_START, DECK_MIN_TO_START, playlistPickId } from "../../shared/types.js";
import { createPlaylist, setPlaylistItems } from "../db/playlists.js";
import type { AppServer } from "../rooms/ioTypes.js";
import { Room } from "../rooms/Room.js";
import { createTestDb, seedMovie } from "./testDb.js";

// Bypass real Plex/filesystem work: reimplement prewarm using the real,
// pure-SQL filter functions so warm state and counts behave for real while
// staying network/disk-free in tests.
vi.mock("../deck/prewarm.js", async () => {
  const filters = await import("../deck/filters.js");
  const dbIndex = await import("../db/index.js");
  const deckHashMod = await import("../deck/deckHash.js");
  return {
    prewarmDeck: async (
      db: Database.Database,
      f: import("../../shared/types.js").DeckFilters,
      categoryGroups: import("../../shared/types.js").PickId[][],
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

function joinPlayer(room: Room, userId: string, viaToken = false) {
  const result = room.join(userId, viaToken);
  room.setSocketId(userId, `socket-${userId}`);
  return result;
}

function emitsFor(emitted: EmittedEvent[], userId: string, event: string) {
  return emitted.filter((e) => e.target === `socket-${userId}` && e.event === event);
}

function deckHashFor(emitted: EmittedEvent[], userId: string): string {
  const last = emitsFor(emitted, userId, "deck:manifest").at(-1);
  return (last?.payload as { deckHash: string } | undefined)?.deckHash ?? "";
}

async function warmUp(room: Room) {
  await vi.advanceTimersByTimeAsync(500);
}

async function buildAndDeal(room: Room, playerIds: string[], emitted: EmittedEvent[]) {
  await warmUp(room);
  const start = await room.startSession(playerIds[0] as string);
  expect(start.ok).toBe(true);
  for (const id of playerIds) room.clientReady(id, deckHashFor(emitted, id));
  expect(room.phase).toBe("VOTING");
}

describe("Room state machine", () => {
  let db: Database.Database;
  let ids: string[];

  beforeEach(() => {
    vi.useFakeTimers();
    db = createTestDb();
    ids = Array.from({ length: 10 }, () => seedMovie(db));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("rejects session:start from a non-host", async () => {
    const { io } = fakeIo();
    const room = new Room("ABCD", "host", io, db);
    joinPlayer(room, "host");
    joinPlayer(room, "p2");
    await warmUp(room);

    const result = await room.startSession("p2");
    expect(result).toEqual({ ok: false, error: "ERR_NOT_HOST", message: undefined });
  });

  it("blocks starting with fewer than 2 players", async () => {
    const { io } = fakeIo();
    const room = new Room("ABCD", "host", io, db);
    joinPlayer(room, "host");
    await warmUp(room);

    const result = await room.startSession("host");
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toBe("ERR_BAD_REQUEST");
  });

  it("solo rooms can start with just the host", async () => {
    const { io } = fakeIo();
    const room = new Room("ABCD", "host", io, db, true);
    joinPlayer(room, "host");
    await warmUp(room);

    const result = await room.startSession("host");
    expect(result.ok).toBe(true);
    expect(room.solo).toBe(true);
  });

  it("blocks starting on a too-small deck with ERR_DECK_TOO_SMALL", async () => {
    const { io } = fakeIo();
    const tinyDb = createTestDb();
    for (let i = 0; i < 3; i++) seedMovie(tinyDb);
    const room = new Room("EFGH", "host", io, tinyDb);
    joinPlayer(room, "host");
    joinPlayer(room, "p2");
    await warmUp(room);

    const result = await room.startSession("host");
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toBe("ERR_DECK_TOO_SMALL");
  });

  it("matches only once every connected player has voted yes (Set.size === connectedPlayerCount)", async () => {
    const { io, emitted } = fakeIo();
    const room = new Room("ABCD", "host", io, db);
    joinPlayer(room, "host");
    joinPlayer(room, "p2");
    await buildAndDeal(room, ["host", "p2"], emitted);

    const target = ids[0] as string;
    let r = room.castVote("host", target, true);
    expect(r.ok).toBe(true);
    expect(room.phase).toBe("VOTING"); // only 1 of 2 quorum

    r = room.castVote("p2", target, true);
    expect(r.ok).toBe(true);
    expect(room.phase).toBe("RESOLVED"); // MATCHED auto-advances immediately
    expect(room.result?.via).toBe("match");
    expect(emitted.some((e) => e.event === "match:found")).toBe(true);
  });

  it("is idempotent: a duplicate vote:cast for the same (userId, movieId) is a no-op", async () => {
    const { io, emitted } = fakeIo();
    const room = new Room("ABCD", "host", io, db);
    joinPlayer(room, "host");
    joinPlayer(room, "p2");
    joinPlayer(room, "p3");
    await buildAndDeal(room, ["host", "p2", "p3"], emitted);

    const target = ids[0] as string;
    room.castVote("host", target, true);
    room.castVote("host", target, true); // duplicate — must not double count
    expect(room.yeses.get(target)?.size).toBe(1);

    room.castVote("p2", target, true);
    expect(room.phase).toBe("VOTING"); // still short of quorum 3

    room.castVote("p3", target, true);
    expect(room.phase).toBe("RESOLVED");
  });

  it("rejects a vote for a movie not in that player's own deck", async () => {
    const { io, emitted } = fakeIo();
    const room = new Room("ABCD", "host", io, db);
    joinPlayer(room, "host");
    joinPlayer(room, "p2");
    await buildAndDeal(room, ["host", "p2"], emitted);

    const result = room.castVote("host", "not-a-real-movie-id", true);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toBe("ERR_BAD_REQUEST");
  });

  it("does not decrement quorum immediately on disconnect, only after the grace window — and rechecks matches on departure", async () => {
    const { io, emitted } = fakeIo();
    const room = new Room("ABCD", "host", io, db);
    joinPlayer(room, "host");
    joinPlayer(room, "p2");
    joinPlayer(room, "p3");
    await buildAndDeal(room, ["host", "p2", "p3"], emitted);

    const target = ids[0] as string;
    room.castVote("host", target, true);
    room.castVote("p2", target, true);
    expect(room.phase).toBe("VOTING"); // 2 of 3 — p3 hasn't voted

    room.disconnectPlayer("p3");
    // Quorum must NOT drop yet — matching against 2 remaining would be a stale-vote bug.
    expect(room.phase).toBe("VOTING");
    expect(room.players.size).toBe(3);

    await vi.advanceTimersByTimeAsync(90_000); // DISCONNECT_GRACE_MS elapses
    expect(room.players.size).toBe(2);
    expect(room.phase).toBe("RESOLVED"); // departure completed the match
    expect(room.result?.movie.id).toBe(target);
    const matchEvent = emitted.find((e) => e.event === "match:found") as { payload: { note?: string } } | undefined;
    expect(matchEvent?.payload.note).toMatch(/dropped/);
  });

  it("reconnecting during the grace window cancels the pending removal", async () => {
    const { io } = fakeIo();
    const room = new Room("ABCD", "host", io, db);
    joinPlayer(room, "host");
    joinPlayer(room, "p2");

    room.disconnectPlayer("p2");
    await vi.advanceTimersByTimeAsync(50_000); // well under the 90s grace window
    joinPlayer(room, "p2", true); // reconnect

    await vi.advanceTimersByTimeAsync(90_000);
    expect(room.players.has("p2")).toBe(true);
    expect(room.players.get("p2")?.connected).toBe(true);
  });

  it("runoff: top candidates by yesCount, tiebreak deterministic, then plurality pick wins", async () => {
    const { io, emitted } = fakeIo();
    const smallDb = createTestDb();
    const smallIds = Array.from({ length: 8 }, () => seedMovie(smallDb));
    const room = new Room("ABCD", "host", io, smallDb);
    joinPlayer(room, "host");
    joinPlayer(room, "p2");
    await buildAndDeal(room, ["host", "p2"], emitted);

    // Nobody agrees on anything (no unanimous match), but 2 movies get 1 yes each.
    const [winnerId, runnerUpId] = smallIds as [string, string];
    room.castVote("host", winnerId, true);
    room.castVote("p2", winnerId, false);
    room.castVote("host", runnerUpId, false);
    room.castVote("p2", runnerUpId, true);
    for (let i = 2; i < smallIds.length; i++) {
      room.castVote("host", smallIds[i] as string, false);
      room.castVote("p2", smallIds[i] as string, false);
    }

    expect(room.phase).toBe("RUNOFF");
    expect(room.runoffCandidates.map((c) => c.movie.id).sort()).toEqual([winnerId, runnerUpId].sort());

    room.runoffPick("host", winnerId);
    room.runoffPick("p2", winnerId);
    expect(room.phase).toBe("RESOLVED");
    expect(room.result?.via).toBe("runoff");
    expect(room.result?.movie.id).toBe(winnerId);
    expect(emitted.some((e) => e.event === "runoff:result")).toBe(true);
  });

  it("skips the runoff and resolves empty when fewer than 2 movies got any yes", async () => {
    const { io, emitted } = fakeIo();
    const smallDb = createTestDb();
    const smallIds = Array.from({ length: 8 }, () => seedMovie(smallDb));
    const room = new Room("ABCD", "host", io, smallDb);
    joinPlayer(room, "host");
    joinPlayer(room, "p2");
    await buildAndDeal(room, ["host", "p2"], emitted);

    for (const id of smallIds) {
      room.castVote("host", id, false);
      room.castVote("p2", id, false);
    }

    expect(room.phase).toBe("RESOLVED");
    expect(room.result).toBeUndefined();
    expect(emitted.some((e) => e.event === "session:resolved:empty")).toBe(true);
  });

  it("session:reset returns to LOBBY, host-only, keeps players and filters", async () => {
    const { io, emitted } = fakeIo();
    const smallDb = createTestDb();
    const smallIds = Array.from({ length: 8 }, () => seedMovie(smallDb));
    const room = new Room("ABCD", "host", io, smallDb);
    joinPlayer(room, "host");
    joinPlayer(room, "p2");
    await buildAndDeal(room, ["host", "p2"], emitted);
    for (const id of smallIds) {
      room.castVote("host", id, false);
      room.castVote("p2", id, false);
    }
    expect(room.phase).toBe("RESOLVED");

    const denied = room.resetSession("p2");
    expect(denied).toEqual({ ok: false, error: "ERR_NOT_HOST", message: undefined });

    const okResult = room.resetSession("host");
    expect(okResult.ok).toBe(true);
    expect(room.phase).toBe("LOBBY");
    expect(room.players.size).toBe(2);
    expect(room.playerDecks.size).toBe(0);
  });

  it("session:reset (cancel) also works mid-session — host-only, rejected only from LOBBY", async () => {
    const { io, emitted } = fakeIo();
    const room = new Room("ABCD", "host", io, db);
    joinPlayer(room, "host");
    joinPlayer(room, "p2");

    const fromLobby = room.resetSession("host");
    expect(fromLobby).toEqual({ ok: false, error: "ERR_INVALID_PHASE", message: undefined });

    await buildAndDeal(room, ["host", "p2"], emitted);
    expect(room.phase).toBe("VOTING");

    const nonHost = room.resetSession("p2");
    expect(nonHost).toEqual({ ok: false, error: "ERR_NOT_HOST", message: undefined });

    const target = ids[0] as string;
    room.castVote("host", target, true);

    const cancelled = room.resetSession("host");
    expect(cancelled.ok).toBe(true);
    expect(room.phase).toBe("LOBBY");
    expect(room.players.size).toBe(2);
    expect(room.playerDecks.size).toBe(0);
    expect(room.yeses.size).toBe(0);
    expect(room.result).toBeUndefined();
    const cancelEvent = emitted.find((e) => e.event === "session:cancelled") as { payload: { by: string } } | undefined;
    expect(cancelEvent?.payload.by).toBe("host");

    // Room is genuinely unlocked, not just phase-labeled LOBBY — a brand-new
    // client (no token) must be able to join.
    expect(room.isLocked()).toBe(false);
    const joined = room.join("p3", false);
    expect(joined.ok).toBe(true);
    expect(room.players.size).toBe(3);
  });

  it("session:reset (cancel) is available from every non-LOBBY phase, not just RESOLVED", async () => {
    const { io, emitted } = fakeIo();
    const room = new Room("ABCD", "host", io, db);
    joinPlayer(room, "host");
    joinPlayer(room, "p2");
    await warmUp(room);

    const start = await room.startSession("host");
    expect(start.ok).toBe(true);
    expect(room.phase).toBe("BUILDING");

    const fromBuilding = room.resetSession("host");
    expect(fromBuilding.ok).toBe(true);
    expect(room.phase).toBe("LOBBY");

    // Back into a round, this time through to RUNOFF.
    const smallDb = createTestDb();
    const smallIds = Array.from({ length: 8 }, () => seedMovie(smallDb));
    const room2 = new Room("EFGH", "host", io, smallDb);
    joinPlayer(room2, "host");
    joinPlayer(room2, "p2");
    await buildAndDeal(room2, ["host", "p2"], emitted);
    const [a, b] = smallIds as [string, string];
    room2.castVote("host", a, true);
    room2.castVote("p2", a, false);
    room2.castVote("host", b, false);
    room2.castVote("p2", b, true);
    for (let i = 2; i < smallIds.length; i++) {
      room2.castVote("host", smallIds[i] as string, false);
      room2.castVote("p2", smallIds[i] as string, false);
    }
    expect(room2.phase).toBe("RUNOFF");

    const fromRunoff = room2.resetSession("host");
    expect(fromRunoff.ok).toBe(true);
    expect(room2.phase).toBe("LOBBY");
    expect(room2.runoffCandidates).toEqual([]);
  });

  it("a departing voter's own yes vote does not survive them — no false match on a movie the rest never voted for", async () => {
    const { io, emitted } = fakeIo();
    const room = new Room("ABCD", "host", io, db);
    joinPlayer(room, "host");
    joinPlayer(room, "p2");
    await buildAndDeal(room, ["host", "p2"], emitted);

    const target = ids[0] as string;
    room.castVote("host", target, true); // only the host has voted yes on `target`
    expect(room.phase).toBe("VOTING");

    room.leave("host"); // host departs; p2 never voted on `target`
    expect(room.players.size).toBe(1);
    expect(room.phase).toBe("VOTING"); // must not have "matched" on a lone stale vote
    expect(room.result).toBeUndefined();
    expect(emitted.some((e) => e.event === "match:found")).toBe(false);
  });

  it("a departure that completes quorum unblocks a stranded RUNOFF without the host forcing it", async () => {
    const { io, emitted } = fakeIo();
    const smallDb = createTestDb();
    const smallIds = Array.from({ length: 8 }, () => seedMovie(smallDb));
    const room = new Room("ABCD", "host", io, smallDb);
    joinPlayer(room, "host");
    joinPlayer(room, "p2");
    joinPlayer(room, "p3");
    await buildAndDeal(room, ["host", "p2", "p3"], emitted);

    const [a, b] = smallIds as [string, string];
    room.castVote("host", a, true);
    room.castVote("p2", a, true);
    room.castVote("p3", a, false);
    room.castVote("host", b, false);
    room.castVote("p2", b, false);
    room.castVote("p3", b, true);
    for (let i = 2; i < smallIds.length; i++) {
      room.castVote("host", smallIds[i] as string, false);
      room.castVote("p2", smallIds[i] as string, false);
      room.castVote("p3", smallIds[i] as string, false);
    }

    expect(room.phase).toBe("RUNOFF");
    room.runoffPick("host", a);
    room.runoffPick("p2", a);
    expect(room.phase).toBe("RUNOFF"); // p3 hasn't picked — still short of quorum

    room.leave("p3");
    expect(room.players.size).toBe(2);
    expect(room.phase).toBe("RESOLVED");
    expect(room.result?.movie.id).toBe(a);
    expect(emitted.some((e) => e.event === "runoff:result")).toBe(true);
  });

  describe("genre picks", () => {
    it("SHARED mode: different players' picks intersect — only the overlap makes the deck", async () => {
      const { io } = fakeIo();
      const mixedDb = createTestDb();
      const overlapIds = Array.from({ length: 8 }, () => seedMovie(mixedDb, { categories: ["COMEDY", "HORROR"] }));
      Array.from({ length: 5 }, () => seedMovie(mixedDb, { categories: ["COMEDY"] })); // comedy-only — doesn't satisfy p2's Horror pick
      Array.from({ length: 5 }, () => seedMovie(mixedDb, { categories: ["HORROR"] })); // horror-only — doesn't satisfy host's Comedy pick
      seedMovie(mixedDb, { categories: ["DRAMA"] }); // picked by nobody — must be excluded

      const room = new Room("ABCD", "host", io, mixedDb);
      joinPlayer(room, "host");
      joinPlayer(room, "p2");
      room.setGenrePicks("host", ["COMEDY"]);
      room.setGenrePicks("p2", ["HORROR"]);
      await warmUp(room);

      const start = await room.startSession("host");
      expect(start.ok).toBe(true);
      await vi.advanceTimersByTimeAsync(10);

      const hostDeckIds = new Set(room.playerDecks.get("host")?.map((m) => m.id));
      expect(hostDeckIds).toEqual(new Set(overlapIds));
    });

    it("SHARED mode: identical picks across players behave like a single picker (intersection of equal sets)", async () => {
      const { io } = fakeIo();
      const mixedDb = createTestDb();
      const comedyIds = Array.from({ length: 8 }, () => seedMovie(mixedDb, { categories: ["COMEDY"] }));
      seedMovie(mixedDb, { categories: ["HORROR"] });

      const room = new Room("ABCD", "host", io, mixedDb);
      joinPlayer(room, "host");
      joinPlayer(room, "p2");
      room.setGenrePicks("host", ["COMEDY"]);
      room.setGenrePicks("p2", ["COMEDY"]);
      await warmUp(room);

      const start = await room.startSession("host");
      expect(start.ok).toBe(true);
      await vi.advanceTimersByTimeAsync(10);

      const hostDeckIds = new Set(room.playerDecks.get("host")?.map((m) => m.id));
      expect(hostDeckIds).toEqual(new Set(comedyIds));
    });

    it("PERSONAL mode: each player's deck reflects only their own picks", async () => {
      const { io } = fakeIo();
      const mixedDb = createTestDb();
      const comedyIds = Array.from({ length: 8 }, () => seedMovie(mixedDb, { categories: ["COMEDY"] }));
      const horrorIds = Array.from({ length: 8 }, () => seedMovie(mixedDb, { categories: ["HORROR"] }));

      const room = new Room("ABCD", "host", io, mixedDb);
      joinPlayer(room, "host");
      joinPlayer(room, "p2");
      const modeResult = room.setGenreMode("host", "PERSONAL");
      expect(modeResult.ok).toBe(true);
      room.setGenrePicks("host", ["COMEDY"]);
      room.setGenrePicks("p2", ["HORROR"]);
      await warmUp(room);

      const start = await room.startSession("host");
      expect(start.ok).toBe(true);
      await vi.advanceTimersByTimeAsync(10);

      const hostDeckIds = room.playerDecks.get("host")?.map((m) => m.id).sort();
      const p2DeckIds = room.playerDecks.get("p2")?.map((m) => m.id).sort();
      expect(hostDeckIds).toEqual([...comedyIds].sort());
      expect(p2DeckIds).toEqual([...horrorIds].sort());
    });

    it("only the host can change genreMode", async () => {
      const { io } = fakeIo();
      const room = new Room("ABCD", "host", io, db);
      joinPlayer(room, "host");
      joinPlayer(room, "p2");

      const result = room.setGenreMode("p2", "PERSONAL");
      expect(result).toEqual({ ok: false, error: "ERR_NOT_HOST", message: undefined });
      expect(room.genreMode).toBe("SHARED");
    });
  });

  describe("playlist picks", () => {
    function playlistWith(target: Database.Database, movieIds: string[]) {
      const { id } = createPlaylist(target, "Faves");
      setPlaylistItems(target, id, movieIds);
      return playlistPickId(id);
    }

    it("a playlist-only deck can start below the genre floor, down to DECK_MIN_PLAYLIST_TO_START", async () => {
      const { io, emitted } = fakeIo();
      const favorites = ids.slice(0, 3);
      const pick = playlistWith(db, favorites);

      const room = new Room("ABCD", "host", io, db);
      joinPlayer(room, "host");
      joinPlayer(room, "p2");
      room.setGenrePicks("host", [pick]);
      await warmUp(room);

      const preview = emitted.filter((e) => e.event === "lobby:preview").at(-1)?.payload;
      expect(preview).toEqual({ deckSize: 3, minToStart: DECK_MIN_PLAYLIST_TO_START });
      expect(room.buildStateDTO("host", "t").minToStart).toBe(DECK_MIN_PLAYLIST_TO_START);

      const start = await room.startSession("host");
      expect(start.ok).toBe(true);
      await vi.advanceTimersByTimeAsync(10);
      expect(new Set(room.playerDecks.get("host")?.map((m) => m.id))).toEqual(new Set(favorites));
    });

    it("a one-title playlist is still too small", async () => {
      const { io } = fakeIo();
      const room = new Room("ABCD", "host", io, db);
      joinPlayer(room, "host");
      joinPlayer(room, "p2");
      room.setGenrePicks("host", [playlistWith(db, [ids[0] as string])]);
      await warmUp(room);

      const result = await room.startSession("host");
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error).toBe("ERR_DECK_TOO_SMALL");
    });

    it("mixing a genre into the same picks keeps the normal floor", async () => {
      const { io } = fakeIo();
      const mixedDb = createTestDb();
      const faves = Array.from({ length: 3 }, () => seedMovie(mixedDb, { categories: ["DRAMA"] }));
      Array.from({ length: 2 }, () => seedMovie(mixedDb, { categories: ["COMEDY"] }));
      const pick = playlistWith(mixedDb, faves);

      const room = new Room("ABCD", "host", io, mixedDb);
      joinPlayer(room, "host");
      joinPlayer(room, "p2");
      room.setGenrePicks("host", ["COMEDY", pick]);
      await warmUp(room);

      expect(room.buildStateDTO("host", "t").minToStart).toBe(DECK_MIN_TO_START);
      const result = await room.startSession("host");
      expect(result.ok).toBe(false); // 3 faves + 2 comedies = 5 < 8
      if (!result.ok) expect(result.error).toBe("ERR_DECK_TOO_SMALL");
    });

    it("drops a pick for a playlist that doesn't exist", () => {
      const { io } = fakeIo();
      const room = new Room("ABCD", "host", io, db);
      joinPlayer(room, "host");
      room.setGenrePicks("host", ["COMEDY", playlistPickId("no-such-playlist")]);
      expect(room.genrePicks.get("host")).toEqual(["COMEDY"]);
    });

    it("room:state and lobby:playlists offer every playlist with a filter-aware count", () => {
      const { io, emitted } = fakeIo();
      const pick = playlistWith(db, ids.slice(0, 4));

      const room = new Room("ABCD", "host", io, db);
      joinPlayer(room, "host");

      const expected = [{ id: pick, label: "Faves", count: 4 }];
      expect(room.buildStateDTO("host", "t").playlists).toEqual(expected);
      expect(emitted.filter((e) => e.event === "lobby:playlists").at(-1)?.payload).toEqual(expected);
    });
  });
});
