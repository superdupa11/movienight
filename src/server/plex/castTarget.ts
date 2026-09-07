import type Database from "better-sqlite3";
import type { TvDevice } from "../../shared/types.js";
import { listDevices } from "../db/devices.js";
import { castToActiveDevice, castToTv, listActiveDevices, type CastStatus } from "./playback.js";

// `active: true` = already open on the network, cast directly; `active:
// false` = not open, but has a saved IP so `castToCandidate` can launch it
// first. See docs/PROTOCOL.md §7.1.
export type CastCandidate = TvDevice & { active: boolean };

/** Every saved device reachable right now: open on the network (`active`,
 * cast directly) or carrying a saved IP (launchable from cold). A saved
 * device with neither isn't a candidate — nothing we can do with it. Shared
 * by the room cast flow (`Room.resolveCast`/`resolveSelectedCast`) and the
 * room-independent search-and-cast flow (`routes/cast.ts`) — see
 * docs/PROTOCOL.md §7.1/§7.3. */
export async function listCastCandidates(db: Database.Database): Promise<CastCandidate[]> {
  const saved = listDevices(db);
  const active = await listActiveDevices(db);
  const activeIds = new Set(active.map((d) => d.id));
  return [
    ...active.map((d) => ({ ...d, active: true as const })),
    ...saved.filter((d) => !activeIds.has(d.id) && d.ipAddress).map((d) => ({ ...d, active: false as const })),
  ];
}

/** Casts to a resolved candidate: cue directly if already active, or launch
 * and wait if only reachable cold via a saved IP. `ratingKeys` is ordered —
 * a single-item array casts one title, a longer one queues them together as
 * one PlayQueue (docs/PROTOCOL.md §7.4). See docs/PROTOCOL.md §7.1. */
export async function castToCandidate(
  device: CastCandidate,
  ratingKeys: string[],
  onStatus: (status: CastStatus) => void,
): Promise<void> {
  if (device.active) {
    await castToActiveDevice(device.plexMachineIdentifier, ratingKeys, onStatus);
  } else if (device.ipAddress) {
    await castToTv(device.plexMachineIdentifier, device.ipAddress, ratingKeys, onStatus);
  }
}
