import type Database from "better-sqlite3";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { CastStartResponse } from "../../shared/types.js";
import { getMovieRows } from "../db/movies.js";
import { cancelCastSleepTimer, getCast, startCast } from "../plex/castJobs.js";
import { listCastCandidates, type CastCandidate } from "../plex/castTarget.js";

const castBodySchema = z.object({
  movieId: z.string().min(1),
  deviceId: z.string().min(1).optional(),
});

/**
 * Room-independent search-and-cast (docs/PROTOCOL.md §7.3): cast a title
 * found via `/api/library/search` straight to a saved Plex device, without a
 * room. Reuses the §7.1 targeting/casting code verbatim (`plex/castTarget.ts`)
 * — only `movieId` ever reaches `castToCandidate`, and only once it's been
 * looked up in our own `movies` table (invariant #2: never cast a raw
 * client-supplied Plex key).
 */
export function registerCastRoutes(app: FastifyInstance, db: Database.Database): void {
  app.post("/api/cast", async (req, reply): Promise<CastStartResponse | { error: string }> => {
    const parsed = castBodySchema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: "Malformed cast request" });
    const { movieId, deviceId } = parsed.data;

    const [row] = getMovieRows(db, [movieId]);
    if (!row) return reply.code(404).send({ error: "Unknown movie" });

    const candidates = await listCastCandidates(db);
    if (candidates.length === 0) {
      return reply.code(409).send({
        error: "No TV is open, and no saved device has an IP to launch Plex on — add one via Manage Devices.",
      });
    }

    let target: CastCandidate;
    if (deviceId) {
      const found = candidates.find((c) => c.id === deviceId);
      if (!found) return reply.code(409).send({ error: "That TV is no longer reachable." });
      target = found;
    } else if (candidates.length === 1) {
      target = candidates[0]!;
    } else {
      return reply.send({ needsDevice: true, devices: candidates });
    }

    const castId = startCast(db, movieId, target);
    return reply.code(202).send(getCast(castId));
  });

  app.get("/api/cast/:castId", async (req, reply) => {
    const { castId } = req.params as { castId: string };
    const status = getCast(castId);
    if (!status) return reply.code(404).send({ error: "Unknown cast" });
    return status;
  });

  app.delete("/api/cast/:castId/sleep-timer", async (req, reply) => {
    const { castId } = req.params as { castId: string };
    cancelCastSleepTimer(castId);
    return reply.code(204).send();
  });
}
