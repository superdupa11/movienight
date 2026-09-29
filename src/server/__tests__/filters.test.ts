import type Database from "better-sqlite3";
import { beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_FILTERS, playlistPickId } from "../../shared/types.js";
import { setMoviePeople, upsertPerson } from "../db/people.js";
import { createPlaylist, getPlaylistStamp, setPlaylistItems } from "../db/playlists.js";
import { computeDeckHash } from "../deck/deckHash.js";
import {
  canonicalizeFilters,
  countQualifying,
  getCategoryOptions,
  getPlaylistOptions,
  getQualifyingMovieIds,
} from "../deck/filters.js";
import { createTestDb, seedMovie } from "./testDb.js";

describe("deck filters", () => {
  let db: Database.Database;

  beforeEach(() => {
    db = createTestDb();
  });

  it("empty categories array skips the genre filter entirely (any genre)", () => {
    seedMovie(db, { categories: ["COMEDY"] });
    seedMovie(db, { categories: ["HORROR"] });
    expect(countQualifying(db, DEFAULT_FILTERS, [])).toBe(2);
  });

  it("filters by category and excludes broken-art (has_poster=0) rows", () => {
    seedMovie(db, { categories: ["COMEDY"] });
    const brokenId = seedMovie(db, { categories: ["COMEDY"] });
    db.prepare("UPDATE movies SET has_poster = 0 WHERE id = ?").run(brokenId);

    expect(countQualifying(db, DEFAULT_FILTERS, [["COMEDY"]])).toBe(1);
  });

  it("categories within one group (one player's own multi-select) are OR-combined", () => {
    seedMovie(db, { categories: ["COMEDY"] });
    seedMovie(db, { categories: ["HORROR"] });
    seedMovie(db, { categories: ["DRAMA"] });
    expect(countQualifying(db, DEFAULT_FILTERS, [["COMEDY", "HORROR"]])).toBe(2);
  });

  it("a movie in multiple categories qualifies under either", () => {
    seedMovie(db, { categories: ["COMEDY", "ROMANCE"] });
    expect(countQualifying(db, DEFAULT_FILTERS, [["COMEDY"]])).toBe(1);
    expect(countQualifying(db, DEFAULT_FILTERS, [["ROMANCE"]])).toBe(1);
  });

  it("different groups (different players) are AND-combined — only the overlap qualifies", () => {
    const both = seedMovie(db, { categories: ["HORROR", "ROMANCE"] }); // e.g. a horror rom-com — satisfies both groups
    seedMovie(db, { categories: ["HORROR"] }); // satisfies group 1 only — group 2 (Romance/Action) fails
    seedMovie(db, { categories: ["ROMANCE"] }); // satisfies group 2 only — group 1 (Horror/Comedy) fails
    const both2 = seedMovie(db, { categories: ["COMEDY", "ACTION"] }); // COMEDY hits group 1, ACTION hits group 2 — also a legit overlap member

    const ids = getQualifyingMovieIds(db, DEFAULT_FILTERS, [["HORROR", "COMEDY"], ["ROMANCE", "ACTION"]]);
    // Group 1 (Horror OR Comedy) AND group 2 (Romance OR Action) — a movie can satisfy
    // both groups via different tags, it doesn't need one tag common to both.
    expect(new Set(ids)).toEqual(new Set([both, both2]));
  });

  it("a player with no picks yet contributes no group and doesn't shrink the intersection", () => {
    seedMovie(db, { categories: ["HORROR"] });
    seedMovie(db, { categories: ["ROMANCE"] });
    expect(countQualifying(db, DEFAULT_FILTERS, [["HORROR"], []])).toBe(1);
  });

  it("directors: OR within the facet", () => {
    const fincher = upsertPerson(db, { tagId: 1, name: "David Fincher" });
    const nolan = upsertPerson(db, { tagId: 2, name: "Christopher Nolan" });
    const m1 = seedMovie(db);
    const m2 = seedMovie(db);
    seedMovie(db); // no director credit, should never qualify
    setMoviePeople(db, m1, "DIRECTOR", [{ personId: fincher }]);
    setMoviePeople(db, m2, "DIRECTOR", [{ personId: nolan }]);

    const ids = getQualifyingMovieIds(db, { ...DEFAULT_FILTERS, directors: [fincher, nolan] }, []);
    expect(new Set(ids)).toEqual(new Set([m1, m2]));
  });

  it("director + category: AND across facets", () => {
    const fincher = upsertPerson(db, { tagId: 1, name: "David Fincher" });
    const m1 = seedMovie(db, { categories: ["THRILLER"] });
    const m2 = seedMovie(db, { categories: ["COMEDY"] });
    setMoviePeople(db, m1, "DIRECTOR", [{ personId: fincher }]);
    setMoviePeople(db, m2, "DIRECTOR", [{ personId: fincher }]);

    const ids = getQualifyingMovieIds(db, { ...DEFAULT_FILTERS, directors: [fincher] }, [["THRILLER"]]);
    expect(ids).toEqual([m1]);
  });

  it("maxRuntime excludes longer movies (and zero-runtime junk)", () => {
    const short = seedMovie(db, { runtime: 90 });
    seedMovie(db, { runtime: 150 });
    seedMovie(db, { runtime: 0 });

    const ids = getQualifyingMovieIds(db, { ...DEFAULT_FILTERS, maxRuntime: 100 }, []);
    expect(ids).toEqual([short]);
  });

  it("unwatchedOnly filters on viewCount", () => {
    seedMovie(db, { viewCount: 0 });
    seedMovie(db, { viewCount: 3 });
    expect(countQualifying(db, { ...DEFAULT_FILTERS, unwatchedOnly: true }, [])).toBe(1);
  });

  it("category chip counts reflect only the host-controlled filters, independent of other selected genres", () => {
    seedMovie(db, { categories: ["COMEDY"], viewCount: 0 });
    seedMovie(db, { categories: ["COMEDY"], viewCount: 5 });
    seedMovie(db, { categories: ["HORROR"], viewCount: 0 });

    const options = getCategoryOptions(db, { ...DEFAULT_FILTERS, unwatchedOnly: true });
    const comedy = options.find((o) => o.id === "COMEDY")!;
    const horror = options.find((o) => o.id === "HORROR")!;
    expect(comedy.count).toBe(1); // unwatchedOnly still applies
    expect(horror.count).toBe(1);
  });

  it("canonicalizeFilters is stable regardless of array order", () => {
    const a = canonicalizeFilters({ ...DEFAULT_FILTERS, directors: [3, 1, 2] }, [["HORROR", "COMEDY"]]);
    const b = canonicalizeFilters({ ...DEFAULT_FILTERS, directors: [1, 2, 3] }, [["COMEDY", "HORROR"]]);
    expect(a).toBe(b);
  });

  it("canonicalizeFilters differs when categories differ", () => {
    const a = canonicalizeFilters(DEFAULT_FILTERS, [["COMEDY"]]);
    const b = canonicalizeFilters(DEFAULT_FILTERS, [["HORROR"]]);
    expect(a).not.toBe(b);
  });

  it("canonicalizeFilters is stable regardless of which group order players picked in", () => {
    const a = canonicalizeFilters(DEFAULT_FILTERS, [["HORROR"], ["ROMANCE", "ACTION"]]);
    const b = canonicalizeFilters(DEFAULT_FILTERS, [["ACTION", "ROMANCE"], ["HORROR"]]);
    expect(a).toBe(b);
  });

  it("canonicalizeFilters ignores empty groups (a player who hasn't picked yet)", () => {
    const a = canonicalizeFilters(DEFAULT_FILTERS, [["HORROR"]]);
    const b = canonicalizeFilters(DEFAULT_FILTERS, [["HORROR"], []]);
    expect(a).toBe(b);
  });

  describe("playlists as picks", () => {
    function playlistWith(name: string, movieIds: string[]) {
      const { id } = createPlaylist(db, name);
      setPlaylistItems(db, id, movieIds);
      return id;
    }

    it("a playlist pick matches only its members", () => {
      const a = seedMovie(db, { categories: ["HORROR"] });
      const b = seedMovie(db, { categories: ["COMEDY"] });
      seedMovie(db, { categories: ["COMEDY"] });
      const pl = playlistWith("Faves", [a, b]);

      expect(new Set(getQualifyingMovieIds(db, DEFAULT_FILTERS, [[playlistPickId(pl)]]))).toEqual(new Set([a, b]));
    });

    it("a playlist and a genre in one group are OR-combined", () => {
      const inList = seedMovie(db, { categories: ["DRAMA"] });
      const comedy = seedMovie(db, { categories: ["COMEDY"] });
      seedMovie(db, { categories: ["HORROR"] });
      const pl = playlistWith("Faves", [inList]);

      const ids = getQualifyingMovieIds(db, DEFAULT_FILTERS, [["COMEDY", playlistPickId(pl)]]);
      expect(new Set(ids)).toEqual(new Set([inList, comedy]));
    });

    it("a playlist group and a genre group (different players) are AND-combined", () => {
      const horrorFave = seedMovie(db, { categories: ["HORROR"] });
      const comedyFave = seedMovie(db, { categories: ["COMEDY"] });
      seedMovie(db, { categories: ["HORROR"] });
      const pl = playlistWith("Faves", [horrorFave, comedyFave]);

      expect(getQualifyingMovieIds(db, DEFAULT_FILTERS, [[playlistPickId(pl)], ["HORROR"]])).toEqual([horrorFave]);
    });

    it("playlist option counts respect the host-controlled filters", () => {
      const unwatched = seedMovie(db, { viewCount: 0 });
      const watched = seedMovie(db, { viewCount: 4 });
      const pl = playlistWith("Faves", [unwatched, watched]);

      const [option] = getPlaylistOptions(db, { ...DEFAULT_FILTERS, unwatchedOnly: true });
      expect(option).toEqual({ id: playlistPickId(pl), label: "Faves", count: 1 });
    });

    it("editing a playlist changes the deckHash, so a stale cached deck isn't reused", () => {
      const a = seedMovie(db);
      const b = seedMovie(db);
      const pl = playlistWith("Faves", [a]);
      const groups = [[playlistPickId(pl)]];
      const before = computeDeckHash(DEFAULT_FILTERS, groups, 1, getPlaylistStamp(db, [pl]));

      setPlaylistItems(db, pl, [a, b]);
      const after = computeDeckHash(DEFAULT_FILTERS, groups, 1, getPlaylistStamp(db, [pl]));

      expect(after).not.toBe(before);
    });
  });
});
