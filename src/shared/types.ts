// Shared between server and client. Mirrors docs/PROTOCOL.md §2, §4, §5 exactly —
// event names and payload shapes here ARE the wire contract.
//
// Deviation from the literal protocol doc (flagged per CLAUDE.md's "raise the
// conflict" rule): genre/category selection is now a guest-facing, multi-select
// feature instead of a host-only single-select. That means deck order (and, in
// PERSONAL mode, deck *content*) is no longer identical for every player, so
// several mechanics that used to be room-wide got promoted to per-player:
//   - matching switched from deckIndex-keyed to movieId-keyed (`vote:cast`,
//     `vote:undo`, `card:flip` now carry `movieId` instead of `idx`)
//   - `deck:manifest` / `deck:dealt` are delivered per-socket, not broadcast
//   - `lobby:preview` / `lobby:warming` broadcast room-wide in SHARED mode but
//     are delivered per-socket in PERSONAL mode (same payload shape either way)
//   - the old `limit`-based deck-size cap is gone; a genre selection deals its
//     full matching set (DECK_LIMIT_MAX remains only as a technical ceiling)
//   - custom playlists (§7.4) are pickable alongside genres as `playlist:<id>`
//     PickIds — same OR-within/AND-across semantics, and a deck built only
//     from playlists starts at DECK_MIN_PLAYLIST_TO_START (see §3)

export type CategoryId =
  | "COMEDY"
  | "ROMANCE"
  | "ACTION"
  | "HORROR"
  | "SCIFI_FANTASY"
  | "THRILLER"
  | "DRAMA"
  | "FAMILY"
  | "DOCUMENTARY";

export const CATEGORY_IDS: CategoryId[] = [
  "COMEDY",
  "ROMANCE",
  "ACTION",
  "HORROR",
  "SCIFI_FANTASY",
  "THRILLER",
  "DRAMA",
  "FAMILY",
  "DOCUMENTARY",
];

export const CATEGORY_LABELS: Record<CategoryId, string> = {
  COMEDY: "Comedy",
  ROMANCE: "Romance",
  ACTION: "Action",
  HORROR: "Horror",
  SCIFI_FANTASY: "Sci-Fi & Fantasy",
  THRILLER: "Thriller",
  DRAMA: "Drama",
  FAMILY: "Family",
  DOCUMENTARY: "Documentary",
};

/**
 * One entry in a player's pick list: a curated genre or a custom playlist
 * (docs/PROTOCOL.md §3 "Playlists as picks"). Both combine identically —
 * OR within one player's picks, AND across players in SHARED mode.
 */
export type PlaylistPickId = `playlist:${string}`;
export type PickId = CategoryId | PlaylistPickId;

const PLAYLIST_PICK_PREFIX = "playlist:";

export function isPlaylistPick(pick: string): pick is PlaylistPickId {
  return pick.startsWith(PLAYLIST_PICK_PREFIX);
}

export function playlistPickId(playlistId: string): PlaylistPickId {
  return `${PLAYLIST_PICK_PREFIX}${playlistId}`;
}

export function playlistIdOf(pick: PlaylistPickId): string {
  return pick.slice(PLAYLIST_PICK_PREFIX.length);
}

export type RoomPhase = "LOBBY" | "BUILDING" | "VOTING" | "MATCHED" | "RUNOFF" | "RESOLVED";

/**
 * SHARED: every connected player's genre picks combine into one shared
 * qualifying movie set, but *across* players it's an intersection (overlap),
 * not a union — a movie must satisfy every player's own picks. Within one
 * player's own multi-select it's still OR (picking Comedy+Horror means
 * "either" for that person); each player still gets their own shuffled order
 * of that same overlapping set.
 * PERSONAL: each player's deck is filtered by ONLY their own picks —
 * decks can differ in content, not just order. Host-controlled.
 */
export type GenreMode = "SHARED" | "PERSONAL";

