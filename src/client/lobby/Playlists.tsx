import { useEffect, useRef, useState } from "react";
import type { MovieSearchResult, PlaylistDTO, PlaylistSummary } from "../../shared/types";
import { DECK_LIMIT_MAX, PLAYLIST_PLAY_ALL_MAX } from "../../shared/types";
import { CAST_LABEL, SLEEP_LABEL, useCastJob } from "./useCastJob";

type Props = { onClose: () => void };

// Matches ExitControl's confirm window — long enough to read and tap, short
// enough that an armed Delete doesn't linger on screen.
const CONFIRM_REMOVE_TIMEOUT_MS = 4000;

/**
 * Custom playlists (docs/PROTOCOL.md §7.4): list/create/rename/delete plus an
 * item editor, modeled on Devices.tsx's list shell and SearchCast.tsx's
 * debounced title search + cast status UI.
 */
export default function Playlists({ onClose }: Props) {
  const [playlists, setPlaylists] = useState<PlaylistSummary[]>([]);
  const [newName, setNewName] = useState("");
  const [creating, setCreating] = useState(false);
  const [editingId, setEditingId] = useState<string>();
  const [confirmingRemoveId, setConfirmingRemoveId] = useState<string>();
  const confirmTimerRef = useRef<ReturnType<typeof setTimeout>>();

  useEffect(() => () => clearTimeout(confirmTimerRef.current), []);

  async function loadPlaylists() {
    const res = await fetch("/api/playlists");
    if (res.ok) setPlaylists(await res.json());
  }

  useEffect(() => {
    void loadPlaylists();
  }, []);

  async function createPlaylist() {
    const name = newName.trim();
    if (!name) return;
    setCreating(true);
    const res = await fetch("/api/playlists", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name }),
    });
    setCreating(false);
    if (!res.ok) return;
    const summary = (await res.json()) as PlaylistSummary;
    setNewName("");
    await loadPlaylists();
    setEditingId(summary.id);
  }

  // Deleting is permanent (playlist_item cascades), so Remove only arms a
  // confirm — a stray tap on the row's right edge must not wipe a playlist.
  function requestRemove(id: string) {
    clearTimeout(confirmTimerRef.current);
    setConfirmingRemoveId(id);
    confirmTimerRef.current = setTimeout(() => setConfirmingRemoveId(undefined), CONFIRM_REMOVE_TIMEOUT_MS);
  }

  function cancelRemove() {
    clearTimeout(confirmTimerRef.current);
    setConfirmingRemoveId(undefined);
  }

  async function removePlaylist(id: string) {
    cancelRemove();
    await fetch(`/api/playlists/${id}`, { method: "DELETE" });
    await loadPlaylists();
  }

  if (editingId) {
    return (
      <PlaylistEditor
        id={editingId}
        onClose={() => {
          setEditingId(undefined);
          void loadPlaylists();
        }}
      />
    );
  }

  return (
    <div className="fixed inset-0 z-50 flex flex-col bg-ink-950 text-white">
      <div
        className="flex items-center justify-between px-5 pb-4"
        style={{ paddingTop: "max(20px, env(safe-area-inset-top))" }}
      >
        <h2 className="text-lg font-semibold">Playlists</h2>
        <button
          type="button"
          onClick={onClose}
          className="rounded-full bg-ink-800 px-4 py-2 text-sm font-medium text-white/80 ring-1 ring-white/10 transition active:scale-95"
        >
          Done
        </button>
      </div>

      <div className="flex-1 overflow-y-auto px-5 pb-8">
        <div className="mb-5 flex gap-2">
          <input
            type="text"
            value={newName}
            onChange={(e) => setNewName(e.target.value)}
            maxLength={60}
            placeholder="New playlist name…"
            className="min-w-0 flex-1 rounded-[13px] bg-ink-800 px-4 py-3 text-[15px] text-white outline-none ring-1 ring-inset ring-white/10 placeholder:text-white/35 focus:ring-white/30"
          />
          <button
            type="button"
            onClick={createPlaylist}
            disabled={creating || !newName.trim()}
            className="shrink-0 rounded-[13px] bg-white px-5 text-[15px] font-semibold text-ink-950 transition active:scale-[0.98] disabled:opacity-50"
          >
            {creating ? "…" : "Create"}
          </button>
        </div>

        <div className="flex flex-col gap-2">
          {playlists.length === 0 && <p className="text-sm text-white/40">No playlists yet.</p>}
          {playlists.map((p) => {
            const confirming = confirmingRemoveId === p.id;
            return (
              <div key={p.id} className="flex items-center justify-between rounded-xl bg-ink-800 px-4 py-3">
                <button type="button" onClick={() => setEditingId(p.id)} className="min-w-0 flex-1 text-left">
                  <p className="truncate text-sm font-medium">{p.name}</p>
                  {confirming ? (
                    <p className="font-mono text-[10px] tracking-[.1em] text-no">Delete this playlist?</p>
                  ) : (
                    <p className="font-mono text-[10px] tracking-[.1em] text-white/40">
                      {p.itemCount} {p.itemCount === 1 ? "title" : "titles"}
                    </p>
                  )}
                </button>
                {confirming ? (
                  // Cancel takes Remove's spot so an accidental double-tap
                  // lands on Cancel, not Delete.
                  <div className="ml-3 flex shrink-0 items-center gap-2">
                    <button
                      type="button"
                      onClick={() => removePlaylist(p.id)}
                      className="rounded-full bg-no px-4 py-1.5 text-[13px] font-semibold text-white transition active:scale-95"
                    >
                      Delete
                    </button>
                    <button
                      type="button"
                      onClick={cancelRemove}
                      className="rounded-full bg-ink-700 px-4 py-1.5 text-[13px] font-medium text-white/70 transition active:scale-95"
                    >
                      Cancel
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    onClick={() => requestRemove(p.id)}
                    className="ml-3 shrink-0 rounded-full bg-ink-700 px-4 py-1.5 text-[13px] font-medium text-white/70 transition active:scale-95"
                  >
                    Remove
                  </button>
                )}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}

function PlaylistEditor({ id, onClose }: { id: string; onClose: () => void }) {
  const [loaded, setLoaded] = useState(false);
  const [name, setName] = useState("");
  const [movies, setMovies] = useState<MovieSearchResult[]>([]);
  const [saving, setSaving] = useState(false);
  const [dirty, setDirty] = useState(false);

  const [q, setQ] = useState("");
  const [results, setResults] = useState<{ q: string; movies: MovieSearchResult[] }>({ q: "", movies: [] });
  const debounceRef = useRef<ReturnType<typeof setTimeout>>();

  const cast = useCastJob();
  // What the pending cast panel is playing — "whole list", one title, or a surprise pick.
  const [castLabel, setCastLabel] = useState<string>();

  useEffect(() => {
    let cancelled = false;
    fetch(`/api/playlists/${id}`)
      .then((res) => (res.ok ? (res.json() as Promise<PlaylistDTO>) : undefined))
      .then((data) => {
        if (cancelled || !data) return;
        setName(data.name);
        setMovies(
          data.movies.map((m) => ({
            id: m.id,
            title: m.title,
            year: m.year,
            runtime: m.runtime,
            contentRating: m.contentRating,
            posterUrl: m.posterUrl,
          })),
        );
        setLoaded(true);
      });
    return () => {
      cancelled = true;
    };
  }, [id]);

  // Same debounced, out-of-order-safe search as SearchCast.tsx.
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
        .then((found) => setResults({ q: trimmed, movies: found }))
        .catch(() => {});
    }, 200);
    return () => clearTimeout(debounceRef.current);
  }, [q]);

  function addMovie(movie: MovieSearchResult) {
    if (movies.some((m) => m.id === movie.id) || movies.length >= DECK_LIMIT_MAX) return;
    setMovies([...movies, movie]);
    setDirty(true);
  }

  function removeMovie(movieId: string) {
    setMovies(movies.filter((m) => m.id !== movieId));
    setDirty(true);
  }

  function moveMovie(index: number, delta: number) {
    const target = index + delta;
    if (target < 0 || target >= movies.length) return;
    const next = [...movies];
    const tmp = next[index]!;
    next[index] = next[target]!;
    next[target] = tmp;
    setMovies(next);
    setDirty(true);
  }

  async function save() {
    setSaving(true);
    await fetch(`/api/playlists/${id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: name.trim(), movieIds: movies.map((m) => m.id) }),
    });
    setSaving(false);
    setDirty(false);
  }

  function playAll() {
    setCastLabel(name.trim() || "Playlist");
    void cast.start(`/api/playlists/${id}/cast`, {});
  }

  // Single-title casts reuse POST /api/cast (§7.3), which validates the id
  // against the library server-side — no playlist-specific endpoint needed.
  function playMovie(movie: MovieSearchResult, surprise = false) {
    setCastLabel(surprise ? `Surprise: ${movie.title}` : movie.title);
    void cast.start("/api/cast", { movieId: movie.id });
  }

  function surpriseMe() {
    const pick = movies[Math.floor(Math.random() * movies.length)];
    if (pick) playMovie(pick, true);
  }

  const visibleResults =
    results.q === q.trim() ? results.movies.filter((m) => !movies.some((existing) => existing.id === m.id)) : [];

  if (!loaded) {
    return <div className="fixed inset-0 z-50 flex items-center justify-center bg-ink-950 text-white/50">Loading…</div>;
  }

  return (
    <div className="fixed inset-0 z-50 flex flex-col bg-ink-950 text-white">
      <div
        className="flex items-center justify-between gap-3 px-5 pb-4"
        style={{ paddingTop: "max(20px, env(safe-area-inset-top))" }}
      >
        <input
          type="text"
          value={name}
          onChange={(e) => {
            setName(e.target.value);
            setDirty(true);
          }}
          maxLength={60}
          className="min-w-0 flex-1 rounded-lg bg-transparent px-2 py-1 text-lg font-semibold text-white outline-none ring-1 ring-transparent focus:bg-ink-800 focus:ring-white/10"
        />
        <button
          type="button"
          onClick={onClose}
          className="shrink-0 rounded-full bg-ink-800 px-4 py-2 text-sm font-medium text-white/80 ring-1 ring-white/10 transition active:scale-95"
        >
          Done
        </button>
      </div>

      <div className="flex-1 overflow-y-auto px-5 pb-8">
        {cast.pending ? (
          <div className="flex flex-col items-center gap-4 pt-10">
            {castLabel && <p className="text-center font-mono text-[11px] tracking-[.12em] text-white/50">{castLabel}</p>}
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
              Back to playlist
            </button>
          </div>
        ) : (
          <>
            <button
              type="button"
              onClick={save}
              disabled={!dirty || saving || !name.trim()}
              className="mb-2 w-full rounded-[13px] bg-white py-3 text-[15px] font-semibold text-ink-950 transition active:scale-[0.98] disabled:opacity-50"
            >
              {saving ? "Saving…" : dirty ? "Save changes" : "Saved"}
            </button>
            <div className="mb-2 flex gap-2">
              <button
                type="button"
                onClick={surpriseMe}
                disabled={movies.length === 0}
                className="flex-1 rounded-[13px] bg-yes py-3 text-[15px] font-semibold text-ink-950 transition active:scale-[0.98] disabled:opacity-50"
              >
                Surprise me
              </button>
              <button
                type="button"
                onClick={playAll}
                disabled={movies.length === 0}
                className="flex-1 rounded-[13px] bg-ink-800 py-3 text-[15px] font-semibold text-white ring-1 ring-inset ring-white/10 transition active:scale-[0.98] disabled:opacity-50"
              >
                Play all
              </button>
            </div>
            <p className="mb-5 text-[12px] leading-[1.45] text-white/40">
              {movies.length > PLAYLIST_PLAY_ALL_MAX
                ? `Play all queues the first ${PLAYLIST_PLAY_ALL_MAX} titles. `
                : ""}
              This playlist also shows up as a pick next to genres when you start a room.
            </p>

            <p className="mb-2 font-mono text-[10px] tracking-[.18em] text-white/40">
              {movies.length} {movies.length === 1 ? "TITLE" : "TITLES"} · IN PLAY ORDER
            </p>
            <div className="mb-6 flex flex-col gap-2">
              {movies.length === 0 && <p className="text-sm text-white/40">No titles yet — search below to add some.</p>}
              {movies.map((m, i) => (
                <div key={m.id} className="flex items-center gap-3 rounded-xl bg-ink-800 px-3 py-2.5">
                  <img src={m.posterUrl} alt="" loading="lazy" className="h-16 w-11 shrink-0 rounded-md bg-ink-700 object-cover" />
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm font-medium">{m.title}</p>
                    <p className="font-mono text-[10px] tracking-[.1em] text-white/40">{m.year || null}</p>
                  </div>
                  <div className="flex shrink-0 flex-col gap-1">
                    <button
                      type="button"
                      onClick={() => moveMovie(i, -1)}
                      disabled={i === 0}
                      className="rounded-full bg-ink-700 px-2 py-0.5 text-xs text-white/70 disabled:opacity-30"
                    >
                      ▲
                    </button>
                    <button
                      type="button"
                      onClick={() => moveMovie(i, 1)}
                      disabled={i === movies.length - 1}
                      className="rounded-full bg-ink-700 px-2 py-0.5 text-xs text-white/70 disabled:opacity-30"
                    >
                      ▼
                    </button>
                  </div>
                  <button
                    type="button"
                    onClick={() => playMovie(m)}
                    aria-label={`Play ${m.title} on TV`}
                    className="shrink-0 rounded-full bg-yes/90 px-3 py-1.5 text-[13px] font-semibold text-ink-950 transition active:scale-95"
                  >
                    ▶
                  </button>
                  <button
                    type="button"
                    onClick={() => removeMovie(m.id)}
                    className="shrink-0 rounded-full bg-ink-700 px-3 py-1.5 text-[13px] font-medium text-white/70 transition active:scale-95"
                  >
                    Remove
                  </button>
                </div>
              ))}
            </div>

            <p className="mb-2 font-mono text-[10px] tracking-[.18em] text-white/40">ADD TITLES</p>
            <input
              type="text"
              value={q}
              onChange={(e) => setQ(e.target.value)}
              placeholder="Search titles…"
              className="mb-4 w-full rounded-[13px] bg-ink-800 px-4 py-3 text-[15px] text-white outline-none ring-1 ring-inset ring-white/10 placeholder:text-white/35 focus:ring-white/30"
            />
            <div className="flex flex-col gap-2">
              {visibleResults.map((m) => (
                <button
                  key={m.id}
                  type="button"
                  onClick={() => addMovie(m)}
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
              {q.trim().length >= 2 && visibleResults.length === 0 && (
                <p className="mt-2 text-center text-sm text-white/40">No matches.</p>
              )}
            </div>
          </>
        )}
      </div>
    </div>
  );
}
