import { useEffect, useRef, useState } from "react";
import type { MovieSearchResult } from "../../shared/types";
import { CAST_LABEL, SLEEP_LABEL, useCastJob } from "./useCastJob";

type Props = { onClose: () => void };

export default function SearchCast({ onClose }: Props) {
  const [q, setQ] = useState("");
  const [results, setResults] = useState<{ q: string; movies: MovieSearchResult[] }>({ q: "", movies: [] });
  const debounceRef = useRef<ReturnType<typeof setTimeout>>();

  const cast = useCastJob();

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

  function startCast(movieId: string) {
    void cast.start("/api/cast", { movieId });
  }

  const visibleMovies = results.q === q.trim() ? results.movies : [];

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
        {cast.pending ? (
          <div className="flex flex-col items-center gap-4 pt-10">
            {cast.devicesToPick ? (
              <>
                <p className="text-center text-[13px] text-white/60">Multiple TVs are open — pick one</p>
                <div className="flex w-full flex-col gap-2">
                  {cast.devicesToPick.map((d) => (
                    <button
                      key={d.id}
                      type="button"
                      onClick={() => cast.pickDevice(d.id)}
                      className="rounded-[14px] bg-white py-[15px] text-center text-sm font-bold text-ink-950 transition active:scale-[0.98]"
                    >
                      {d.name}
                    </button>
                  ))}
                </div>
              </>
            ) : (
              <>
                <p className="text-center text-lg font-semibold">{cast.job ? CAST_LABEL[cast.job.state] : "Starting…"}</p>
                {cast.job?.state === "ERROR" && (
                  <p className="text-center text-[12px] text-no">{cast.job.message ?? "Couldn't cast to the TV."}</p>
                )}
                {cast.job?.sleepTimer?.state === "ARMED" && (
                  <p className="text-center text-[12px] text-white/40">
                    {SLEEP_LABEL.ARMED} ·{" "}
                    <button type="button" onClick={() => cast.cancelSleepTimer()} className="underline decoration-white/20 underline-offset-2">
                      Cancel
                    </button>
                  </p>
                )}
                {cast.job?.sleepTimer && (cast.job.sleepTimer.state === "FIRED" || cast.job.sleepTimer.state === "CANCELLED") && (
                  <p className="text-center text-[12px] text-white/40">{SLEEP_LABEL[cast.job.sleepTimer.state]}</p>
                )}
              </>
            )}
            {cast.error && <p className="text-center text-[12px] text-no">{cast.error}</p>}
            <button
              type="button"
              onClick={() => cast.reset()}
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
            {cast.error && <p className="mb-4 text-center text-[12px] text-no">{cast.error}</p>}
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
