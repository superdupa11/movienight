import type Database from "better-sqlite3";
import { config } from "../config.js";
import { listDevices, type TvDevice } from "../db/devices.js";
import { launchPlexApp } from "../tv/samsungTv.js";

export type PlexDevice = { id: string; name: string; product: string; canPlay: boolean };

export type CastStatus =
  | { state: "LAUNCHING" }
  | { state: "WAITING_FOR_SIGNIN" }
  | { state: "PLAYING" }
  | { state: "ERROR"; message: string };

// Grace window before we tell the host "check the TV" — normal (already
// signed in) launches register within a few seconds; see docs/PROTOCOL.md §7.
const LAUNCH_GRACE_MS = 15_000;
// Long enough for a human to notice a PIN sign-in prompt and complete it —
// deliberately not auto-solved (PROTOCOL §7): Plex's PIN flow exists so a
// leaked token can't silently authorize new devices, and we don't have a
// confirmed way to bypass it from the LAN side.
const CAST_TIMEOUT_MS = 120_000;
const POLL_INTERVAL_MS = 2_000;

const PLEX_HEADERS = {
  Accept: "application/json",
  "X-Plex-Client-Identifier": "binger-server",
  "X-Plex-Product": "Binger",
  "X-Plex-Device-Name": "Binger",
  "X-Plex-Platform": "Node",
};

function plexUrl(path: string): URL {
  const url = new URL(config.plex.url + path);
  url.searchParams.set("X-Plex-Token", config.plex.token);
  return url;
}

async function plexFetchJson<T>(url: URL, init?: RequestInit): Promise<T> {
  const res = await fetch(url, { ...init, headers: { ...PLEX_HEADERS, ...(init?.headers as Record<string, string>) } });
  if (!res.ok) throw new Error(`Plex ${url.pathname} -> ${res.status} ${res.statusText}`);
  return (await res.json()) as T;
}

let cachedMachineIdentifier: string | undefined;
async function serverMachineIdentifier(): Promise<string> {
  if (!cachedMachineIdentifier) {
    const data = await plexFetchJson<{ MediaContainer: { machineIdentifier: string } }>(plexUrl("/identity"));
    cachedMachineIdentifier = data.MediaContainer.machineIdentifier;
  }
  return cachedMachineIdentifier;
}

type PlexClientEntry = { machineIdentifier: string; name: string; product: string; protocolCapabilities?: string };

export async function listPlayers(): Promise<PlexDevice[]> {
  const data = await plexFetchJson<{ MediaContainer: { Server?: PlexClientEntry[] } }>(plexUrl("/clients"));
  return (data.MediaContainer.Server ?? []).map((c) => ({
    id: c.machineIdentifier,
    name: c.name,
    product: c.product,
    canPlay: (c.protocolCapabilities ?? "").split(",").includes("playback"),
  }));
}

type SessionEntry = {
  sessionKey?: string;
  ratingKey?: string;
  viewOffset?: number;
  Player?: { machineIdentifier?: string; state?: string };
};

export type DeviceSession = { key: string; state: string; viewOffset: number };

/**
 * Every playback session PMS currently reports on `plexMachineIdentifier`,
 * with its state (playing/paused/buffering) and position. Backs the sleep
 * timer (§7.2), which needs more than "is there a session": PMS can keep a
 * stale "ghost" session listed after a title is replaced mid-play, so
 * liveness is judged from whether `viewOffset` is actually moving.
 */
export async function listDeviceSessions(plexMachineIdentifier: string): Promise<DeviceSession[]> {
  const data = await plexFetchJson<{ MediaContainer: { Metadata?: SessionEntry[] } }>(plexUrl("/status/sessions"));
  return (data.MediaContainer.Metadata ?? [])
    .filter((m) => m.Player?.machineIdentifier === plexMachineIdentifier)
    .map((m) => ({
      key: String(m.sessionKey ?? m.ratingKey ?? ""),
      state: m.Player?.state ?? "unknown",
      viewOffset: m.viewOffset ?? 0,
    }));
}