// Host-controlled, room-wide, non-genre filters. Genre picks live separately
// (per-player, see GenrePicks below) since they're guest-editable and their
// aggregation depends on GenreMode.
export type DeckFilters = {
  directors?: number[];
  cast?: number[];
  maxRuntime?: number;
  unwatchedOnly?: boolean;
  yearMin?: number;
  yearMax?: number;
};

export const DEFAULT_FILTERS: DeckFilters = {};

// Technical safety ceiling only — not a default trim. A genre selection deals
// its full matching set; this just guards against a pathological "every
// category" selection producing an unbounded deck.
export const DECK_LIMIT_MAX = 300;
export const DECK_MIN_TO_START = 8;
// A playlist is a deliberately curated shortlist, so a small one is the point
// rather than a filter accident — 2 is the smallest deck where a vote means
// anything. Applies when some player's picks are playlists only (§3).
export const DECK_MIN_PLAYLIST_TO_START = 2;
export const CATEGORY_GREY_OUT_BELOW = 5;
export const PERSON_MIN_MOVIES_FOR_TYPEAHEAD = 2;
export const DISCONNECT_GRACE_MS = 90_000;
export const BUILDING_ACK_TIMEOUT_MS = 3_000;
export const LOBBY_FILTER_DEBOUNCE_MS = 400;
export const ROOM_ABANDONED_SWEEP_MS = 4 * 60 * 60 * 1000;
export const SESSION_TOKEN_EXPIRY = "6h";

export type Movie = {
  id: string;
  title: string;
  year: number;
  runtime: number;
  genres: string[];
  categories: CategoryId[];
  contentRating?: string;

  posterUrl: string;
  backdropUrl?: string;

  tagline?: string;
  summary: string;
  directors: string[];
  cast: string[];
  audienceRating?: number;
  criticRating?: number;
  unwatched: boolean;
};

export type Player = {
  id: string;
  name: string;
  connected: boolean;
  isHost: boolean;
  cursor: number;
};

export type CategoryOption = { id: CategoryId; label: string; count: number };
// Same shape as CategoryOption, for a custom playlist offered as a pick.
export type PlaylistOption = { id: PlaylistPickId; label: string; count: number };

export type WarmState = "COLD" | "WARMING" | "READY";

// The DTO sent to a joining/rejoining client on `room:state` — never the raw
// server-side RoomState (that has Maps/Sets, which don't serialize).
//
// deckSize/warm/warmProgress/deck are always THIS VIEWER's own values (their
// personal preview/deck), computed fresh at DTO-build time — never read from
// a stale room-wide field, which was the source of a real bug where a client
// joining/rejoining after the last recompute got stuck with deckSize: 0.
export type RoomStateDTO = {
  code: string;
  phase: RoomPhase;
  hostId: string;
  solo: boolean;
  you: { id: string; token: string; categories: PickId[] };
  players: Player[];
  filters: DeckFilters;
  genreMode: GenreMode;
  genreProgress: { picked: number; total: number };
  categories: CategoryOption[];
  // Addition beyond the literal §2 table — custom playlists offered as picks
  // (§3 "Playlists as picks"), with filter-aware counts like `categories`.
  playlists: PlaylistOption[];
  deckSize: number;
  // This viewer's start floor: DECK_MIN_TO_START, or DECK_MIN_PLAYLIST_TO_START
  // when the deck is bounded by playlist-only picks. Server-computed because
  // in SHARED mode a client can't see other players' picks.
  minToStart: number;
  warm: WarmState;
  warmProgress: { done: number; total: number };
  deck?: Movie[];
  progress?: { id: string; cursor: number; total: number }[];
  result?: { movie: Movie; via: "match" | "runoff"; idx?: number; plexUrl: string };
  runoffCandidates?: { movie: Movie; yesCount: number }[];
  publicUrl: string;
  // Addition beyond the literal §2 table — lets the reveal screen decide
  // whether to offer "Open on TV" at all (PROTOCOL §7) instead of showing a
  // button that's guaranteed to fail with ERR_BAD_REQUEST when unconfigured.
  tvCastEnabled: boolean;
};

