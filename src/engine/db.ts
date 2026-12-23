import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { Pool } from "pg";
import type {
  AppVersionPolicy,
  ControlActivityEvent,
  ControlDatabase,
  ControlledUserAccount,
} from "./control-store";
import type { UserBlueprintRecord } from "./blueprint-store";

export interface ReelHistoryRecord {
  id: string;
  userId: string;
  userEmail: string;
  licenseKey: string;
  recipeId: string;
  templateName: string;
  brandName: string;
  hook: string;
  cta: string;
  outputPath: string;
  status: "COMPLETED" | "FAILED";
  durationSec: number;
  renderMs: number;
  errorMessage?: string;
  createdAt: string;
}

const HISTORY_FALLBACK_PATH = path.resolve(
  process.cwd(),
  "storage",
  "reel-history.json"
);

const globalForPg = globalThis as unknown as {
  __reelPgPool?: Pool;
  __reelPgSchemaReady?: Promise<void>;
};

export function hasPostgres(): boolean {
  return Boolean(process.env.DATABASE_URL && process.env.DATABASE_URL.trim());
}

function getPool(): Pool {
  if (!globalForPg.__reelPgPool) {
    globalForPg.__reelPgPool = new Pool({
      connectionString: process.env.DATABASE_URL,
      ssl:
        process.env.DATABASE_URL?.includes("localhost") ||
        process.env.DATABASE_URL?.includes("127.0.0.1")
          ? false
          : { rejectUnauthorized: false },
    });
  }
  return globalForPg.__reelPgPool;
}

export async function ensurePgSchema(): Promise<void> {
  if (!hasPostgres()) return;
  if (!globalForPg.__reelPgSchemaReady) {
    globalForPg.__reelPgSchemaReady = (async () => {
      const pool = getPool();
      await pool.query(`
        CREATE TABLE IF NOT EXISTS app_settings (
          key TEXT PRIMARY KEY,
          value JSONB NOT NULL,
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );

        CREATE TABLE IF NOT EXISTS users (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          email TEXT NOT NULL UNIQUE,
          license_key TEXT NOT NULL UNIQUE,
          password_hash TEXT,
          status TEXT NOT NULL DEFAULT 'ACTIVE',
          plan TEXT NOT NULL DEFAULT 'pro',
          monthly_limit INTEGER NOT NULL DEFAULT 100,
          used_this_month INTEGER NOT NULL DEFAULT 0,
          max_devices INTEGER NOT NULL DEFAULT 2,
          devices JSONB NOT NULL DEFAULT '[]'::jsonb,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );

        CREATE TABLE IF NOT EXISTS templates (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          vibe_id TEXT NOT NULL,
          tagline TEXT NOT NULL,
          target_sec REAL NOT NULL,
          bpm INTEGER,
          cut_count INTEGER,
          preview_url TEXT NOT NULL,
          recipe JSONB NOT NULL,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );

        CREATE TABLE IF NOT EXISTS reel_history (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL,
          user_email TEXT NOT NULL,
          license_key TEXT NOT NULL,
          recipe_id TEXT NOT NULL,
          template_name TEXT NOT NULL,
          brand_name TEXT NOT NULL DEFAULT '',
          hook TEXT NOT NULL DEFAULT '',
          cta TEXT NOT NULL DEFAULT '',
          output_path TEXT NOT NULL DEFAULT '',
          status TEXT NOT NULL,
          duration_sec REAL NOT NULL DEFAULT 0,
          render_ms INTEGER NOT NULL DEFAULT 0,
          error_message TEXT,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );

        CREATE TABLE IF NOT EXISTS activity_logs (
          id TEXT PRIMARY KEY,
          ts TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          user_id TEXT NOT NULL,
          email TEXT NOT NULL,
          device_id TEXT NOT NULL,
          app_version TEXT NOT NULL,
          action TEXT NOT NULL,
          recipe_id TEXT,
          clip_count INTEGER,
          duration_sec REAL,
          render_ms INTEGER,
          detail TEXT NOT NULL
        );
      `);
    })();
  }
  await globalForPg.__reelPgSchemaReady;
}

