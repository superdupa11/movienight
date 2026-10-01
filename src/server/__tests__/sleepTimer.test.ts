import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { addDevice, updateDevice } from "../db/devices.js";
import { armSleepTimer, cancelSleepTimer } from "../tv/sleepTimer.js";
import { createTestDb, seedMovie } from "./testDb.js";

vi.mock("../tv/samsungRemote.js", () => ({
  sendKey: vi.fn(async () => ({ ok: true, token: null })),
}));
const { sendKey } = await import("../tv/samsungRemote.js");

const MACHINE_ID = "tv-machine-id";
const MIN = 60_000;

type Session = { sessionKey: string; viewOffset: number; state: string; machineId?: string };
let sessions: Session[] = [];
let armedDeviceId: string | undefined;

function stubSessions() {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () =>
      new Response(
        JSON.stringify({
          MediaContainer: {
            Metadata: sessions.map((s) => ({
              sessionKey: s.sessionKey,
              viewOffset: s.viewOffset,
              Player: { machineIdentifier: s.machineId ?? MACHINE_ID, state: s.state },
            })),
          },
        }),
        { status: 200 },
      ),
    ),
  );
}

function setup(runtimeMinutes: number) {
  const db = createTestDb();
  const saved = addDevice(db, "Living Room TV", MACHINE_ID, "Plex for Samsung");
  updateDevice(db, saved.id, { ipAddress: "10.0.0.50" });
  const device = { id: saved.id, plexMachineIdentifier: MACHINE_ID, ipAddress: "10.0.0.50" };
  armedDeviceId = saved.id;
  const arm = (minutes: number) => {
    const movieId = seedMovie(db, { runtime: minutes });
    const onStatus = vi.fn();
    armSleepTimer(db, device, [movieId], onStatus);
    return onStatus;
  };
  return { onStatus: arm(runtimeMinutes), device, arm };
}

describe("armSleepTimer", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    sessions = [];
    stubSessions();
    vi.mocked(sendKey).mockClear();
  });

  afterEach(() => {
    if (armedDeviceId) cancelSleepTimer(armedDeviceId);
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("doesn't check Plex before the expected end, then fires once nothing is live", async () => {
    const { onStatus } = setup(100);
    expect(onStatus).toHaveBeenLastCalledWith({ state: "ARMED" });

    await vi.advanceTimersByTimeAsync(99 * MIN);
    expect(fetch).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1 * MIN); // expected end: first miss
    expect(sendKey).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1 * MIN); // confirmation miss
    expect(sendKey).toHaveBeenCalledWith("10.0.0.50", "KEY_POWER", null);
    expect(onStatus).toHaveBeenLastCalledWith({ state: "FIRED" });
  });

  it("keeps waiting in 5-minute steps while the movie is paused past its expected end", async () => {
    const { onStatus } = setup(100);
    sessions = [{ sessionKey: "1", viewOffset: 50 * MIN, state: "paused" }];

    await vi.advanceTimersByTimeAsync(100 * MIN + 30 * MIN);
    expect(sendKey).not.toHaveBeenCalled();

    sessions = [];
    await vi.advanceTimersByTimeAsync(5 * MIN + 1 * MIN);
    expect(onStatus).toHaveBeenLastCalledWith({ state: "FIRED" });
  });

  it("treats a session whose position stopped moving as gone (stale session left behind by a replaced title)", async () => {
    const { onStatus } = setup(100);
    sessions = [{ sessionKey: "ghost", viewOffset: 12 * MIN, state: "playing" }];

    await vi.advanceTimersByTimeAsync(100 * MIN); // first sight: assumed live
    expect(sendKey).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(5 * MIN); // offset unchanged: miss
    await vi.advanceTimersByTimeAsync(1 * MIN); // still unchanged: fire
    expect(onStatus).toHaveBeenLastCalledWith({ state: "FIRED" });
  });

  it("keeps waiting while a playing session's position advances", async () => {
    setup(100);
    let offset = 0;
    sessions = [{ sessionKey: "1", viewOffset: offset, state: "playing" }];
    for (let i = 0; i < 6; i++) {
      await vi.advanceTimersByTimeAsync(i === 0 ? 100 * MIN : 5 * MIN);
      offset += 5 * MIN;
      sessions = [{ sessionKey: "1", viewOffset: offset, state: "playing" }];
    }
    expect(sendKey).not.toHaveBeenCalled();
  });

  it("rides out a single blip without firing", async () => {
    setup(100);
    await vi.advanceTimersByTimeAsync(100 * MIN); // miss
    sessions = [{ sessionKey: "2", viewOffset: 0, state: "playing" }];
    await vi.advanceTimersByTimeAsync(1 * MIN); // back again
    expect(sendKey).not.toHaveBeenCalled();
  });

  it("re-arming for a new cast supersedes the old timer and uses the new runtime", async () => {
    const { onStatus: first, arm } = setup(100);
    await vi.advanceTimersByTimeAsync(10 * MIN);
    const second = arm(30);
    expect(first).toHaveBeenLastCalledWith({ state: "CANCELLED" });

    await vi.advanceTimersByTimeAsync(31 * MIN);
    expect(second).toHaveBeenLastCalledWith({ state: "FIRED" });
    expect(sendKey).toHaveBeenCalledTimes(1);
  });

  it("ignores sessions on other devices", async () => {
    const { onStatus } = setup(100);
    sessions = [{ sessionKey: "1", viewOffset: 0, state: "paused", machineId: "other-tv" }];
    await vi.advanceTimersByTimeAsync(101 * MIN);
    expect(onStatus).toHaveBeenLastCalledWith({ state: "FIRED" });
  });
});
