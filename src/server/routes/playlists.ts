import type Database from "better-sqlite3";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { DECK_LIMIT_MAX, PLAYLIST_PLAY_ALL_MAX, type CastStartResponse, type PlaylistDTO, type PlaylistSummary } from "../../shared/types.js";
import { assembleMovies } from "../deck/assemble.js";
import {
  createPlaylist,
  deletePlaylist,
  getPlaylist,
  getPlaylistMovieIds,
  getPlaylistSummary,
  listPlaylists,
  renamePlaylist,
  setPlaylistItems,
} from "../db/playlists.js";
import { resolveCastRequest } from "../plex/castJobs.js";

const createPlaylistSchema = z.object({
  name: z.string().trim().min(1).max(60),
});

// Playlists double as room deck sources (§3 "Playlists as picks"), so they
// can hold a full deck's worth of titles. Casting the whole list is capped
// separately (PLAYLIST_PLAY_ALL_MAX) — that's what bounds the PlayQueue URI.
const updatePlaylistSchema = z
  .object({
    name: z.string().trim().min(1).max(60).optional(),
    movieIds: z.array(z.string().min(1)).max(DECK_LIMIT_MAX).optional(),
  })
  .refine((v) => v.name !== undefined || v.movieIds !== undefined, "Nothing to update");

const castBodySchema = z.object({
  deviceId: z.string().min(1).optional(),
});

/**
 * Custom playlists (docs/PROTOCOL.md §7.4): a curated, ordered list of
 * titles, cast together as one Plex PlayQueue and pickable as a room deck
 * source. Global config like
 * `tv_device`, managed over REST like `routes/devices.ts`. Casting reuses
 * the same `resolveCastRequest` (`plex/castJobs.ts`) that backs
 * `POST /api/cast` (§7.3) — just with the playlist's full ordered movie ids
 * instead of a single one.
 */
export function registerPlaylistRoutes(app: FastifyInstance, db: Database.Database): void {
  app.get("/api/playlists", async (): Promise<PlaylistSummary[]> => listPlaylists(db));

  app.get("/api/playlists/:id", async (req, reply): Promise<PlaylistDTO | { error: string }> => {
    const { id } = req.params as { id: string };
    const playlist = getPlaylist(db, id);
    if (!playlist) return reply.code(404).send({ error: "Not found" });
    const movies = assembleMovies(db, getPlaylistMovieIds(db, id));
    return { id: playlist.id, name: playlist.name, movies };
  });

  app.post("/api/playlists", async (req, reply): Promise<PlaylistSummary | { error: string }> => {
    const parsed = createPlaylistSchema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: "Malformed playlist" });
    return createPlaylist(db, parsed.data.name);
  });

  app.patch("/api/playlists/:id", async (req, reply): Promise<PlaylistSummary | { error: string }> => {
    const { id } = req.params as { id: string };
    if (!getPlaylist(db, id)) return reply.code(404).send({ error: "Not found" });
    const parsed = updatePlaylistSchema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: "Malformed update" });
    const { name, movieIds } = parsed.data;
    if (name !== undefined) renamePlaylist(db, id, name);
    if (movieIds !== undefined) setPlaylistItems(db, id, movieIds);
    return getPlaylistSummary(db, id)!;
  });

  app.delete("/api/playlists/:id", async (req, reply) => {
    const { id } = req.params as { id: string };
    deletePlaylist(db, id);
    return reply.code(204).send();
  });

  app.post("/api/playlists/:id/cast", async (req, reply): Promise<CastStartResponse | { error: string }> => {
    const { id } = req.params as { id: string };
    const playlist = getPlaylist(db, id);
    if (!playlist) return reply.code(404).send({ error: "Unknown playlist" });

    const movieIds = getPlaylistMovieIds(db, id);
    if (movieIds.length === 0) return reply.code(400).send({ error: "Playlist is empty" });

    const parsed = castBodySchema.safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: "Malformed cast request" });

    const result = await resolveCastRequest(db, movieIds.slice(0, PLAYLIST_PLAY_ALL_MAX), parsed.data.deviceId);
    switch (result.kind) {
      case "noCandidates":
        return reply.code(409).send({
          error: "No TV is open, and no saved device has an IP to launch Plex on — add one via Manage Devices.",
        });
      case "unreachable":
        return reply.code(409).send({ error: "That TV is no longer reachable." });
      case "needsDevice":
        return reply.send({ needsDevice: true, devices: result.devices });
      case "started":
        return reply.code(202).send(result.status);
    }
  });
}
