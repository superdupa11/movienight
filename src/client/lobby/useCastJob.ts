import { useEffect, useRef, useState } from "react";
import type { CastJobStatusDTO, CastStartResponse, TvDevice } from "../../shared/types";

const POLL_INTERVAL_MS = 2_000;

export const CAST_LABEL: Record<CastJobStatusDTO["state"], string> = {
  LAUNCHING: "Opening…",
  WAITING_FOR_SIGNIN: "Check the TV…",
  PLAYING: "Playing on TV",
  ERROR: "Couldn't cast",
};

export const SLEEP_LABEL = {
  ARMED: "Sleep timer on — TV turns off after the movie",
  FIRED: "TV turned off",
  CANCELLED: "Sleep timer cancelled",
} as const;

/**
 * Drives the `POST .../cast` -> poll `GET /api/cast/:castId` lifecycle
 * (docs/PROTOCOL.md §7.3/§7.4) shared by search-and-cast (one movie) and
 * playlist casting (an ordered list) — the job-status shape and polling loop
 * are identical either way, only the start endpoint/body differ.
 */
export function useCastJob() {
  const [pending, setPending] = useState(false);
  const [devicesToPick, setDevicesToPick] = useState<TvDevice[]>();
  const [job, setJob] = useState<CastJobStatusDTO>();
  const [error, setError] = useState<string>();
  const pollRef = useRef<ReturnType<typeof setInterval>>();
  const lastRequestRef = useRef<{ url: string; body: Record<string, unknown> }>();

  useEffect(() => () => clearInterval(pollRef.current), []);

  function stopPolling() {
    clearInterval(pollRef.current);
    pollRef.current = undefined;
  }

  function pollCast(castId: string) {
    stopPolling();
    pollRef.current = setInterval(() => {
      fetch(`/api/cast/${castId}`)
        .then((res) => (res.ok ? (res.json() as Promise<CastJobStatusDTO>) : undefined))
        .then((status) => {
          if (!status) return stopPolling();
          setJob(status);
          if (status.state === "PLAYING" || status.state === "ERROR") stopPolling();
        })
        .catch(() => stopPolling());
    }, POLL_INTERVAL_MS);
  }

  async function start(url: string, body: Record<string, unknown> = {}, deviceId?: string) {
    setError(undefined);
    setPending(true);
    lastRequestRef.current = { url, body };
    const fullBody = deviceId ? { ...body, deviceId } : body;
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(fullBody),
    });
    if (!res.ok) {
      const errBody = (await res.json().catch(() => undefined)) as { error?: string } | undefined;
      setError(errBody?.error ?? "Couldn't start the cast.");
      setPending(false);
      return;
    }
    const data = (await res.json()) as CastStartResponse;
    if ("needsDevice" in data) {
      setDevicesToPick(data.devices);
      return;
    }
    setDevicesToPick(undefined);
    setJob(data);
    pollCast(data.castId);
  }

  /** Follow-up to `devicesToPick` — re-issues the same request with a chosen device. */
  async function pickDevice(deviceId: string) {
    if (!lastRequestRef.current) return;
    await start(lastRequestRef.current.url, lastRequestRef.current.body, deviceId);
  }

  async function cancelSleepTimer() {
    if (!job) return;
    await fetch(`/api/cast/${job.castId}/sleep-timer`, { method: "DELETE" });
    setJob({ ...job, sleepTimer: { state: "CANCELLED" } });
  }

  function reset() {
    stopPolling();
    setPending(false);
    setDevicesToPick(undefined);
    setJob(undefined);
    setError(undefined);
  }

  return { pending, devicesToPick, job, error, start, pickDevice, cancelSleepTimer, reset };
}
