import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { config } from "../config.js";
import { castToTv } from "../plex/playback.js";
import { launchPlexApp } from "../tv/samsungTv.js";

const MACHINE_ID = "tv-machine-id";
const IP = "10.0.0.50";

function jsonResponse(body: unknown, status = 200, statusText = "OK"): Response {
  return new Response(JSON.stringify(body), { status, statusText });
}

function textResponse(body: string, status: number, statusText: string): Response {
  return new Response(body, { status, statusText });
}

function isLaunchUrl(url: string): boolean {
  return url.includes(":8002/api/v2/applications/");
}

function pathOf(url: string): string {
  return new URL(url).pathname;
}

function toUrlString(input: unknown): string {
  return typeof input === "string" ? input : (input as URL).toString();
}

const CLIENTS_RESPONSE = (entries: { id: string; name: string; canPlay: boolean }[]) =>
  jsonResponse({
    MediaContainer: {
      Server: entries.map((e) => ({
        machineIdentifier: e.id,
        name: e.name,
        product: "Plex for Samsung",
        protocolCapabilities: e.canPlay ? "playback,timeline" : "timeline",
      })),
    },
  });

// Enough to satisfy playOnDevice's full request chain (identity, delegation
// token, playQueue, playMedia) once a matching client is found.
function stubPlayOnDeviceEndpoints(pathname: string): Response | undefined {
  if (pathname === "/identity") return jsonResponse({ MediaContainer: { machineIdentifier: "pms-id" } });
  if (pathname === "/security/token") return jsonResponse({ MediaContainer: { token: "delegation-token" } });
  if (pathname === "/playQueues") return jsonResponse({ MediaContainer: { playQueueID: 42 } });
  if (pathname === "/player/playback/playMedia") return textResponse("", 200, "OK");
  return undefined;
}