export type PersonResult = { id: number; name: string; movieCount: number };

// ---- REST (outside the socket protocol) -----------------------------------
// Backs the home screen's poster wall + title count, which render before a
// room exists and so can't ride the socket connection. Read-only, sourced
// entirely from the local ingest cache — never a per-request Plex call
// (CLAUDE.md invariant #5).
export type LibrarySummaryDTO = { totalTitles: number; posterIds: string[] };

// Device management for "Open on Plex" (docs/PROTOCOL.md §7) — global config,
// not room state, so this rides plain REST rather than the socket protocol.
// A device is discovered as "whatever Plex client is currently open,"
// identified by Plex's own machineIdentifier — Plex never reveals a client's
// real LAN address (§7's `playOnDevice` gotcha), so `ipAddress` is entered by
// hand and is what makes a saved device launchable from cold (§7.1).
export type TvDevice = {
  id: string;
  name: string;
  plexMachineIdentifier: string;
  plexProduct: string | null;
  ipAddress: string | null;
};
export type ScannedPlexClient = { plexMachineIdentifier: string; plexName: string; plexProduct: string };

// Room-independent search + cast (docs/PROTOCOL.md §7.3) — lets the Landing
// screen find and cast a title without creating/joining a room. Rides REST
// for the same reason device management does: no room, no socket connection
// (`RoomContext.tsx`'s socket is `autoConnect: false`).
export type MovieSearchResult = {
  id: string;
  title: string;
  year: number;
  runtime: number;
  contentRating?: string;
  posterUrl: string;
};

export type CastJobStatusDTO = {
  castId: string;
  state: "LAUNCHING" | "WAITING_FOR_SIGNIN" | "PLAYING" | "ERROR";
  message?: string;
  device?: { id: string; name: string };
  sleepTimer?: { state: "ARMED" | "FIRED" | "CANCELLED" | "ERROR"; message?: string };
};

export type CastStartResponse = CastJobStatusDTO | { needsDevice: true; devices: TvDevice[] };

// Custom playlists (docs/PROTOCOL.md §7.4) — a curated, ordered list of
// titles to cast together as one Plex PlayQueue. Global config like
// TvDevice, not room state, so this rides REST rather than the socket
// protocol, and reuses the same CastJobStatusDTO/CastStartResponse polling
// shape §7.3 already established for room-independent casting.
export type PlaylistSummary = { id: string; name: string; itemCount: number; updatedAt: number };
export type PlaylistDTO = { id: string; name: string; movies: Movie[] };
// Caps the comma-joined PlayQueue URI (§7.4) at a sane length rather than
// letting a long playlist risk a rejected request — "Play all" queues the
// first N titles in playlist order. The playlist itself can hold up to
// DECK_LIMIT_MAX, since it also serves as a room deck source (§3).
export const PLAYLIST_PLAY_ALL_MAX = 50;

export const ERROR_CODES = [
  "ERR_ROOM_LOCKED",
  "ERR_NOT_HOST",
  "ERR_ROOM_NOT_FOUND",
  "ERR_DECK_TOO_SMALL",
  "ERR_DECK_COLD",
  "ERR_INVALID_PHASE",
  "ERR_BAD_REQUEST",
] as const;
export type ErrorCode = (typeof ERROR_CODES)[number];

// ---- Client -> Server events (PROTOCOL §4) --------------------------------

