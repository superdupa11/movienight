// One-off probe for the Samsung TV launch endpoint, run in isolation from the
// rest of the cast pipeline (no PMS, no Room, no polling) so a launch failure
// can be told apart from "launched but never registered with Plex" — see
// docs/PROTOCOL.md §7. Run with the TV on and Plex already closed:
//
//   npx tsx scripts/probeTvLaunch.ts <tv-ip>
import { launchPlexApp } from "../src/server/tv/samsungTv.js";

const host = process.argv[2];
if (!host) {
  console.error("usage: npx tsx scripts/probeTvLaunch.ts <tv-ip>");
  process.exit(1);
}

try {
  await launchPlexApp(host);
  console.log(`Launch request to ${host} succeeded.`);
} catch (e) {
  console.error(`Launch request to ${host} failed:`, e instanceof Error ? e.message : e);
  process.exit(1);
}