/**
 * Cues a title (or an ordered list of titles, queued together) on a Plex
 * client, proxied through PMS.
 *
 * Two non-obvious requirements, found only by testing against the real
 * client (docs/PROTOCOL.md §7):
 *  - "Plex for Samsung" reports its own address as 127.0.0.1, so playback
 *    commands must be proxied through PMS (X-Plex-Target-Client-Identifier)
 *    rather than sent to the client's self-reported address.
 *  - The client rejects the account's own X-Plex-Token on this endpoint. It
 *    needs a scoped, single-use "delegation" token minted just for this call.
 *
 * Multi-item queues (`ratingKeys.length > 1`, docs/PROTOCOL.md §7.4) use the
 * standard comma-joined metadata URI to build one PlayQueue for the whole
 * list — unverified against a real PMS, so the returned queue size is
 * checked against what was asked for and a mismatch is logged loudly rather
 * than silently played as a single item.
 */
export async function playOnDevice(deviceId: string, ratingKeys: string[]): Promise<void> {
  const pmsId = await serverMachineIdentifier();

  const tokenData = await plexFetchJson<{ MediaContainer: { token: string } }>(
    plexUrl("/security/token?type=delegation&scope=all"),
  );
  const delegationToken = tokenData.MediaContainer.token;

  const uri = `server://${pmsId}/com.plexapp.plugins.library/library/metadata/${ratingKeys.join(",")}`;
  const pqUrl = plexUrl("/playQueues");
  pqUrl.searchParams.set("type", "video");
  pqUrl.searchParams.set("uri", uri);
  const pqData = await plexFetchJson<{ MediaContainer: { playQueueID: number; size?: number; playQueueSize?: number } }>(
    pqUrl,
    { method: "POST" },
  );
  const playQueueID = pqData.MediaContainer.playQueueID;
  if (ratingKeys.length > 1) {
    const queueSize = pqData.MediaContainer.playQueueSize ?? pqData.MediaContainer.size;
    if (queueSize !== undefined && queueSize < ratingKeys.length) {
      console.warn(
        `[cast] playQueue ${playQueueID} reports size ${queueSize}, expected ${ratingKeys.length} — the comma-joined URI may not have produced a full multi-item queue (see docs/PROTOCOL.md §7.4)`,
      );
    }
  }

  const pmsHost = new URL(config.plex.url);
  const url = new URL(config.plex.url + "/player/playback/playMedia");
  url.searchParams.set("key", `/library/metadata/${ratingKeys[0]}`);
  url.searchParams.set("offset", "0");
  url.searchParams.set("machineIdentifier", pmsId);
  url.searchParams.set("address", pmsHost.hostname);
  url.searchParams.set("port", pmsHost.port || "32400");
  url.searchParams.set("protocol", pmsHost.protocol.replace(":", ""));
  url.searchParams.set("type", "video");
  url.searchParams.set("providerIdentifier", "com.plexapp.plugins.library");
  url.searchParams.set("containerKey", `/playQueues/${playQueueID}?own=1&window=100`);
  url.searchParams.set("commandID", "1");
  url.searchParams.set("token", delegationToken); // NOT X-Plex-Token — see docstring above

  const res = await fetch(url, { headers: { ...PLEX_HEADERS, "X-Plex-Target-Client-Identifier": deviceId } });
  if (!res.ok) throw new Error(`playMedia -> ${res.status} ${res.statusText}`);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Launches Plex on the TV at `ipAddress`, waits for `plexMachineIdentifier`
 * specifically to register as a controllable client, then cues `ratingKeys`.
 * Reports progress via `onStatus` so the caller can broadcast it (Room emits
 * `plex:castStatus`).
 *
 * Matching a specific machineIdentifier — not just "the first playable
 * client" — matters as soon as more than one Plex client is on the network:
 * an earlier version picked whichever client Plex's `/clients` happened to
 * list first, which silently targeted the wrong TV (or both, via a
 * duplicate-registration quirk we saw) once a second TV was on. See
 * docs/PROTOCOL.md §7.
 *
 * Deliberately does not attempt to solve a Plex PIN sign-in screen — if the
 * app isn't already signed in, the client won't register within the grace
 * window, and WAITING_FOR_SIGNIN tells the host to go complete it manually.
 */
export async function castToTv(
  plexMachineIdentifier: string,
  ipAddress: string,
  ratingKeys: string[],
  onStatus: (status: CastStatus) => void,
): Promise<void> {
  // One deadline covers launch + poll — captured before `launchPlexApp` so a
  // slow/hanging launch counts against CAST_TIMEOUT_MS instead of extending
  // the cast past the 120s the protocol advertises.
  const castStart = Date.now();
  console.log(`[cast] launch start for ${plexMachineIdentifier} at ${ipAddress}`);
  onStatus({ state: "LAUNCHING" });
  try {
    await launchPlexApp(ipAddress);
  } catch (e) {
    console.error(`[cast] launch failed: ${e instanceof Error ? e.message : String(e)}`);
    onStatus({ state: "ERROR", message: "couldn't reach the TV to launch Plex" });
    return;
  }

  // Measured separately from `castStart` so the 15s sign-in grace reflects
  // time-to-register after launch, not launch latency itself.
  const pollStart = Date.now();
  let device: PlexDevice | undefined;
  let flaggedSignIn = false;
  let previousTick: string | undefined;
  let firstTick = true;
  while (Date.now() - castStart < CAST_TIMEOUT_MS) {
    try {
      const players = await listPlayers();
      const tick = JSON.stringify(players.map((p) => ({ id: p.id, name: p.name, canPlay: p.canPlay })));
      if (firstTick || tick !== previousTick) {
        console.log(`[cast] poll tick, clients: ${tick}`);
        previousTick = tick;
        firstTick = false;
      }
      device = players.find((d) => d.id === plexMachineIdentifier && d.canPlay);
    } catch (e) {
      console.warn(`[cast] client poll failed: ${e instanceof Error ? e.message : String(e)}`);
    }
    if (device) break;
    if (!flaggedSignIn && Date.now() - pollStart > LAUNCH_GRACE_MS) {
      flaggedSignIn = true;
      onStatus({ state: "WAITING_FOR_SIGNIN" });
    }
    await sleep(POLL_INTERVAL_MS);
  }

  if (!device) {
    console.error(`[cast] terminal outcome: ERROR — ${plexMachineIdentifier} never appeared on the network`);
    onStatus({
      state: "ERROR",
      message: "Plex launched but never appeared on the network — check the TV for a sign-in prompt.",
    });
    return;
  }

  console.log(`[cast] matched client ${device.name} (${device.id})`);
  try {
    await playOnDevice(device.id, ratingKeys);
    console.log("[cast] terminal outcome: PLAYING");
    onStatus({ state: "PLAYING" });
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    console.error(`[cast] terminal outcome: ERROR — ${message}`);
    onStatus({ state: "ERROR", message });
  }
}

/**
 * Cross-references saved devices (`tv_device`) against Plex's live `/clients`
 * list — a saved device is "active" only if it's currently present there
 * with `playback` capability, not just because it was saved once.
 */
export async function listActiveDevices(db: Database.Database): Promise<TvDevice[]> {
  const saved = listDevices(db);
  if (saved.length === 0) return [];
  const players = await listPlayers();
  const activeIds = new Set(players.filter((p) => p.canPlay).map((p) => p.id));
  return saved.filter((d) => activeIds.has(d.plexMachineIdentifier));
}

/**
 * Casts to a device already known to be active (from `listActiveDevices`) —
 * no launch, no poll, just cue the title directly.
 */
export async function castToActiveDevice(
  plexMachineIdentifier: string,
  ratingKeys: string[],
  onStatus: (status: CastStatus) => void,
): Promise<void> {
  try {
    await playOnDevice(plexMachineIdentifier, ratingKeys);
    onStatus({ state: "PLAYING" });
  } catch (e) {
    onStatus({ state: "ERROR", message: e instanceof Error ? e.message : String(e) });
  }
}
