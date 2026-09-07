import { useEffect, useRef, useState } from "react";
import type { CastJobStatusDTO, CastStartResponse, MovieSearchResult, TvDevice } from "../../shared/types";

type Props = { onClose: () => void };

const POLL_INTERVAL_MS = 2_000;

const CAST_LABEL: Record<CastJobStatusDTO["state"], string> = {
  LAUNCHING: "Opening…",
  WAITING_FOR_SIGNIN: "Check the TV…",
  PLAYING: "Playing on TV",
  ERROR: "Couldn't cast",
};

const SLEEP_LABEL = {
  ARMED: "Sleep timer on — TV turns off after the movie",
  FIRED: "TV turned off",
  CANCELLED: "Sleep timer cancelled",
} as const;

export default function SearchCast({ onClose }: Props) {
  const [q, setQ] = useState("");
  const [results, setResults] = useState<{ q: string; movies: MovieSearchResult[] }>({ q: "", movies: [] });
  const debounceRef = useRef<ReturnType<typeof setTimeout>>();

  const [pendingMovieId, setPendingMovieId] = useState<string>();
  const [devicesToPick, setDevicesToPick] = useState<TvDevice[]>();
  const [job, setJob] = useState<CastJobStatusDTO>();
  const [castError, setCastError] = useState<string>();
  const pollRef = useRef<ReturnType<typeof setInterval>>();

  // Debounced, out-of-order-safe search — same trick as PeopleTypeahead:
  // results are keyed to the query they were fetched for, so a slow response
  // to an earlier keystroke can't clobber a faster response to a later one.
  useEffect(() => {
    clearTimeout(debounceRef.current);
    const trimmed = q.trim();
    if (trimmed.length < 2) {
      setResults({ q: trimmed, movies: [] });
      return;
    }
    debounceRef.current = setTimeout(() => {
      fetch(`/api/library/search?q=${encodeURIComponent(trimmed)}`)
        .then((res) => (res.ok ? (res.json() as Promise<MovieSearchResult[]>) : []))
        .then((movies) => setResults({ q: trimmed, movies }))
        .catch(() => {});
    }, 200);
    return () => clearTimeout(debounceRef.current);
  }, [q]);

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

  async function startCast(movieId: string, deviceId?: string) {
    setCastError(undefined);
    setPendingMovieId(movieId);
    const res = await fetch("/api/cast", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(deviceId ? { movieId, deviceId } : { movieId }),
    });
    if (!res.ok) {
      const body = (await res.json().catch(() => undefined)) as { error?: string } | undefined;
      setCastError(body?.error ?? "Couldn't start the cast.");
      setPendingMovieId(undefined);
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

  async function cancelSleepTimer() {
    if (!job) return;
    await fetch(`/api/cast/${job.castId}/sleep-timer`, { method: "DELETE" });
    setJob({ ...job, sleepTimer: { state: "CANCELLED" } });
  }

  function reset() {
    stopPolling();
    setPendingMovieId(undefined);
    setDevicesToPick(undefined);
    setJob(undefined);
    setCastError(undefined);
  }

  const visibleMovies = results.q === q.trim() ? results.movies : [];
  const casting = pendingMovieId !== undefined;

  return (
    <div className="fixed inset-0 z-50 flex flex-col bg-ink-950 text-white">
      <div
        className="flex items-center justify-between px-5 pb-4"
        style={{ paddingTop: "max(20px, env(safe-area-inset-top))" }}
      >
        <h2 className="text-lg font-semibold">Search &amp; Cast</h2>
        <button
          type="button"
          onClick={onClose}
          className="rounded-full bg-ink-800 px-4 py-2 text-sm font-medium text-white/80 ring-1 ring-white/10 transition active:scale-95"
        >
          Done
        </button>
      </div>

      <div className="flex-1 overflow-y-auto px-5 pb-8">
        {casting ? (
          <div className="flex flex-col items-center gap-4 pt-10">
            {devicesToPick ? (
              <>
                <p className="text-center text-[13px] text-white/60">Multiple TVs are open — pick one</p>
                <div className="flex w-full flex-col gap-2">
                  {devicesToPick.map((d) => (
                    <button
                      key={d.id}
                      type="button"
                      onClick={() => startCast(pendingMovieId!, d.id)}
                      className="rounded-[14px] bg-white py-[15px] text-center text-sm font-bold text-ink-950 transition active:scale-[0.98]"
                    >
                      {d.name}
                    </button>
                  ))}
                </div>
              </>
            ) : (
              <>
                <p className="text-center text-lg font-semibold">{job ? CAST_LABEL[job.state] : "Starting…"}</p>
                {job?.state === "ERROR" && (
                  <p className="text-center text-[12px] text-no">{job.message ?? "Couldn't cast to the TV."}</p>
                )}
                {job?.sleepTimer?.state === "ARMED" && (
                  <p className="text-center text-[12px] text-white/40">
                    {SLEEP_LABEL.ARMED} ·{" "}
                    <button type="button" onClick={cancelSleepTimer} className="underline decoration-white/20 underline-offset-2">
                      Cancel
                    </button>
                  </p>
                )}
                {job?.sleepTimer && (job.sleepTimer.state === "FIRED" || job.sleepTimer.state === "CANCELLED") && (
                  <p className="text-center text-[12px] text-white/40">{SLEEP_LABEL[job.sleepTimer.state]}</p>
                )}
              </>
            )}
            {castError && <p className="text-center text-[12px] text-no">{castError}</p>}
            <button
              type="button"
              onClick={reset}
              className="mt-2 rounded-full bg-ink-800 px-5 py-2 text-sm font-medium text-white/80 ring-1 ring-white/10 transition active:scale-95"
            >
              Back to search
            </button>
          </div>
        ) : (
          <>
            <input
              type="text"
              value={q}
              onChange={(e) => setQ(e.target.value)}
              placeholder="Search titles…"
              autoFocus
              className="mb-4 w-full rounded-[13px] bg-ink-800 px-4 py-3 text-[15px] text-white outline-none ring-1 ring-inset ring-white/10 placeholder:text-white/35 focus:ring-white/30"
            />
            {castError && <p className="mb-4 text-center text-[12px] text-no">{castError}</p>}
            <div className="flex flex-col gap-2">
              {visibleMovies.map((m) => (
                <button
                  key={m.id}
                  type="button"
                  onClick={() => startCast(m.id)}
                  className="flex items-center gap-3 rounded-xl bg-ink-800 px-3 py-2.5 text-left transition active:scale-[0.98]"
                >
                  <img src={m.posterUrl} alt="" loading="lazy" className="h-16 w-11 shrink-0 rounded-md bg-ink-700 object-cover" />
                  <div className="min-w-0">
                    <p className="truncate text-sm font-medium">{m.title}</p>
                    <p className="font-mono text-[10px] tracking-[.1em] text-white/40">
                      {[m.year || null, m.runtime ? `${m.runtime} min` : null].filter(Boolean).join(" · ")}
                    </p>
                  </div>
                </button>
              ))}
              {q.trim().length >= 2 && visibleMovies.length === 0 && (
                <p className="mt-4 text-center text-sm text-white/40">No matches.</p>
              )}
            </div>
          </>
        )}
      </div>
    </div>
  );
}
