import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  authorizeAndConsumeRender,
  compareSemver,
  createControlledUser,
  readControlDb,
  recordDesktopTelemetry,
  updateControlledUser,
  updateUserPassword,
  updateVersionPolicy,
  verifyLicenseSession,
} from "../src/engine/control-store";

describe("Cloud Control Plane", () => {
  let tmpDir = "";
  let dbPath = "";

  beforeAll(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "reel-control-test-"));
    dbPath = path.join(tmpDir, "control-db.json");
  });

  afterAll(async () => {
    if (tmpDir) {
      await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  });

  it("compares semver strings accurately", () => {
    expect(compareSemver("1.2.0", "1.0.9")).toBe(1);
    expect(compareSemver("1.0.0", "1.0.0")).toBe(0);
    expect(compareSemver("0.9.5", "1.0.0")).toBe(-1);
  });

  it("creates a user, enforces quota, maxDevices, kill-switch, and version gate", async () => {
    const user = await createControlledUser({
      name: "Test Creator",
      email: "creator@test.dev",
      password: "initial-password",
      plan: "pro",
      monthlyLimit: 2,
      maxDevices: 1,
      dbPath,
    });

    expect(user.licenseKey).toMatch(/^APPDICE-/);
    expect(user.status).toBe("ACTIVE");

    // 0. Email + Password login check does NOT consume monthly quota
    const emailLogin = await verifyLicenseSession({
      email: "creator@test.dev",
      password: "initial-password",
      deviceId: "dev-mac-1",
      deviceLabel: "MacBook Pro",
      appVersion: "1.0.0",
      dbPath,
    });
    expect(emailLogin.authorized).toBe(true);
    expect(emailLogin.user?.usedThisMonth).toBe(0);

    // Password change + verification
    const pwdUpdate = await updateUserPassword({
      licenseKey: user.licenseKey,
      currentPassword: "initial-password",
      newPassword: "new-secret-password",
      dbPath,
    });
    expect(pwdUpdate.ok).toBe(true);

    const newPwdLogin = await verifyLicenseSession({
      email: "creator@test.dev",
      password: "new-secret-password",
      deviceId: "dev-mac-1",
      appVersion: "1.0.0",
      dbPath,
    });
    expect(newPwdLogin.authorized).toBe(true);

    // 1. Authorized render #1 succeeds and consumes quota
    const auth1 = await authorizeAndConsumeRender({
      licenseKey: user.licenseKey,
      deviceId: "dev-mac-1",
      deviceLabel: "MacBook Pro",
      appVersion: "1.0.0",
      recipeId: "viral-hook-zoom",
      clipCount: 5,
      dbPath,
    });
    expect(auth1.authorized).toBe(true);
    expect(auth1.httpStatus).toBe(200);
    expect(auth1.user?.usedThisMonth).toBe(1);
    expect(auth1.user?.monthlyLimit).toBe(2);

    // 2. Second different device blocked by maxDevices=1
    const diffDevice = await authorizeAndConsumeRender({
      licenseKey: user.licenseKey,
      deviceId: "dev-win-2",
      appVersion: "1.0.0",
      clipCount: 3,
      dbPath,
    });
    expect(diffDevice.authorized).toBe(false);
    expect(diffDevice.httpStatus).toBe(403);

    // 3. Authorized render #2 succeeds on bound device
    const auth2 = await authorizeAndConsumeRender({
      licenseKey: user.licenseKey,
      deviceId: "dev-mac-1",
      appVersion: "1.0.0",
      clipCount: 4,
      dbPath,
    });
    expect(auth2.authorized).toBe(true);

    // 4. Render #3 blocked by monthlyLimit=2 (429)
    const overLimit = await authorizeAndConsumeRender({
      licenseKey: user.licenseKey,
      deviceId: "dev-mac-1",
      appVersion: "1.0.0",
      clipCount: 4,
      dbPath,
    });
    expect(overLimit.authorized).toBe(false);
    expect(overLimit.httpStatus).toBe(429);

    // 5. Admin raises quota, then pauses user (kill-switch -> 403)
    await updateControlledUser({ userId: user.id, monthlyLimit: 10, status: "PAUSED", dbPath });
    const paused = await authorizeAndConsumeRender({
      licenseKey: user.licenseKey,
      deviceId: "dev-mac-1",
      appVersion: "1.0.0",
      clipCount: 4,
      dbPath,
    });
    expect(paused.authorized).toBe(false);
    expect(paused.httpStatus).toBe(403);

    // 6. Reactivate user, then raise minSupportedVersion -> 426 Upgrade Required
    await updateControlledUser({ userId: user.id, status: "ACTIVE", dbPath });
    await updateVersionPolicy({
      latestVersion: "1.1.0",
      minSupportedVersion: "1.1.0",
      dbPath,
    });
    const outdated = await authorizeAndConsumeRender({
      licenseKey: user.licenseKey,
      deviceId: "dev-mac-1",
      appVersion: "1.0.0",
      clipCount: 4,
      dbPath,
    });
    expect(outdated.authorized).toBe(false);
    expect(outdated.httpStatus).toBe(426);
    expect(outdated.updateRequired).toBe(true);

    // 7. Telemetry logs properly
    await recordDesktopTelemetry({
      licenseKey: user.licenseKey,
      deviceId: "dev-mac-1",
      appVersion: "1.1.0",
      leaseId: auth1.leaseId ?? "lease_test",
      recipeId: "viral-hook-zoom",
      status: "COMPLETED",
      durationSec: 15.2,
      renderMs: 4200,
      dbPath,
    });

    const db = await readControlDb(dbPath);
    expect(db.activities[0]?.action).toBe("COMPLETED");
  });
});