export async function pgReadControlDb(
  defaultPolicy: AppVersionPolicy
): Promise<ControlDatabase> {
  await ensurePgSchema();
  const pool = getPool();

  const [settingsRes, usersRes, actsRes] = await Promise.all([
    pool.query("SELECT value FROM app_settings WHERE key = 'version_policy'"),
    pool.query("SELECT * FROM users ORDER BY created_at DESC"),
    pool.query("SELECT * FROM activity_logs ORDER BY ts DESC LIMIT 500"),
  ]);

  const versionPolicy: AppVersionPolicy =
    settingsRes.rows[0]?.value ?? defaultPolicy;

  const users: ControlledUserAccount[] = usersRes.rows.map((r) => ({
    id: r.id,
    name: r.name,
    email: r.email,
    licenseKey: r.license_key,
    passwordHash: r.password_hash ?? undefined,
    status: r.status,
    plan: r.plan,
    monthlyLimit: Number(r.monthly_limit),
    usedThisMonth: Number(r.used_this_month),
    maxDevices: Number(r.max_devices),
    devices: Array.isArray(r.devices) ? r.devices : [],
    createdAt: new Date(r.created_at).toISOString(),
    updatedAt: new Date(r.updated_at).toISOString(),
  }));

  const activities: ControlActivityEvent[] = actsRes.rows.map((r) => ({
    id: r.id,
    ts: new Date(r.ts).toISOString(),
    userId: r.user_id,
    email: r.email,
    deviceId: r.device_id,
    appVersion: r.app_version,
    action: r.action,
    recipeId: r.recipe_id ?? undefined,
    clipCount: r.clip_count ?? undefined,
    durationSec: r.duration_sec ?? undefined,
    renderMs: r.render_ms ?? undefined,
    detail: r.detail,
  }));

  return { versionPolicy, users, activities };
}

export async function pgWriteControlDb(db: ControlDatabase): Promise<void> {
  await ensurePgSchema();
  const pool = getPool();
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(
      `INSERT INTO app_settings (key, value, updated_at)
       VALUES ('version_policy', $1::jsonb, NOW())
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
      [JSON.stringify(db.versionPolicy)]
    );

    for (const u of db.users) {
      await client.query(
        `INSERT INTO users (id, name, email, license_key, password_hash, status, plan, monthly_limit, used_this_month, max_devices, devices, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb, $12, $13)
         ON CONFLICT (id) DO UPDATE SET
           name = EXCLUDED.name,
           email = EXCLUDED.email,
           license_key = EXCLUDED.license_key,
           password_hash = EXCLUDED.password_hash,
           status = EXCLUDED.status,
           plan = EXCLUDED.plan,
           monthly_limit = EXCLUDED.monthly_limit,
           used_this_month = EXCLUDED.used_this_month,
           max_devices = EXCLUDED.max_devices,
           devices = EXCLUDED.devices,
           updated_at = EXCLUDED.updated_at`,
        [
          u.id,
          u.name,
          u.email,
          u.licenseKey,
          u.passwordHash ?? null,
          u.status,
          u.plan,
          u.monthlyLimit,
          u.usedThisMonth,
          u.maxDevices,
          JSON.stringify(u.devices ?? []),
          u.createdAt,
          u.updatedAt,
        ]
      );
    }

    for (const a of db.activities.slice(0, 100)) {
      await client.query(
        `INSERT INTO activity_logs (id, ts, user_id, email, device_id, app_version, action, recipe_id, clip_count, duration_sec, render_ms, detail)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
         ON CONFLICT (id) DO NOTHING`,
        [
          a.id,
          a.ts,
          a.userId,
          a.email,
          a.deviceId,
          a.appVersion,
          a.action,
          a.recipeId ?? null,
          a.clipCount ?? null,
          a.durationSec ?? null,
          a.renderMs ?? null,
          a.detail,
        ]
      );
    }

    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

export async function pgListTemplates(): Promise<UserBlueprintRecord[]> {
  await ensurePgSchema();
  const pool = getPool();
  const res = await pool.query("SELECT * FROM templates ORDER BY created_at DESC");
  return res.rows.map((r) => ({
    id: r.id,
    name: r.name,
    vibeId: r.vibe_id,
    tagline: r.tagline,
    targetSec: Number(r.target_sec),
    bpm: r.bpm ?? undefined,
    cutCount: r.cut_count ?? undefined,
    createdAt: new Date(r.created_at).toISOString(),
    previewUrl: r.preview_url,
    recipe: r.recipe,
  }));
}

export async function pgUpsertTemplate(record: UserBlueprintRecord): Promise<void> {
  await ensurePgSchema();
  const pool = getPool();
  await pool.query(
    `INSERT INTO templates (id, name, vibe_id, tagline, target_sec, bpm, cut_count, preview_url, recipe, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, NOW())
     ON CONFLICT (id) DO UPDATE SET
       name = EXCLUDED.name,
       vibe_id = EXCLUDED.vibe_id,
       tagline = EXCLUDED.tagline,
       target_sec = EXCLUDED.target_sec,
       bpm = EXCLUDED.bpm,
       cut_count = EXCLUDED.cut_count,
       preview_url = EXCLUDED.preview_url,
       recipe = EXCLUDED.recipe,
       updated_at = NOW()`,
    [
      record.id,
      record.name,
      record.vibeId,
      record.tagline,
      record.targetSec,
      record.bpm ?? null,
      record.cutCount ?? null,
      record.previewUrl,
      JSON.stringify(record.recipe),
      record.createdAt,
    ]
  );
}

export async function pgDeleteTemplate(id: string): Promise<boolean> {
  await ensurePgSchema();
  const pool = getPool();
  const res = await pool.query("DELETE FROM templates WHERE id = $1", [id]);
  return (res.rowCount ?? 0) > 0;
}

export async function recordReelHistory(
  entry: Omit<ReelHistoryRecord, "id" | "createdAt">
): Promise<ReelHistoryRecord> {
  const item: ReelHistoryRecord = {
    ...entry,
    id: `hist_${crypto.randomBytes(5).toString("hex")}`,
    createdAt: new Date().toISOString(),
  };

  if (hasPostgres()) {
    await ensurePgSchema();
    const pool = getPool();
    await pool.query(
      `INSERT INTO reel_history (id, user_id, user_email, license_key, recipe_id, template_name, brand_name, hook, cta, output_path, status, duration_sec, render_ms, error_message, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)`,
      [
        item.id,
        item.userId,
        item.userEmail,
        item.licenseKey,
        item.recipeId,
        item.templateName,
        item.brandName,
        item.hook,
        item.cta,
        item.outputPath,
        item.status,
        item.durationSec,
        item.renderMs,
        item.errorMessage ?? null,
        item.createdAt,
      ]
    );
    return item;
  }

  let list: ReelHistoryRecord[] = [];
  try {
    const raw = await fs.readFile(HISTORY_FALLBACK_PATH, "utf8");
    list = JSON.parse(raw) as ReelHistoryRecord[];
  } catch {
    list = [];
  }
  list.unshift(item);
  if (list.length > 500) list = list.slice(0, 500);
  await fs.mkdir(path.dirname(HISTORY_FALLBACK_PATH), { recursive: true });
  const tmp = `${HISTORY_FALLBACK_PATH}.${process.pid}.${Date.now()}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(list, null, 2), "utf8");
  await fs.rename(tmp, HISTORY_FALLBACK_PATH);
  return item;
}

