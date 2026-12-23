import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { hasPostgres, pgReadControlDb, pgWriteControlDb } from "./db";

export type AccountStatus = "ACTIVE" | "PAUSED" | "REVOKED";

export interface RegisteredDevice {
  deviceId: string;
  label: string;
  appVersion: string;
  firstSeenAt: string;
  lastSeenAt: string;
}

export interface ControlledUserAccount {
  id: string;
  name: string;
  email: string;
  licenseKey: string;
  passwordHash?: string;
  status: AccountStatus;
  plan: "starter" | "pro" | "agency";
  monthlyLimit: number;
  usedThisMonth: number;
  maxDevices: number;
  devices: RegisteredDevice[];
  createdAt: string;
  updatedAt: string;
}

export interface ControlActivityEvent {
  id: string;
  ts: string;
  userId: string;
  email: string;
  deviceId: string;
  appVersion: string;
  action: "AUTHORIZED" | "COMPLETED" | "FAILED" | "BLOCKED_PAUSED" | "BLOCKED_QUOTA" | "BLOCKED_DEVICE" | "BLOCKED_VERSION";
  recipeId?: string;
  clipCount?: number;
  durationSec?: number;
  renderMs?: number;
  detail: string;
}

export interface AppVersionPolicy {
  latestVersion: string;
  minSupportedVersion: string;
  downloadUrl: string;
}

export interface ControlDatabase {
  versionPolicy: AppVersionPolicy;
  users: ControlledUserAccount[];
  activities: ControlActivityEvent[];
}

const DEFAULT_CONTROL_DB_PATH = path.resolve(
  process.cwd(),
  "storage",
  "control-db.json"
);

function getDefaultDb(): ControlDatabase {
  return {
    versionPolicy: {
      latestVersion: "1.0.0",
      minSupportedVersion: "1.0.0",
      downloadUrl: "https://github.com/Shivanshdarji/reelgenerator/releases/latest",
    },
    users: [],
    activities: [],
  };
}

export function compareSemver(a: string, b: string): number {
  const pa = a.replace(/^v/i, "").split(".").map((n) => parseInt(n, 10) || 0);
  const pb = b.replace(/^v/i, "").split(".").map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) {
    const da = pa[i] ?? 0;
    const db = pb[i] ?? 0;
    if (da > db) return 1;
    if (da < db) return -1;
  }
  return 0;
}

export async function readControlDb(
  dbPath?: string
): Promise<ControlDatabase> {
  if (!dbPath && hasPostgres()) {
    return pgReadControlDb(getDefaultDb().versionPolicy);
  }
  const targetPath = dbPath ?? DEFAULT_CONTROL_DB_PATH;
  try {
    const raw = await fs.readFile(targetPath, "utf8");
    const parsed = JSON.parse(raw) as ControlDatabase;
    return {
      versionPolicy: parsed.versionPolicy ?? getDefaultDb().versionPolicy,
      users: Array.isArray(parsed.users) ? parsed.users : [],
      activities: Array.isArray(parsed.activities) ? parsed.activities : [],
    };
  } catch {
    return getDefaultDb();
  }
}

