import { describe, expect, it } from "vitest";
import { createTestDb } from "./testDb.js";

describe("createTestDb", () => {
  it("applies every migration, not just 001_init", () => {
    const db = createTestDb();
    const columns = (db.pragma("table_info(tv_device)") as { name: string }[]).map((c) => c.name);
    expect(columns).toContain("ip_address");
    expect(columns).toContain("remote_token");
  });
});