export async function listReelHistory(params?: {
  licenseKey?: string;
  limit?: number;
}): Promise<ReelHistoryRecord[]> {
  const limit = Math.min(200, Math.max(1, params?.limit ?? 50));
  if (hasPostgres()) {
    await ensurePgSchema();
    const pool = getPool();
    if (params?.licenseKey?.trim()) {
      const res = await pool.query(
        "SELECT * FROM reel_history WHERE license_key = $1 ORDER BY created_at DESC LIMIT $2",
        [params.licenseKey.trim().toUpperCase(), limit]
      );
      return res.rows.map(mapHistoryRow);
    }
    const res = await pool.query(
      "SELECT * FROM reel_history ORDER BY created_at DESC LIMIT $1",
      [limit]
    );
    return res.rows.map(mapHistoryRow);
  }

  try {
    const raw = await fs.readFile(HISTORY_FALLBACK_PATH, "utf8");
    const list = JSON.parse(raw) as ReelHistoryRecord[];
    const filtered = params?.licenseKey?.trim()
      ? list.filter((h) => h.licenseKey === params.licenseKey!.trim().toUpperCase())
      : list;
    return filtered.slice(0, limit);
  } catch {
    return [];
  }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function mapHistoryRow(r: any): ReelHistoryRecord {
  return {
    id: r.id,
    userId: r.user_id,
    userEmail: r.user_email,
    licenseKey: r.license_key,
    recipeId: r.recipe_id,
    templateName: r.template_name,
    brandName: r.brand_name,
    hook: r.hook,
    cta: r.cta,
    outputPath: r.output_path,
    status: r.status,
    durationSec: Number(r.duration_sec),
    renderMs: Number(r.render_ms),
    errorMessage: r.error_message ?? undefined,
    createdAt: new Date(r.created_at).toISOString(),
  };
}