export async function writeControlDb(
  db: ControlDatabase,
  dbPath?: string
): Promise<void> {
  if (!dbPath && hasPostgres()) {
    return pgWriteControlDb(db);
  }
  const targetPath = dbPath ?? DEFAULT_CONTROL_DB_PATH;
  await fs.mkdir(path.dirname(targetPath), { recursive: true });
  const tmp = `${targetPath}.${process.pid}.${Date.now()}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(db, null, 2), "utf8");
  for (let i = 0; i < 3; i++) {
    try {
      await fs.rename(tmp, targetPath);
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 35 * (i + 1)));
    }
  }
  await fs.unlink(tmp).catch(() => {});
  await fs.writeFile(targetPath, JSON.stringify(db, null, 2), "utf8");
}

export function generateLicenseKey(): string {
  const seg = () => crypto.randomBytes(2).toString("hex").toUpperCase();
  return `APPDICE-${seg()}-${seg()}-${seg()}`;
}

export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString("hex");
  const hash = crypto.scryptSync(password, salt, 64).toString("hex");
  return `${salt}:${hash}`;
}

export function verifyPassword(password: string, storedHash?: string): boolean {
  if (!storedHash || !storedHash.includes(":")) return false;
  const [salt, keyHex] = storedHash.split(":");
  if (!salt || !keyHex) return false;
  const keyBuf = Buffer.from(keyHex, "hex");
  const derived = crypto.scryptSync(password, salt, 64);
  if (keyBuf.length !== derived.length) return false;
  return crypto.timingSafeEqual(keyBuf, derived);
}

export async function createControlledUser(params: {
  name: string;
  email: string;
  password?: string;
  plan?: "starter" | "pro" | "agency";
  monthlyLimit?: number;
  maxDevices?: number;
  dbPath?: string;
}): Promise<ControlledUserAccount> {
  const db = await readControlDb(params.dbPath);
  const plan = params.plan ?? "pro";
  const defaultLimit = plan === "agency" ? 500 : plan === "pro" ? 100 : 10;
  const now = new Date().toISOString();

  const user: ControlledUserAccount = {
    id: `usr_${crypto.randomBytes(5).toString("hex")}`,
    name: params.name.trim(),
    email: params.email.trim().toLowerCase(),
    licenseKey: generateLicenseKey(),
    passwordHash: params.password?.trim() ? hashPassword(params.password.trim()) : undefined,
    status: "ACTIVE",
    plan,
    monthlyLimit: params.monthlyLimit ?? defaultLimit,
    usedThisMonth: 0,
    maxDevices: params.maxDevices ?? (plan === "agency" ? 5 : 2),
    devices: [],
    createdAt: now,
    updatedAt: now,
  };

  db.users.unshift(user);
  await writeControlDb(db, params.dbPath);
  return user;
}

export async function updateControlledUser(params: {
  userId: string;
  status?: AccountStatus;
  monthlyLimit?: number;
  usedThisMonth?: number;
  maxDevices?: number;
  clearDevices?: boolean;
  dbPath?: string;
}): Promise<ControlledUserAccount | null> {
  const db = await readControlDb(params.dbPath);
  const idx = db.users.findIndex((u) => u.id === params.userId);
  if (idx < 0) return null;

  const cur = db.users[idx];
  const updated: ControlledUserAccount = {
    ...cur,
    status: params.status ?? cur.status,
    monthlyLimit:
      params.monthlyLimit !== undefined ? Math.max(0, params.monthlyLimit) : cur.monthlyLimit,
    usedThisMonth:
      params.usedThisMonth !== undefined ? Math.max(0, params.usedThisMonth) : cur.usedThisMonth,
    maxDevices:
      params.maxDevices !== undefined ? Math.max(1, params.maxDevices) : cur.maxDevices,
    devices: params.clearDevices ? [] : cur.devices,
    updatedAt: new Date().toISOString(),
  };

  db.users[idx] = updated;
  await writeControlDb(db, params.dbPath);
  return updated;
}

export async function updateVersionPolicy(params: {
  latestVersion?: string;
  minSupportedVersion?: string;
  downloadUrl?: string;
  dbPath?: string;
}): Promise<AppVersionPolicy> {
  const db = await readControlDb(params.dbPath);
  db.versionPolicy = {
    latestVersion: params.latestVersion ?? db.versionPolicy.latestVersion,
    minSupportedVersion:
      params.minSupportedVersion ?? db.versionPolicy.minSupportedVersion,
    downloadUrl: params.downloadUrl ?? db.versionPolicy.downloadUrl,
  };
  await writeControlDb(db, params.dbPath);
  return db.versionPolicy;
}

export interface AuthorizeRenderResult {
  authorized: boolean;
  httpStatus: number;
  error?: string;
  leaseId?: string;
  user?: ControlledUserAccount;
  updateRequired?: boolean;
  versionPolicy?: AppVersionPolicy;
}

async function validateAndTouchDevice(params: {
  db: ControlDatabase;
  licenseKey: string;
  deviceId: string;
  deviceLabel?: string;
  appVersion: string;
  recipeId?: string;
  clipCount?: number;
  dbPath?: string;
}): Promise<{ ok: true; user: ControlledUserAccount } | { ok: false; failure: AuthorizeRenderResult }> {
  const { db } = params;
  const cleanKey = params.licenseKey.trim().toUpperCase();
  const userIdx = db.users.findIndex((u) => u.licenseKey === cleanKey);

  const pushActivity = (event: Omit<ControlActivityEvent, "id" | "ts">) => {
    db.activities.unshift({
      id: `evt_${crypto.randomBytes(4).toString("hex")}`,
      ts: new Date().toISOString(),
      ...event,
    });
    if (db.activities.length > 500) {
      db.activities = db.activities.slice(0, 500);
    }
  };

  if (userIdx < 0) {
    return {
      ok: false,
      failure: {
        authorized: false,
        httpStatus: 401,
        error: "Invalid license key.",
      },
    };
  }

  const user = db.users[userIdx];

  // 1. Minimum App Version Gate
  if (compareSemver(params.appVersion, db.versionPolicy.minSupportedVersion) < 0) {
    pushActivity({
      userId: user.id,
      email: user.email,
      deviceId: params.deviceId,
      appVersion: params.appVersion,
      action: "BLOCKED_VERSION",
      recipeId: params.recipeId,
      clipCount: params.clipCount,
      detail: `Blocked outdated desktop app v${params.appVersion} (min required v${db.versionPolicy.minSupportedVersion}).`,
    });
    await writeControlDb(db, params.dbPath);
    return {
      ok: false,
      failure: {
        authorized: false,
        httpStatus: 426,
        updateRequired: true,
        versionPolicy: db.versionPolicy,
        error: `Update required: v${params.appVersion} is below minimum v${db.versionPolicy.minSupportedVersion}.`,
      },
    };
  }

  // 2. Kill-Switch Status Gate
  if (user.status !== "ACTIVE") {
    pushActivity({
      userId: user.id,
      email: user.email,
      deviceId: params.deviceId,
      appVersion: params.appVersion,
      action: "BLOCKED_PAUSED",
      recipeId: params.recipeId,
      clipCount: params.clipCount,
      detail: `Access denied because account status is ${user.status}.`,
    });
    await writeControlDb(db, params.dbPath);
    return {
      ok: false,
      failure: {
        authorized: false,
        httpStatus: 403,
        error:
          user.status === "PAUSED"
            ? "Your account has been paused by the administrator."
            : "Your license key has been revoked.",
      },
    };
  }

  // 3. Device Binding Gate
  const now = new Date().toISOString();
  const existingDevice = user.devices.find((d) => d.deviceId === params.deviceId);
  if (!existingDevice) {
    if (user.devices.length >= user.maxDevices) {
      pushActivity({
        userId: user.id,
        email: user.email,
        deviceId: params.deviceId,
        appVersion: params.appVersion,
        action: "BLOCKED_DEVICE",
        recipeId: params.recipeId,
        clipCount: params.clipCount,
        detail: `Device limit reached (${user.devices.length}/${user.maxDevices}).`,
      });
      await writeControlDb(db, params.dbPath);
      return {
        ok: false,
        failure: {
          authorized: false,
          httpStatus: 403,
          error: `Device limit reached (${user.maxDevices} max). Ask admin to reset devices.`,
        },
      };
    }
    user.devices.push({
      deviceId: params.deviceId,
      label: params.deviceLabel || "Desktop",
      appVersion: params.appVersion,
      firstSeenAt: now,
      lastSeenAt: now,
    });
  } else {
    existingDevice.lastSeenAt = now;
    existingDevice.appVersion = params.appVersion;
  }

  return { ok: true, user };
}

/**
 * Resolve a Supabase (Google OAuth) access token to a license key. The token is
 * verified against Supabase itself; first sign-in creates a starter account.
 */
export async function resolveSupabaseLicense(
  accessToken: string,
  dbPath?: string
): Promise<string | null> {
  const url = process.env.SUPABASE_URL?.replace(/\/$/, "");
  const anonKey = process.env.SUPABASE_ANON_KEY;
  if (!url || !anonKey) throw new Error("Supabase auth is not configured on the server.");

  const res = await fetch(`${url}/auth/v1/user`, {
    headers: { apikey: anonKey, Authorization: `Bearer ${accessToken}` },
  });
  if (!res.ok) return null;
  const sbUser = (await res.json()) as {
    email?: string;
    email_confirmed_at?: string | null;
    app_metadata?: { providers?: string[] };
    user_metadata?: { full_name?: string; name?: string };
  };
  const email = sbUser.email?.trim().toLowerCase();
  // Google-verified emails only: an email/password signup could claim someone else's
  // account by address. app_metadata is server-set, unlike user_metadata.
  if (!email || !sbUser.email_confirmed_at) return null;
  if (!sbUser.app_metadata?.providers?.includes("google")) return null;

  const db = await readControlDb(dbPath);
  const existing = db.users.find((u) => u.email.toLowerCase() === email);
  if (existing) return existing.licenseKey;

  const created = await createControlledUser({
    name: sbUser.user_metadata?.full_name || sbUser.user_metadata?.name || email.split("@")[0],
    email,
    plan: "starter",
    dbPath,
  });
  return created.licenseKey;
}

/** Verify license key OR email+password for Auth Gate login without consuming monthly quota. */
export async function verifyLicenseSession(params: {
  licenseKey?: string;
  email?: string;
  password?: string;
  deviceId: string;
  deviceLabel?: string;
  appVersion: string;
  dbPath?: string;
}): Promise<AuthorizeRenderResult> {
  const db = await readControlDb(params.dbPath);
  let resolvedKey = params.licenseKey?.trim() || "";

  if (!resolvedKey && params.email?.trim() && params.password) {
    const cleanEmail = params.email.trim().toLowerCase();
    const matched = db.users.find((u) => u.email.toLowerCase() === cleanEmail);
    if (!matched || !verifyPassword(params.password, matched.passwordHash)) {
      return {
        authorized: false,
        httpStatus: 401,
        error: "Invalid email or password.",
      };
    }
    resolvedKey = matched.licenseKey;
  }

  if (!resolvedKey) {
    return {
      authorized: false,
      httpStatus: 400,
      error: "Provide a license key or email and password.",
    };
  }

  const check = await validateAndTouchDevice({
    db,
    licenseKey: resolvedKey,
    deviceId: params.deviceId,
    deviceLabel: params.deviceLabel,
    appVersion: params.appVersion,
    dbPath: params.dbPath,
  });
  if (!check.ok) return check.failure;

  check.user.updatedAt = new Date().toISOString();
  await writeControlDb(db, params.dbPath);
  return {
    authorized: true,
    httpStatus: 200,
    user: check.user,
    versionPolicy: db.versionPolicy,
  };
}

export async function updateUserPassword(params: {
  licenseKey: string;
  currentPassword?: string;
  newPassword: string;
  dbPath?: string;
}): Promise<{ ok: boolean; error?: string }> {
  if (!params.newPassword || params.newPassword.trim().length < 6) {
    return { ok: false, error: "New password must be at least 6 characters." };
  }
  const db = await readControlDb(params.dbPath);
  const cleanKey = params.licenseKey.trim().toUpperCase();
  const user = db.users.find((u) => u.licenseKey === cleanKey);
  if (!user) return { ok: false, error: "Account not found." };

  if (user.passwordHash && !verifyPassword(params.currentPassword || "", user.passwordHash)) {
    return { ok: false, error: "Current password is incorrect." };
  }

  user.passwordHash = hashPassword(params.newPassword.trim());
  user.updatedAt = new Date().toISOString();
  await writeControlDb(db, params.dbPath);
  return { ok: true };
}

export async function authorizeAndConsumeRender(params: {
  licenseKey: string;
  deviceId: string;
  deviceLabel?: string;
  appVersion: string;
  recipeId?: string;
  clipCount: number;
  dbPath?: string;
}): Promise<AuthorizeRenderResult> {
  const db = await readControlDb(params.dbPath);
  const check = await validateAndTouchDevice({
    db,
    licenseKey: params.licenseKey,
    deviceId: params.deviceId,
    deviceLabel: params.deviceLabel,
    appVersion: params.appVersion,
    recipeId: params.recipeId,
    clipCount: params.clipCount,
    dbPath: params.dbPath,
  });
  if (!check.ok) return check.failure;

  const user = check.user;
  const pushActivity = (event: Omit<ControlActivityEvent, "id" | "ts">) => {
    db.activities.unshift({
      id: `evt_${crypto.randomBytes(4).toString("hex")}`,
      ts: new Date().toISOString(),
      ...event,
    });
    if (db.activities.length > 500) {
      db.activities = db.activities.slice(0, 500);
    }
  };

  // 4. Monthly Quota Gate
  if (user.usedThisMonth >= user.monthlyLimit) {
    pushActivity({
      userId: user.id,
      email: user.email,
      deviceId: params.deviceId,
      appVersion: params.appVersion,
      action: "BLOCKED_QUOTA",
      recipeId: params.recipeId,
      clipCount: params.clipCount,
      detail: `Monthly limit reached (${user.usedThisMonth}/${user.monthlyLimit}).`,
    });
    await writeControlDb(db, params.dbPath);
    return {
      authorized: false,
      httpStatus: 429,
      error: `Monthly render limit reached (${user.usedThisMonth}/${user.monthlyLimit}). Upgrade or request more credits.`,
    };
  }

  // 5. Authorize & consume 1 render credit
  user.usedThisMonth += 1;
  user.updatedAt = new Date().toISOString();
  const leaseId = `lease_${crypto.randomBytes(6).toString("hex")}`;

  pushActivity({
    userId: user.id,
    email: user.email,
    deviceId: params.deviceId,
    appVersion: params.appVersion,
    action: "AUTHORIZED",
    recipeId: params.recipeId,
    clipCount: params.clipCount,
    detail: `Authorized render ${user.usedThisMonth}/${user.monthlyLimit} (${leaseId}).`,
  });

  await writeControlDb(db, params.dbPath);

  return {
    authorized: true,
    httpStatus: 200,
    leaseId,
    user,
    versionPolicy: db.versionPolicy,
  };
}

export async function recordDesktopTelemetry(params: {
  licenseKey: string;
  deviceId: string;
  appVersion: string;
  leaseId: string;
  recipeId?: string;
  status: "COMPLETED" | "FAILED";
  durationSec?: number;
  renderMs?: number;
  errorMessage?: string;
  dbPath?: string;
}): Promise<void> {
  const db = await readControlDb(params.dbPath);
  const cleanKey = params.licenseKey.trim().toUpperCase();
  const user = db.users.find((u) => u.licenseKey === cleanKey);
  if (!user) return;

  db.activities.unshift({
    id: `evt_${crypto.randomBytes(4).toString("hex")}`,
    ts: new Date().toISOString(),
    userId: user.id,
    email: user.email,
    deviceId: params.deviceId,
    appVersion: params.appVersion,
    action: params.status,
    recipeId: params.recipeId,
    durationSec: params.durationSec,
    renderMs: params.renderMs,
    detail:
      params.status === "COMPLETED"
        ? `Finished ${params.durationSec?.toFixed(1) ?? "?"}s reel in ${Math.round(
            (params.renderMs ?? 0) / 1000
          )}s (${params.leaseId}).`
        : `Failed (${params.leaseId}): ${params.errorMessage || "Unknown error"}`,
  });

  if (db.activities.length > 500) {
    db.activities = db.activities.slice(0, 500);
  }
  await writeControlDb(db, params.dbPath);
}