export type ClientToServerEvents = {
  "room:create": (payload: { solo?: boolean }, cb: (res: { code: string; token: string } | { error: ErrorCode }) => void) => void;
  "room:join": (payload: { code: string; token?: string }, cb: (res: RoomStateDTO | { error: ErrorCode; message?: string }) => void) => void;
  "room:leave": (payload: Record<string, never>) => void;
  "lobby:filters": (payload: DeckFilters) => void;
  // Additions beyond the literal §4 table — genre picking moved from a
  // host-only single-select inside `lobby:filters` to a guest-editable
  // multi-select with its own aggregation mode.
  "lobby:genres": (payload: { categories: PickId[] }) => void;
  "lobby:genreMode": (payload: { mode: GenreMode }) => void;
  // Addition beyond the literal §4 table — solo is no longer fixed at
  // `room:create`; the host can flip it from the lobby once they know who
  // actually showed up (mirrors why filters stay host-editable per PROTOCOL's
  // flow note). Host only, LOBBY only.
  "lobby:solo": (payload: { solo: boolean }) => void;
  "people:search": (payload: { q: string; role: "DIRECTOR" | "ACTOR" }) => void;
  "session:start": (payload: Record<string, never>, cb?: (res: { ok: true } | { error: ErrorCode; message?: string }) => void) => void;
  "client:ready": (payload: { deckHash: string }) => void;
  // idx -> movieId: see file header. A player's deck order/content is no
  // longer guaranteed identical to anyone else's.
  "card:flip": (payload: { movieId: string }) => void;
  "vote:cast": (payload: { movieId: string; liked: boolean }) => void;
  "vote:undo": (payload: { movieId: string }) => void;
  "runoff:pick": (payload: { movieId: string }) => void;
  "runoff:force": (payload: Record<string, never>) => void;
  // Deviation from the literal §4 table ("Valid in `RESOLVED`") — also valid
  // in any non-`LOBBY` phase, so the host can cancel an in-progress round
  // (BUILDING/VOTING/RUNOFF/MATCHED), not just reset after one resolves.
  "session:reset": (payload: Record<string, never>) => void;
  // Addition beyond the literal §4/§7 tables — "open on Plex" from the reveal
  // screen. Host only, RESOLVED only, no payload: the server casts `result.movie`
  // (invariant #2 — never a client-supplied id) and resolves which saved
  // device to target itself (see docs/PROTOCOL.md §7.1).
  "plex:openOnTv": (payload: Record<string, never>) => void;
  // Follow-up to a `plex:pickDevice` broadcast, when more than one saved
  // device is active at once. Host only, RESOLVED only — `deviceId` is
  // re-validated against `tv_device` server-side, never trusted blindly.
  "plex:selectDevice": (payload: { deviceId: string }) => void;
  // Cancels a `plex:sleepTimer` ARMED timer for whichever device the room
  // last cast to. Host only — no payload, since a room only ever has one
  // cast target armed at a time (see docs/PROTOCOL.md §7.2).
  "plex:cancelSleepTimer": (payload: Record<string, never>) => void;
};

// ---- Server -> Client events (PROTOCOL §5) --------------------------------