describe("castToTv", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("a listPlayers rejection mid-poll does not reject castToTv and still reaches a terminal onStatus", async () => {
    let clientsCalls = 0;
    const fetchStub = vi.fn(async (input: unknown) => {
      const url = toUrlString(input);
      if (isLaunchUrl(url)) return textResponse("", 200, "OK");
      const pathname = pathOf(url);
      if (pathname === "/clients") {
        clientsCalls++;
        if (clientsCalls === 1) throw new Error("network blip");
        return CLIENTS_RESPONSE([{ id: MACHINE_ID, name: "Living Room", canPlay: true }]);
      }
      return stubPlayOnDeviceEndpoints(pathname) ?? textResponse("not found", 404, "Not Found");
    });
    vi.stubGlobal("fetch", fetchStub);

    const onStatus = vi.fn();
    const promise = castToTv(MACHINE_ID, IP, ["12345"], onStatus);
    await vi.advanceTimersByTimeAsync(6_000);
    await expect(promise).resolves.toBeUndefined();

    expect(clientsCalls).toBeGreaterThanOrEqual(2);
    expect(onStatus).toHaveBeenLastCalledWith({ state: "PLAYING" });
  });

  it("a client appearing after the 15s grace produces LAUNCHING -> WAITING_FOR_SIGNIN -> PLAYING in order", async () => {
    const testStart = Date.now();
    const fetchStub = vi.fn(async (input: unknown) => {
      const url = toUrlString(input);
      if (isLaunchUrl(url)) return textResponse("", 200, "OK");
      const pathname = pathOf(url);
      if (pathname === "/clients") {
        // Deliberately not aligned to a 2s poll tick boundary, so there's a
        // tick where the client is still missing *and* the 15s grace has
        // already elapsed — the case that should surface WAITING_FOR_SIGNIN.
        const registered = Date.now() - testStart >= 17_000;
        return CLIENTS_RESPONSE(registered ? [{ id: MACHINE_ID, name: "Living Room", canPlay: true }] : []);
      }
      return stubPlayOnDeviceEndpoints(pathname) ?? textResponse("not found", 404, "Not Found");
    });
    vi.stubGlobal("fetch", fetchStub);

    const onStatus = vi.fn();
    const promise = castToTv(MACHINE_ID, IP, ["12345"], onStatus);
    await vi.advanceTimersByTimeAsync(20_000);
    await promise;

    const seen = new Set<string>();
    const order: string[] = [];
    for (const call of onStatus.mock.calls) {
      const state = (call[0] as { state: string }).state;
      if (!seen.has(state)) {
        seen.add(state);
        order.push(state);
      }
    }
    expect(order).toEqual(["LAUNCHING", "WAITING_FOR_SIGNIN", "PLAYING"]);
  });

  it("a machineIdentifier that never appears ends in ERROR within CAST_TIMEOUT_MS, counting launch time", async () => {
    const LAUNCH_DELAY_MS = 20_000;
    const fetchStub = vi.fn(async (input: unknown) => {
      const url = toUrlString(input);
      if (isLaunchUrl(url)) {
        await new Promise((resolve) => setTimeout(resolve, LAUNCH_DELAY_MS));
        return textResponse("", 200, "OK");
      }
      const pathname = pathOf(url);
      if (pathname === "/clients") return CLIENTS_RESPONSE([]);
      return stubPlayOnDeviceEndpoints(pathname) ?? textResponse("not found", 404, "Not Found");
    });
    vi.stubGlobal("fetch", fetchStub);

    const onStatus = vi.fn();
    const promise = castToTv(MACHINE_ID, IP, ["12345"], onStatus);

    // Just under the combined (launch + poll) deadline — must not be ERROR yet.
    await vi.advanceTimersByTimeAsync(119_500);
    expect(onStatus).not.toHaveBeenCalledWith(expect.objectContaining({ state: "ERROR" }));

    // Past the combined deadline — must now be ERROR (not another ~20s later,
    // which is what the bug looked like when launch time didn't count).
    await vi.advanceTimersByTimeAsync(2_500);
    await promise;
    expect(onStatus).toHaveBeenLastCalledWith(
      expect.objectContaining({ state: "ERROR", message: expect.stringContaining("never appeared") }),
    );
  });

  it("a launch failure emits exactly one ERROR and never fetches /clients", async () => {
    const clients = vi.fn();
    const fetchStub = vi.fn(async (input: unknown) => {
      const url = toUrlString(input);
      if (isLaunchUrl(url)) throw new Error("connection refused");
      const pathname = pathOf(url);
      if (pathname === "/clients") {
        clients();
        return CLIENTS_RESPONSE([]);
      }
      return textResponse("not found", 404, "Not Found");
    });
    vi.stubGlobal("fetch", fetchStub);

    const onStatus = vi.fn();
    await castToTv(MACHINE_ID, IP, ["12345"], onStatus);

    expect(clients).not.toHaveBeenCalled();
    const errorCalls = onStatus.mock.calls.filter((c) => (c[0] as { state: string }).state === "ERROR");
    expect(errorCalls).toHaveLength(1);
    expect(errorCalls[0]?.[0]).toEqual({ state: "ERROR", message: "couldn't reach the TV to launch Plex" });
  });

  it("launchPlexApp against a fetch that never resolves rejects within ~10s with the TV-didn't-respond message, not undici's default", async () => {
    const fetchStub = vi.fn((_input: unknown, init?: RequestInit) => {
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          const err = new Error("aborted");
          err.name = "AbortError";
          reject(err);
        });
      });
    });
    vi.stubGlobal("fetch", fetchStub);

    const promise = launchPlexApp(IP);
    const assertion = expect(promise).rejects.toThrow(/didn't respond/);
    await vi.advanceTimersByTimeAsync(10_000);
    await assertion;
  });

  it("launchPlexApp on a non-OK TV response logs and throws with the TV's response body included", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const fetchStub = vi.fn(async () => textResponse("app catalog id not installed", 404, "Not Found"));
    vi.stubGlobal("fetch", fetchStub);

    await expect(launchPlexApp(IP)).rejects.toThrow(/404.*app catalog id not installed/);
    const logged = logSpy.mock.calls.flat().join("\n");
    expect(logged).toContain("404 Not Found app catalog id not installed");
  });

  it("logs [cast] lines with the TV's status/body and never logs the Plex token", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    const fetchStub = vi.fn(async (input: unknown) => {
      const url = toUrlString(input);
      if (isLaunchUrl(url)) return textResponse("launch-ok-body", 200, "OK");
      const pathname = pathOf(url);
      if (pathname === "/clients") return CLIENTS_RESPONSE([{ id: MACHINE_ID, name: "Living Room", canPlay: true }]);
      return stubPlayOnDeviceEndpoints(pathname) ?? textResponse("not found", 404, "Not Found");
    });
    vi.stubGlobal("fetch", fetchStub);

    const onStatus = vi.fn();
    const promise = castToTv(MACHINE_ID, IP, ["12345"], onStatus);
    await vi.advanceTimersByTimeAsync(2_000);
    await promise;

    const allArgs = [...logSpy.mock.calls, ...errorSpy.mock.calls, ...warnSpy.mock.calls]
      .flat()
      .map((a) => (typeof a === "string" ? a : JSON.stringify(a)));
    const joined = allArgs.join("\n");

    expect(joined).toContain("200 OK launch-ok-body");
    expect(allArgs.some((a) => a.startsWith("[cast]"))).toBe(true);
    expect(joined).not.toContain(config.plex.token);
  });

  it("casting an ordered list joins ratingKeys into one playQueue URI and warns if the reported size is short", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    let playQueueUri = "";
    const fetchStub = vi.fn(async (input: unknown) => {
      const url = toUrlString(input);
      if (isLaunchUrl(url)) return textResponse("", 200, "OK");
      const pathname = pathOf(url);
      if (pathname === "/clients") return CLIENTS_RESPONSE([{ id: MACHINE_ID, name: "Living Room", canPlay: true }]);
      if (pathname === "/identity") return jsonResponse({ MediaContainer: { machineIdentifier: "pms-id" } });
      if (pathname === "/security/token") return jsonResponse({ MediaContainer: { token: "delegation-token" } });
      if (pathname === "/playQueues") {
        playQueueUri = new URL(url).searchParams.get("uri") ?? "";
        return jsonResponse({ MediaContainer: { playQueueID: 42, size: 1 } });
      }
      if (pathname === "/player/playback/playMedia") return textResponse("", 200, "OK");
      return textResponse("not found", 404, "Not Found");
    });
    vi.stubGlobal("fetch", fetchStub);

    const onStatus = vi.fn();
    const promise = castToTv(MACHINE_ID, IP, ["111", "222", "333"], onStatus);
    await vi.advanceTimersByTimeAsync(2_000);
    await promise;

    expect(playQueueUri).toContain("/library/metadata/111,222,333");
    expect(onStatus).toHaveBeenLastCalledWith({ state: "PLAYING" });
    const warned = warnSpy.mock.calls.flat().join("\n");
    expect(warned).toContain("expected 3");
  });
});
