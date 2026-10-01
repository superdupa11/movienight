import type Database from "better-sqlite3";
import { getRemoteToken, setRemoteToken } from "../db/devices.js";
import { listDeviceSessions, type DeviceSession } from "../plex/playback.js";
import { sendKey } from "./samsungRemote.js";

export type SleepTimerStatus = { state: "ARMED" } | { state: "CANCELLED" } | { state: "FIRED" } | { state: "ERROR"; message: string };

// Once the expected end time has passed, how often to ask Plex whether the
// movie is still going (paused, rewound, or replaced with something longer).
const CHECK_INTERVAL_MS = 5 * 60_000;
// A check that finds nothing live is confirmed this much later before firing,
// so a momentary blip (scene transition, a quick trip to the Plex menu)
// isn't misread as "done."
const MISS_CONFIRM_MS = 60_000;
// Backstop past the expected end so a monitor can't outlive a movie night by
// days if a session stays paused forever or a check wedges (see the
// launch-connection bug this same failure mode caused in samsungTv.ts) — not
// the intended trigger path.
const MAX_OVERRUN_MS = 4 * 60 * 60 * 1000;

type Handle = { cancel: () => void };
const activeByDevice = new Map<string, Handle>();

/** Total runtime of `ratingKeys` in ms, from the ingested `movies` table — no
 * Plex call (invariant #5). Unknown titles count as 0, which just means
 * checks start sooner. */
function expectedRuntimeMs(db: Database.Database, ratingKeys: string[]): number {
  const stmt = db.prepare("SELECT runtime FROM movies WHERE id = ?");
  return ratingKeys.reduce((sum, key) => sum + ((stmt.get(key) as { runtime: number } | undefined)?.runtime ?? 0), 0) * 60_000;
}

/**
 * Arms a sleep timer for `device` (docs/PROTOCOL.md §7.2): waits out the
 * expected runtime of `ratingKeys`, then checks Plex every
 * `CHECK_INTERVAL_MS` for a live session on `plexMachineIdentifier`. Once
 * none is live (confirmed by a second check `MISS_CONFIRM_MS` later), sends
 * `KEY_POWER` to `ipAddress` over the Samsung WS remote.
 *
 * "Live" means paused, or playing with `viewOffset` advancing since the
 * previous check. Mere presence isn't enough: PMS can keep a stale session
 * listed after a title is replaced mid-play, which would otherwise hold the
 * timer open until the ceiling.
 *
 * Only one timer runs per device — arming again (a new cast to the same TV)
 * cancels whatever was running before.
 */
export function armSleepTimer(
  db: Database.Database,
  device: { id: string; plexMachineIdentifier: string; ipAddress: string },
  ratingKeys: string[],
  onStatus: (status: SleepTimerStatus) => void,
): void {
  activeByDevice.get(device.id)?.cancel();

  const runtimeMs = expectedRuntimeMs(db, ratingKeys);
  let done = false;
  let pendingMiss = false;
  let lastOffsets = new Map<string, number>();
  let next: NodeJS.Timeout | undefined;

  const finish = (status: SleepTimerStatus) => {
    if (done) return;
    done = true;
    clearTimeout(next);
    clearTimeout(ceiling);
    activeByDevice.delete(device.id);
    onStatus(status);
  };

  const isLive = (s: DeviceSession) => {
    if (s.state === "paused") return true;
    const previous = lastOffsets.get(s.key);
    return previous === undefined || previous !== s.viewOffset;
  };

  const check = async () => {
    let sessions: DeviceSession[];
    try {
      sessions = await listDeviceSessions(device.plexMachineIdentifier);
    } catch (e) {
      // Transient Plex hiccup — don't let it count as "movie's over."
      console.warn("[sleep-timer] session check failed:", e instanceof Error ? e.message : e);
      if (!done) next = setTimeout(() => void check(), CHECK_INTERVAL_MS);
      return;
    }
    if (done) return;

    const live = sessions.some(isLive);
    lastOffsets = new Map(sessions.map((s) => [s.key, s.viewOffset]));
    if (live) {
      pendingMiss = false;
      next = setTimeout(() => void check(), CHECK_INTERVAL_MS);
      return;
    }
    if (!pendingMiss) {
      pendingMiss = true;
      next = setTimeout(() => void check(), MISS_CONFIRM_MS);
      return;
    }

    console.log(`[sleep-timer] no live session on ${device.plexMachineIdentifier} — powering off ${device.ipAddress}`);
    try {
      const result = await sendKey(device.ipAddress, "KEY_POWER", getRemoteToken(db, device.id));
      if (result.ok) {
        if (result.token) setRemoteToken(db, device.id, result.token);
        finish({ state: "FIRED" });
      } else {
        finish({ state: "ERROR", message: result.message });
      }
    } catch (e) {
      finish({ state: "ERROR", message: e instanceof Error ? e.message : String(e) });
    }
  };

  next = setTimeout(() => void check(), runtimeMs);
  const ceiling = setTimeout(() => {
    console.warn(`[sleep-timer] ${device.plexMachineIdentifier} still live ${MAX_OVERRUN_MS / 3_600_000}h past expected end — giving up`);
    finish({ state: "CANCELLED" });
  }, runtimeMs + MAX_OVERRUN_MS);

  console.log(`[sleep-timer] armed for ${device.plexMachineIdentifier}, first check in ${Math.round(runtimeMs / 60_000)} min`);
  activeByDevice.set(device.id, { cancel: () => finish({ state: "CANCELLED" }) });
  onStatus({ state: "ARMED" });
}

export function cancelSleepTimer(deviceId: string): void {
  activeByDevice.get(deviceId)?.cancel();
}