export type ServerToClientEvents = {
  "room:state": (dto: RoomStateDTO) => void;
  "player:joined": (payload: { id: string; name: string }) => void;
  "player:left": (payload: { id: string; reason: "left" | "timeout" | "kicked" }) => void;
  "player:presence": (payload: { id: string; connected: boolean }) => void;
  // `role` is an addition beyond the literal §5 table — the table's payload
  // omits it, but a client with both director/cast typeahead boxes open has
  // no other way to route a response to the right box. Flagged as a spec gap.
  "people:results": (payload: { q: string; role: "DIRECTOR" | "ACTOR"; people: PersonResult[] }) => void;
  "lobby:categories": (payload: CategoryOption[]) => void;
  // Addition: companion to lobby:categories for custom playlists, emitted
  // alongside it on every recompute.
  "lobby:playlists": (payload: PlaylistOption[]) => void;
  // Live-update broadcast for a mid-lobby mode toggle — room:state covers the
  // join/rejoin snapshot, this covers everyone already connected.
  "lobby:genreMode": (payload: { mode: GenreMode }) => void;
  // Live-update broadcast mirroring lobby:genreMode above, for the same
  // reason: room:state covers join/rejoin, this covers everyone already in.
  "lobby:solo": (payload: { solo: boolean }) => void;
  // Addition: lets clients show "N people have picked" without attributing
  // picks to individuals (deliberately no per-user breakdown on the wire).
  "lobby:genreProgress": (payload: { picked: number; total: number }) => void;
  // Same payload shape as before `payload: { deckSize: number }` (category
  // dropped — multi-select means there's no single "current category" to
  // report). Delivery target depends on GenreMode: room-wide broadcast in
  // SHARED, per-socket in PERSONAL — invisible to the client either way.
  // `minToStart` is an addition — see RoomStateDTO.minToStart.
  "lobby:preview": (payload: { deckSize: number; minToStart: number }) => void;
  "lobby:warming": (payload: { warm: WarmState; done: number; total: number }) => void;
  "deck:manifest": (payload: { deckHash: string; assetUrls: string[] }) => void;
  "deck:dealt": (payload: { movies: Movie[]; phase: "VOTING" }) => void;
  "progress:update": (payload: { id: string; cursor: number; total: number }) => void;
  // `idx` is now this recipient's own position in their own deck (match:found
  // is delivered per-socket) — meaningful again despite decks differing.
  // `plexUrl` is an addition beyond the literal §5 table — PROTOCOL §6 asks
  // for "a deep link to the title in Plex" on the reveal screen, which needs
  // *some* Plex URL reaching the client. CLAUDE.md invariant #1 ("no Plex URL
  // is ever sent to a client") is written about poster/backdrop proxying; we
  // keep that fully intact and confine this narrow, tokenless exception to
  // the reveal moment only, never the swipe deck. Flagged as a spec tension.
  "match:found": (payload: { movie: Movie; idx: number; note?: string; plexUrl: string }) => void;
  "runoff:start": (payload: { candidates: { movie: Movie; yesCount: number }[] }) => void;
  "runoff:tally": (payload: { picksIn: number; total: number }) => void;
  "runoff:result": (payload: { movie: Movie; votes: number; plexUrl: string }) => void;
  "session:resolved:empty": (payload: { message: string }) => void;
  // Addition beyond the literal §5 table — `session:reset` now also applies
  // mid-session (BUILDING/VOTING/RUNOFF/MATCHED), where the existing
  // `lobby:categories` broadcast doubling as the "back in LOBBY" signal isn't
  // enough: it leaves stale deck/result/runoff state in the client reducer.
  // This gives every non-host client an explicit, unambiguous cue to reset.
  "session:cancelled": (payload: { by: string }) => void;
  // Addition beyond the literal §5/§7 tables — progress for `plex:openOnTv`,
  // broadcast room-wide (matching match:found's shared-ceremony framing) so
  // everyone sees "waiting on sign-in" rather than just the host who triggered
  // it. See docs/PROTOCOL.md §7 for why WAITING_FOR_SIGNIN exists.
  "plex:castStatus": (payload: { state: "LAUNCHING" | "WAITING_FOR_SIGNIN" | "PLAYING" | "ERROR"; message?: string }) => void;
  // Broadcast when more than one saved device is active at once — the host
  // resolves it with `plex:selectDevice`. Everyone sees it (same
  // shared-ceremony framing as `plex:castStatus`), but only the host can act.
  "plex:pickDevice": (payload: { devices: TvDevice[] }) => void;
  // Progress for the sleep timer (§7.2): armed once a cast reaches PLAYING on
  // a device with a saved IP, FIRED once it's sent the TV's power-off key,
  // CANCELLED via `plex:cancelSleepTimer` or a fresh cast superseding it.
  // Room-wide broadcast, same shared-ceremony framing as `plex:castStatus`.
  "plex:sleepTimer": (payload: { state: "ARMED" | "FIRED" | "CANCELLED" | "ERROR"; message?: string }) => void;
  error: (payload: { code: ErrorCode; message: string }) => void;
};
