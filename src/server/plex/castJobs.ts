import { randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import type { CastJobStatusDTO } from "../../shared/types.js";
import { armSleepTimer, cancelSleepTimer as cancelDeviceSleepTimer } from "../tv/sleepTimer.js";
import { castToCandidate, listCastCandidates, type CastCandidate } from "./castTarget.js";

// In-memory, process-local — same non-persistent trade-off `sleepTimer.ts`'s
// `activeByDevice` already makes (docs/PROTOCOL.md §7.3). A server restart
// mid-cast orphans a poller until it 404s; not worth persisting for a
// single-container app.
const jobs = new Map<string, CastJobStatusDTO>();
const evictTimers = new Map<string, NodeJS.Timeout>();

// Bounds how long a finished job's status stays queryable after its terminal
// state (PLAYING/ERROR), so a client that stops polling doesn't leak the map.
const JOB_TTL_MS = 10 * 60 * 1000;

function scheduleEviction(castId: string) {
  clearTimeout(evictTimers.get(castId));
  const timer = setTimeout(() => {
    jobs.delete(castId);
    evictTimers.delete(castId);
  }, JOB_TTL_MS);
  timer.unref();
  evictTimers.set(castId, timer);
}

/** Starts a cast job for `ratingKeys` (ordered; a single-item array casts one
 * title, a longer one queues them together, §7.4) on `device` and returns
 * its id immediately — the actual cast (up to `CAST_TIMEOUT_MS`,
 * playback.ts) runs in the background and updates the job record via
 * `onStatus`, mirroring the states `Room` broadcasts over
 * `plex:castStatus`/`plex:sleepTimer` (§7). */
export function startCast(db: Database.Database, ratingKeys: string[], device: CastCandidate): string {
  const castId = randomUUID();
  jobs.set(castId, { castId, state: "LAUNCHING", device: { id: device.id, name: device.name } });

  void castToCandidate(device, ratingKeys, (status) => {
    const current = jobs.get(castId);
    if (!current) return;
    jobs.set(castId, {
      ...current,
      state: status.state,
      message: status.state === "ERROR" ? status.message : undefined,
    });

    if (status.state === "PLAYING" && device.ipAddress) {
      armSleepTimer(
        db,
        { id: device.id, plexMachineIdentifier: device.plexMachineIdentifier, ipAddress: device.ipAddress },
        ratingKeys,
        (sleepStatus) => {
          const job = jobs.get(castId);
          if (!job) return;
          jobs.set(castId, {
            ...job,
            sleepTimer: { state: sleepStatus.state, message: sleepStatus.state === "ERROR" ? sleepStatus.message : undefined },
          });
        },
      );
    }

    if (status.state === "PLAYING" || status.state === "ERROR") scheduleEviction(castId);
  }).catch((e) => {
    const current = jobs.get(castId);
    if (!current) return;
    jobs.set(castId, { ...current, state: "ERROR", message: e instanceof Error ? e.message : String(e) });
    scheduleEviction(castId);
  });

  return castId;
}

export function getCast(castId: string): CastJobStatusDTO | undefined {
  return jobs.get(castId);
}

/** Cancels the sleep timer armed for whichever device `castId` cast to —
 * no-ops if the job or device is unknown, or nothing is armed. */
export function cancelCastSleepTimer(castId: string): void {
  const device = jobs.get(castId)?.device;
  if (device) cancelDeviceSleepTimer(device.id);
}

export type CastRequestResult =
  | { kind: "started"; status: CastJobStatusDTO }
  | { kind: "needsDevice"; devices: CastCandidate[] }
  | { kind: "noCandidates" }
  | { kind: "unreachable" };

/** Shared device-resolution + job-start logic behind every room-independent
 * cast entry point (`POST /api/cast`, `POST /api/playlists/:id/cast`) — see
 * docs/PROTOCOL.md §7.1 for the candidate rules this mirrors. A supplied
 * `deviceId` is always re-resolved against live candidates, never trusted
 * blindly (invariant #2). */
export async function resolveCastRequest(
  db: Database.Database,
  ratingKeys: string[],
  deviceId: string | undefined,
): Promise<CastRequestResult> {
  const candidates = await listCastCandidates(db);
  if (candidates.length === 0) return { kind: "noCandidates" };

  let target: CastCandidate;
  if (deviceId) {
    const found = candidates.find((c) => c.id === deviceId);
    if (!found) return { kind: "unreachable" };
    target = found;
  } else if (candidates.length === 1) {
    target = candidates[0]!;
  } else {
    return { kind: "needsDevice", devices: candidates };
  }

  const castId = startCast(db, ratingKeys, target);
  return { kind: "started", status: getCast(castId)! };
}
