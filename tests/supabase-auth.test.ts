import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readControlDb, resolveSupabaseLicense } from "../src/engine/control-store";

describe("resolveSupabaseLicense", () => {
  let dbPath = "";
  beforeEach(async () => {
    dbPath = path.join(await fs.mkdtemp(path.join(os.tmpdir(), "sb-auth-")), "db.json");
    process.env.SUPABASE_URL = "https://proj.supabase.co/";
    process.env.SUPABASE_ANON_KEY = "anon";
  });
  afterEach(() => vi.unstubAllGlobals());

  const stubUser = (status: number, user: object) =>
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(user), { status })));

  it("creates a starter account on first Google sign-in, reuses it after", async () => {
    stubUser(200, { email: "New@Creator.com", email_confirmed_at: "2026-01-01", app_metadata: { providers: ["google"] }, user_metadata: { full_name: "New Creator" } });
    const key = await resolveSupabaseLicense("tok", dbPath);
    expect(key).toMatch(/^APPDICE-/);
    expect(vi.mocked(fetch).mock.calls[0][0]).toBe("https://proj.supabase.co/auth/v1/user");

    const again = await resolveSupabaseLicense("tok", dbPath);
    expect(again).toBe(key);
    const db = await readControlDb(dbPath);
    expect(db.users).toHaveLength(1);
    expect(db.users[0]).toMatchObject({ email: "new@creator.com", name: "New Creator", plan: "starter" });
  });

  it("rejects bad tokens, unconfirmed emails and non-Google accounts", async () => {
    stubUser(401, { msg: "invalid JWT" });
    expect(await resolveSupabaseLicense("bad", dbPath)).toBeNull();
    stubUser(200, { email: "x@y.com", email_confirmed_at: null, app_metadata: { providers: ["google"] } });
    expect(await resolveSupabaseLicense("tok", dbPath)).toBeNull();
    stubUser(200, { email: "x@y.com", email_confirmed_at: "2026-01-01", app_metadata: { providers: ["email"] } });
    expect(await resolveSupabaseLicense("tok", dbPath)).toBeNull();
    expect((await readControlDb(dbPath)).users).toHaveLength(0);
  });
});
