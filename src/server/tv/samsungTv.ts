import { Agent } from "undici";

// Samsung's own catalog id for the Plex app — stable across TVs (verified via
// this TV's local REST API), not deployment-specific, so it isn't env config.
const PLEX_APP_ID = "3201512006963";

// How long to wait for the TV's local REST API to respond before giving up.
// Without this, a TV that accepts the TCP connection but never answers wedges
// the whole cast well past CAST_TIMEOUT_MS (playback.ts) — undici's default
// header timeout is far longer than any TV response should ever take.
const LAUNCH_TIMEOUT_MS = 10_000;

/**
 * Launches Plex in the foreground on the given Samsung TV.
 *
 * The WebSocket remote-control API (`ed.apps.launch`) silently no-ops on this
 * TV's firmware — only the local REST API actually launches the app. See
 * docs/PROTOCOL.md §7 for how this was verified against the real device.
 *
 * Uses a fresh, single-use Agent per call rather than a shared/pooled one.
 * A pooled keep-alive connection to this TV works the first time, then fails
 * on the next cast — the TV closes its side of the idle socket between casts
 * (which, for movie night, can be hours or days apart) but undici's pool
 * doesn't find out until it tries to reuse it, so the request dies with a
 * stale-socket error instead of opening a new connection. A single request
 * per TV per cast is cheap enough that there's no reason to pool at all.
 */
export async function launchPlexApp(host: string): Promise<void> {
  const agent = new Agent({
    connect: { rejectUnauthorized: false },
    keepAliveTimeout: 1,
    pipelining: 0,
    headersTimeout: LAUNCH_TIMEOUT_MS,
    bodyTimeout: LAUNCH_TIMEOUT_MS,
  });
  // A manual AbortController (not AbortSignal.timeout) so the bound is driven
  // by an ordinary setTimeout — deterministic under fake timers in tests,
  // rather than a native timer vitest can't fast-forward.
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), LAUNCH_TIMEOUT_MS);
  const url = `https://${host}:8002/api/v2/applications/${PLEX_APP_ID}`;
  try {
    console.log(`[cast] launching Plex on ${host} -> ${url}`);
    const res = await fetch(url, {
      method: "POST",
      dispatcher: agent,
      signal: controller.signal,
    } as RequestInit & { dispatcher: Agent });
    const body = (await res.text()).slice(0, 200);
    console.log(`[cast] TV responded ${res.status} ${res.statusText} ${body}`);
    if (!res.ok) throw new Error(`Samsung TV app launch -> ${res.status} ${res.statusText} ${body}`);
  } catch (e) {
    if (controller.signal.aborted) {
      throw new Error(`TV at ${host} didn't respond — is it on and on the network?`);
    }
    const cause = e instanceof Error ? (e.cause as { code?: string } | undefined) : undefined;
    if (cause?.code === "ECONNREFUSED" || cause?.code === "EHOSTUNREACH") {
      throw new Error(`Couldn't reach the TV at ${host} — is it on and on the network?`);
    }
    throw e;
  } finally {
    clearTimeout(timer);
    await agent.close();
  }
}
