"use client";

import React, { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import {
  Activity,
  ArrowLeft,
  CheckCircle2,
  Copy,
  KeyRound,
  PauseCircle,
  PlayCircle,
  Plus,
  RefreshCw,
  ShieldAlert,
  Smartphone,
  Sparkles,
  Trash2,
  Upload,
  UploadCloud,
} from "lucide-react";

type AccountStatus = "ACTIVE" | "PAUSED" | "REVOKED";

interface ControlledUserAccount {
  id: string;
  name: string;
  email: string;
  plan: "starter" | "pro" | "agency";
  status: AccountStatus;
  licenseKey: string;
  monthlyLimit: number;
  usedThisMonth: number;
  maxDevices: number;
  devices: Array<{
    deviceId: string;
    label: string;
    lastSeenAt: string;
    appVersion: string;
  }>;
  createdAt: string;
  updatedAt: string;
}

interface ControlActivityEvent {
  id: string;
  ts: string;
  userId: string;
  email: string;
  deviceId: string;
  appVersion: string;
  action:
    | "AUTHORIZED"
    | "COMPLETED"
    | "FAILED"
    | "BLOCKED_PAUSED"
    | "BLOCKED_QUOTA"
    | "BLOCKED_DEVICE"
    | "BLOCKED_VERSION";
  recipeId?: string;
  detail: string;
}

interface AppVersionPolicy {
  latestVersion: string;
  minSupportedVersion: string;
  downloadUrl: string;
}

export function AdminControlPanel() {
  const [adminSecret, setAdminSecret] = useState("");
  const [unlocked, setUnlocked] = useState(false);
  const [users, setUsers] = useState<ControlledUserAccount[]>([]);
  const [events, setEvents] = useState<ControlActivityEvent[]>([]);
  const [versionPolicy, setVersionPolicy] = useState<AppVersionPolicy>({
    latestVersion: "1.0.0",
    minSupportedVersion: "1.0.0",
    downloadUrl: "https://github.com/Shivanshdarji/reelgenerator/releases",
  });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  // New user form
  const [newName, setNewName] = useState("");
  const [newEmail, setNewEmail] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [newPlan, setNewPlan] = useState<"starter" | "pro" | "agency">("pro");
  const [newLimit, setNewLimit] = useState("100");
  const [newMaxDevices, setNewMaxDevices] = useState("2");
  const [creating, setCreating] = useState(false);

  // Shared Template Inventory state
  const [blueprints, setBlueprints] = useState<
    Array<{
      id: string;
      name: string;
      vibeId: string;
      tagline: string;
      targetSec: number;
      bpm?: number;
      cutCount?: number;
    }>
  >([]);
  const [tplName, setTplName] = useState("");
  const [tplVibe, setTplVibe] = useState("energy");
  const [tplFile, setTplFile] = useState<File | null>(null);
  const [tplVideoPath, setTplVideoPath] = useState("");
  const [tplSaving, setTplSaving] = useState(false);

  // Admin-only inline template editing
  const [editingTplId, setEditingTplId] = useState<string | null>(null);
  const [editTplName, setEditTplName] = useState("");
  const [editTplVibe, setEditTplVibe] = useState("energy");
  const [editTplTagline, setEditTplTagline] = useState("");

  // All users reel history
  const [reelHistory, setReelHistory] = useState<
    Array<{
      id: string;
      userEmail: string;
      templateName: string;
      brandName: string;
      status: string;
      durationSec: number;
      createdAt: string;
    }>
  >([]);

  const authHeaders = useCallback((): HeadersInit => {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (adminSecret.trim()) {
      headers["x-admin-secret"] = adminSecret.trim();
    }
    return headers;
  }, [adminSecret]);

  const fetchControlState = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetch("/api/admin/users", {
        headers: adminSecret.trim() ? { "x-admin-secret": adminSecret.trim() } : undefined,
      });
      const data = await res.json();
      if (!res.ok) {
        setUnlocked(false);
        throw new Error(data.error || `Request failed (${res.status})`);
      }
      setUnlocked(true);
      setUsers(data.users ?? []);
      setEvents(data.activities ?? []);
      if (data.versionPolicy) {
        setVersionPolicy(data.versionPolicy);
      }

      const bpRes = await fetch("/api/blueprints");
      if (bpRes.ok) {
        const bpData = await bpRes.json();
        setBlueprints(Array.isArray(bpData?.blueprints) ? bpData.blueprints : []);
      }

      const histRes = await fetch("/api/control/history?limit=50");
      if (histRes.ok) {
        const histData = await histRes.json();
        setReelHistory(Array.isArray(histData?.history) ? histData.history : []);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load control plane");
    } finally {
      setLoading(false);
    }
  }, [adminSecret]);

  useEffect(() => {
    fetchControlState();
  }, [fetchControlState]);

  const handleCreateUser = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newName.trim() || !newEmail.trim()) return;
    setCreating(true);
    setError(null);
    setNotice(null);
    try {
      const res = await fetch("/api/admin/users", {
        method: "POST",
        headers: authHeaders(),
        body: JSON.stringify({
          name: newName.trim(),
          email: newEmail.trim(),
          password: newPassword.trim() || undefined,
          plan: newPlan,
          monthlyLimit: Number(newLimit) || 100,
          maxDevices: Number(newMaxDevices) || 2,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Failed to create license");
      setNewName("");
      setNewEmail("");
      setNewPassword("");
      setNotice(`Created license ${data.user.licenseKey} for ${data.user.name}`);
      await fetchControlState();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Create failed");
    } finally {
      setCreating(false);
    }
  };

  const handlePatchUser = async (
    userId: string,
    patch: {
      status?: AccountStatus;
      monthlyLimit?: number;
      usedThisMonth?: number;
      maxDevices?: number;
      clearDevices?: boolean;
    },
    successMsg: string
  ) => {
    setError(null);
    setNotice(null);
    try {
      const res = await fetch("/api/admin/users", {
        method: "PATCH",
        headers: authHeaders(),
        body: JSON.stringify({ userId, ...patch }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Update failed");
      setNotice(successMsg);
      await fetchControlState();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Update failed");
    }
  };

  const handleSaveVersionPolicy = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setNotice(null);
    try {
      const res = await fetch("/api/admin/users", {
        method: "POST",
        headers: authHeaders(),
        body: JSON.stringify({
          action: "update_version_policy",
          latestVersion: versionPolicy.latestVersion,
          minSupportedVersion: versionPolicy.minSupportedVersion,
          downloadUrl: versionPolicy.downloadUrl,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Version policy update failed");
      setNotice(
        `Version policy updated: min ${data.versionPolicy.minSupportedVersion}, latest ${data.versionPolicy.latestVersion}`
      );
      await fetchControlState();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Version policy update failed");
    }
  };

  const handlePublishTemplate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!tplName.trim() || (!tplFile && !tplVideoPath.trim())) {
      setError("Enter a Template Name and upload a reference reel or paste a local video path.");
      return;
    }
    setTplSaving(true);
    setError(null);
    setNotice(null);
    try {
      let res: Response;
      if (tplFile) {
        const form = new FormData();
        form.append("referenceVideo", tplFile);
        form.append("name", tplName.trim());
        form.append("vibeId", tplVibe);
        res = await fetch("/api/blueprints", {
          method: "POST",
          headers: adminSecret.trim() ? { "x-admin-secret": adminSecret.trim() } : undefined,
          body: form,
        });
      } else {
        res = await fetch("/api/blueprints", {
          method: "POST",
          headers: authHeaders(),
          body: JSON.stringify({
            videoPath: tplVideoPath.trim(),
            name: tplName.trim(),
            vibeId: tplVibe,
          }),
        });
      }
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Template extraction failed");
      setTplName("");
      setTplFile(null);
      setTplVideoPath("");
      setNotice(`Published "${data.blueprint.name}" (${data.blueprint.id}) to the shared inventory!`);
      await fetchControlState();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to publish template");
    } finally {
      setTplSaving(false);
    }
  };

  const handleSaveTemplateEdit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingTplId) return;
    setError(null);
    setNotice(null);
    try {
      const res = await fetch("/api/blueprints", {
        method: "PATCH",
        headers: authHeaders(),
        body: JSON.stringify({
          id: editingTplId,
          name: editTplName.trim(),
          vibeId: editTplVibe,
          tagline: editTplTagline.trim(),
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Update failed");
      setEditingTplId(null);
      setNotice(`Updated template "${data.blueprint.name}"`);
      await fetchControlState();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to update template");
    }
  };

  const handleDeleteTemplate = async (id: string) => {
    setError(null);
    setNotice(null);
    try {
      const res = await fetch(`/api/blueprints?id=${encodeURIComponent(id)}`, {
        method: "DELETE",
        headers: adminSecret.trim() ? { "x-admin-secret": adminSecret.trim() } : undefined,
      });
      if (!res.ok) {
        const data = await res.json();
        throw new Error(data.error || "Delete failed");
      }
      setNotice(`Removed template ${id} from shared inventory.`);
      await fetchControlState();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Delete failed");
    }
  };

  const copyLicense = async (key: string) => {
    try {
      await navigator.clipboard.writeText(key);
      setCopiedKey(key);
      setTimeout(() => setCopiedKey(null), 1500);
    } catch {
      // ignore clipboard errors
    }
  };

  const totalRenders = users.reduce((acc, u) => acc + u.usedThisMonth, 0);
  const activeCount = users.filter((u) => u.status === "ACTIVE").length;
  const pausedOrRevoked = users.length - activeCount;

  if (!unlocked) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-zinc-950 px-4 text-zinc-100">
        <div className="w-full max-w-md space-y-5 rounded-2xl border border-zinc-800 bg-zinc-900/70 p-7 shadow-2xl">
          <div className="flex items-center justify-between">
            <div>
              <h1 className="text-base font-semibold text-white">Admin Control Plane</h1>
              <p className="text-xs text-zinc-400">
                Enter your Admin Secret to unlock licenses, templates &amp; fleet controls.
              </p>
            </div>
            <KeyRound className="h-5 w-5 text-emerald-400 shrink-0" />
          </div>

          {error && (
            <div className="flex items-center gap-2 rounded-lg border border-red-900/70 bg-red-950/40 px-3 py-2 text-xs text-red-200">
              <ShieldAlert className="h-4 w-4 shrink-0 text-red-400" />
              <span>{error}</span>
            </div>
          )}

          <form
            onSubmit={(e) => {
              e.preventDefault();
              fetchControlState();
            }}
            className="space-y-4"
          >
            <input
              type="password"
              required
              value={adminSecret}
              onChange={(e) => setAdminSecret(e.target.value)}
              placeholder="Enter ADMIN_CONTROL_SECRET"
              className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2.5 text-xs text-white placeholder:text-zinc-500 focus:border-emerald-500/60 focus:outline-none"
            />
            <button
              type="submit"
              disabled={loading}
              className="w-full rounded-lg bg-white px-4 py-2.5 text-xs font-semibold text-zinc-950 transition hover:bg-zinc-200 disabled:opacity-50"
            >
              {loading ? "Verifying..." : "Unlock Admin Control"}
            </button>
          </form>

          <div className="border-t border-zinc-800 pt-3 text-center">
            <Link
              href="/"
              className="inline-flex items-center gap-1.5 text-xs text-zinc-400 hover:text-white"
            >
              <ArrowLeft className="h-3.5 w-3.5" />
              Back to Studio
            </Link>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-zinc-950 text-zinc-100">
      <header className="border-b border-zinc-800 bg-zinc-950/90 px-6 py-4 backdrop-blur">
        <div className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-4">
          <div className="flex items-center gap-3">
            <Link
              href="/"
              className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-1.5 text-xs font-medium text-zinc-300 transition hover:border-zinc-700 hover:text-white"
            >
              <ArrowLeft className="h-3.5 w-3.5" />
              Back to Studio
            </Link>
            <div>
              <h1 className="text-lg font-semibold tracking-tight text-white">
                Cloud Control Plane &amp; Desktop Fleet
              </h1>
              <p className="text-xs text-zinc-400">
                Owner kill-switch, monthly render quotas, device locks, and version gates
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2">
            <input
              type="password"
              value={adminSecret}
              onChange={(e) => setAdminSecret(e.target.value)}
              placeholder="Admin secret (if configured)"
              className="w-52 rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-1.5 text-xs text-zinc-200 placeholder:text-zinc-500 focus:border-zinc-600 focus:outline-none"
            />
            <button
              onClick={fetchControlState}
              disabled={loading}
              className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-1.5 text-xs font-medium text-zinc-200 transition hover:bg-zinc-800 disabled:opacity-50"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
              Refresh
            </button>
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-7xl space-y-6 px-6 py-6">
        {error && (
          <div className="flex items-center gap-2 rounded-xl border border-red-900/70 bg-red-950/40 px-4 py-3 text-xs text-red-200">
            <ShieldAlert className="h-4 w-4 shrink-0 text-red-400" />
            <span>{error}</span>
          </div>
        )}
        {notice && (
          <div className="flex items-center gap-2 rounded-xl border border-emerald-900/70 bg-emerald-950/40 px-4 py-3 text-xs text-emerald-200">
            <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-400" />
            <span>{notice}</span>
          </div>
        )}

        {/* Overview KPIs */}
        <section className="grid grid-cols-1 gap-4 sm:grid-cols-3">
          <div className="rounded-xl border border-zinc-800 bg-zinc-900/60 p-4">
            <div className="text-xs text-zinc-400">Active Creator Licenses</div>
            <div className="mt-1 text-2xl font-semibold text-white">{activeCount}</div>
            <div className="mt-1 text-xs text-zinc-500">{pausedOrRevoked} paused or revoked</div>
          </div>
          <div className="rounded-xl border border-zinc-800 bg-zinc-900/60 p-4">
            <div className="text-xs text-zinc-400">Authorized Renders (This Month)</div>
            <div className="mt-1 text-2xl font-semibold text-white">{totalRenders}</div>
            <div className="mt-1 text-xs text-zinc-500">Computed locally on creator devices</div>
          </div>
          <div className="rounded-xl border border-zinc-800 bg-zinc-900/60 p-4">
            <div className="text-xs text-zinc-400">Minimum Required App Version</div>
            <div className="mt-1 font-mono text-2xl font-semibold text-emerald-400">
              v{versionPolicy.minSupportedVersion}
            </div>
            <div className="mt-1 text-xs text-zinc-500">
              Latest release: v{versionPolicy.latestVersion}
            </div>
          </div>
        </section>

        {/* Create License + Version Gate */}
        <section className="grid grid-cols-1 gap-6 lg:grid-cols-2">
          <form
            onSubmit={handleCreateUser}
            className="space-y-4 rounded-xl border border-zinc-800 bg-zinc-900/60 p-5"
          >
            <div className="flex items-center gap-2">
              <KeyRound className="h-4 w-4 text-emerald-400" />
              <h2 className="text-sm font-semibold text-white">Issue New Creator License</h2>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <input
                type="text"
                required
                value={newName}
                onChange={(e) => setNewName(e.target.value)}
                placeholder="Creator / Agency Name"
                className="rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-xs text-white placeholder:text-zinc-500 focus:border-zinc-600 focus:outline-none"
              />
              <input
                type="email"
                required
                value={newEmail}
                onChange={(e) => setNewEmail(e.target.value)}
                placeholder="creator@example.com"
                className="rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-xs text-white placeholder:text-zinc-500 focus:border-zinc-600 focus:outline-none"
              />
              <input
                type="password"
                value={newPassword}
                onChange={(e) => setNewPassword(e.target.value)}
                placeholder="Login Password (optional)"
                className="rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-xs text-white placeholder:text-zinc-500 focus:border-zinc-600 focus:outline-none sm:col-span-2"
              />
              <select
                value={newPlan}
                onChange={(e) => setNewPlan(e.target.value as "starter" | "pro" | "agency")}
                className="rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-xs text-white focus:border-zinc-600 focus:outline-none"
              >
                <option value="starter">Starter Plan</option>
                <option value="pro">Pro Plan</option>
                <option value="agency">Agency Plan</option>
              </select>
              <div className="grid grid-cols-2 gap-2">
                <input
                  type="number"
                  min={1}
                  value={newLimit}
                  onChange={(e) => setNewLimit(e.target.value)}
                  placeholder="Monthly limit"
                  title="Monthly render limit"
                  className="rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-xs text-white focus:border-zinc-600 focus:outline-none"
                />
                <input
                  type="number"
                  min={1}
                  value={newMaxDevices}
                  onChange={(e) => setNewMaxDevices(e.target.value)}
                  placeholder="Devices"
                  title="Max bound devices"
                  className="rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-xs text-white focus:border-zinc-600 focus:outline-none"
                />
              </div>
            </div>

            <button
              type="submit"
              disabled={creating}
              className="inline-flex items-center gap-1.5 rounded-lg bg-white px-4 py-2 text-xs font-semibold text-zinc-950 transition hover:bg-zinc-200 disabled:opacity-50"
            >
              <Plus className="h-3.5 w-3.5" />
              {creating ? "Generating..." : "Create License Key"}
            </button>
          </form>

          <form
            onSubmit={handleSaveVersionPolicy}
            className="space-y-4 rounded-xl border border-zinc-800 bg-zinc-900/60 p-5"
          >
            <div className="flex items-center gap-2">
              <UploadCloud className="h-4 w-4 text-sky-400" />
              <h2 className="text-sm font-semibold text-white">
                Desktop App Auto-Update &amp; Force-Update Gate
              </h2>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div>
                <label className="mb-1 block text-[11px] text-zinc-400">Latest Version</label>
                <input
                  type="text"
                  value={versionPolicy.latestVersion}
                  onChange={(e) =>
                    setVersionPolicy((p) => ({ ...p, latestVersion: e.target.value }))
                  }
                  className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 font-mono text-xs text-white focus:border-zinc-600 focus:outline-none"
                />
              </div>
              <div>
                <label className="mb-1 block text-[11px] text-zinc-400">
                  Min Supported Version (older apps get 426 blocked)
                </label>
                <input
                  type="text"
                  value={versionPolicy.minSupportedVersion}
                  onChange={(e) =>
                    setVersionPolicy((p) => ({ ...p, minSupportedVersion: e.target.value }))
                  }
                  className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 font-mono text-xs text-white focus:border-zinc-600 focus:outline-none"
                />
              </div>
            </div>

            <div>
              <label className="mb-1 block text-[11px] text-zinc-400">Release Download URL</label>
              <input
                type="url"
                value={versionPolicy.downloadUrl}
                onChange={(e) => setVersionPolicy((p) => ({ ...p, downloadUrl: e.target.value }))}
                className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-xs text-white focus:border-zinc-600 focus:outline-none"
              />
            </div>

            <button
              type="submit"
              className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-800 px-4 py-2 text-xs font-semibold text-white transition hover:bg-zinc-700"
            >
              Save Version Gate
            </button>
          </form>
        </section>

        {/* Shared Template Inventory (Published by Owners -> Open to All Users) */}
        <section className="rounded-xl border border-zinc-800 bg-zinc-900/60 p-5 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Sparkles className="h-4 w-4 text-emerald-400" />
              <div>
                <h2 className="text-sm font-semibold text-white">
                  Shared Template Inventory (Open to All Creators)
                </h2>
                <p className="text-xs text-zinc-400">
                  Extract blueprints from reference reels using reelgenerator&apos;s engine — published templates appear for every user.
                </p>
              </div>
            </div>
            <span className="rounded border border-zinc-700 bg-zinc-800 px-2 py-0.5 text-[11px] text-zinc-300">
              {blueprints.length} published
            </span>
          </div>

          <form onSubmit={handlePublishTemplate} className="grid grid-cols-1 gap-3 sm:grid-cols-4">
            <input
              type="text"
              required
              value={tplName}
              onChange={(e) => setTplName(e.target.value)}
              placeholder="Template Name (e.g. Event Hype Drop)"
              className="rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-xs text-white placeholder:text-zinc-500 focus:border-zinc-600 focus:outline-none"
            />
            <select
              value={tplVibe}
              onChange={(e) => setTplVibe(e.target.value)}
              className="rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-xs text-white focus:border-zinc-600 focus:outline-none"
            >
              <option value="energy">Beat-Drop &amp; High Energy</option>
              <option value="chill">Chill &amp; Aesthetic</option>
              <option value="story">POV &amp; Storytelling</option>
              <option value="reveal">Hooks &amp; Reveals</option>
            </select>
            <input
              type="text"
              value={tplVideoPath}
              onChange={(e) => setTplVideoPath(e.target.value)}
              placeholder="Local Video Path (or upload ->)"
              className="rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-xs text-white placeholder:text-zinc-500 focus:border-zinc-600 focus:outline-none"
            />
            <div className="flex items-center gap-2">
              <label className="flex flex-1 items-center justify-between rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-xs text-zinc-300 cursor-pointer hover:border-zinc-600">
                <span className="truncate">{tplFile ? tplFile.name : "Upload .MP4"}</span>
                <Upload className="h-3.5 w-3.5 shrink-0 text-emerald-400" />
                <input
                  type="file"
                  accept="video/mp4,video/quicktime,video/webm"
                  className="hidden"
                  onChange={(e) => setTplFile(e.target.files?.[0] ?? null)}
                />
              </label>
              <button
                type="submit"
                disabled={tplSaving}
                className="rounded-lg bg-white px-3.5 py-2 text-xs font-semibold text-zinc-950 hover:bg-zinc-200 disabled:opacity-50"
              >
                {tplSaving ? "Extracting..." : "Publish"}
              </button>
            </div>
          </form>

          {blueprints.length > 0 && (
            <div className="divide-y divide-zinc-800/80 rounded-lg border border-zinc-800 bg-zinc-950/60">
              {blueprints.map((bp) => (
                <div key={bp.id} className="px-4 py-3 text-xs space-y-2">
                  {editingTplId === bp.id ? (
                    <form
                      onSubmit={handleSaveTemplateEdit}
                      className="grid grid-cols-1 gap-2 sm:grid-cols-4"
                    >
                      <input
                        type="text"
                        required
                        value={editTplName}
                        onChange={(e) => setEditTplName(e.target.value)}
                        placeholder="Template Name"
                        className="rounded border border-zinc-700 bg-zinc-900 px-2.5 py-1.5 text-xs text-white focus:outline-none"
                      />
                      <select
                        value={editTplVibe}
                        onChange={(e) => setEditTplVibe(e.target.value)}
                        className="rounded border border-zinc-700 bg-zinc-900 px-2.5 py-1.5 text-xs text-white focus:outline-none"
                      >
                        <option value="energy">Beat-Drop &amp; High Energy</option>
                        <option value="chill">Chill &amp; Aesthetic</option>
                        <option value="story">POV &amp; Storytelling</option>
                        <option value="reveal">Hooks &amp; Reveals</option>
                      </select>
                      <input
                        type="text"
                        value={editTplTagline}
                        onChange={(e) => setEditTplTagline(e.target.value)}
                        placeholder="Template description / tagline"
                        className="rounded border border-zinc-700 bg-zinc-900 px-2.5 py-1.5 text-xs text-white focus:outline-none"
                      />
                      <div className="flex items-center gap-2">
                        <button
                          type="submit"
                          className="rounded bg-white px-3 py-1.5 text-xs font-semibold text-zinc-950 hover:bg-zinc-200"
                        >
                          Save
                        </button>
                        <button
                          type="button"
                          onClick={() => setEditingTplId(null)}
                          className="rounded border border-zinc-700 px-2.5 py-1.5 text-xs text-zinc-300 hover:text-white"
                        >
                          Cancel
                        </button>
                      </div>
                    </form>
                  ) : (
                    <div className="flex flex-wrap items-center justify-between gap-3">
                      <div>
                        <span className="font-semibold text-white">{bp.name}</span>
                        <span className="ml-2 rounded border border-zinc-700 bg-zinc-800 px-1.5 py-0.5 font-mono text-[10px] text-zinc-300">
                          {bp.vibeId} · {bp.id}
                        </span>
                        <span className="ml-2 text-zinc-400">{bp.tagline}</span>
                      </div>
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          onClick={() => {
                            setEditingTplId(bp.id);
                            setEditTplName(bp.name);
                            setEditTplVibe(bp.vibeId);
                            setEditTplTagline(bp.tagline);
                          }}
                          className="rounded border border-zinc-700 bg-zinc-800 px-2.5 py-1 text-[11px] text-zinc-200 hover:bg-zinc-700"
                        >
                          Edit Details
                        </button>
                        <button
                          type="button"
                          onClick={() => handleDeleteTemplate(bp.id)}
                          className="inline-flex items-center gap-1 rounded border border-red-900/60 bg-red-950/40 px-2 py-1 text-[11px] text-red-300 hover:bg-red-900/50"
                        >
                          <Trash2 className="h-3 w-3" />
                          Remove
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}
        </section>

        {/* All Users Generated Reel History */}
        <section className="rounded-xl border border-zinc-800 bg-zinc-900/60">
          <div className="flex items-center justify-between border-b border-zinc-800 px-5 py-3.5">
            <h2 className="text-sm font-semibold text-white">User Reels &amp; Generation History</h2>
            <span className="text-xs text-zinc-400">{reelHistory.length} recent</span>
          </div>
          <div className="max-h-72 divide-y divide-zinc-800/70 overflow-y-auto">
            {reelHistory.length === 0 ? (
              <div className="px-5 py-6 text-center text-xs text-zinc-500">
                No reels recorded yet.
              </div>
            ) : (
              reelHistory.map((h) => (
                <div
                  key={h.id}
                  className="flex flex-wrap items-center justify-between gap-2 px-5 py-2.5 text-xs"
                >
                  <div className="flex flex-wrap items-center gap-2">
                    <span
                      className={`rounded px-1.5 py-0.5 font-mono text-[10px] ${
                        h.status === "COMPLETED"
                          ? "bg-emerald-950 text-emerald-300"
                          : "bg-red-950 text-red-300"
                      }`}
                    >
                      {h.status}
                    </span>
                    <span className="font-medium text-white">{h.userEmail}</span>
                    <span className="text-zinc-400">
                      Template: <strong className="text-zinc-200">{h.templateName}</strong>
                    </span>
                    {h.brandName && <span className="text-zinc-500">({h.brandName})</span>}
                  </div>
                  <div className="font-mono text-[11px] text-zinc-500">
                    {h.durationSec ? `${h.durationSec.toFixed(1)}s · ` : ""}
                    {new Date(h.createdAt).toLocaleString()}
                  </div>
                </div>
              ))
            )}
          </div>
        </section>

        {/* Licenses & Kill-Switch Table */}
        <section className="rounded-xl border border-zinc-800 bg-zinc-900/60">
          <div className="border-b border-zinc-800 px-5 py-3.5">
            <h2 className="text-sm font-semibold text-white">Creator Accounts &amp; Kill-Switches</h2>
          </div>

          <div className="divide-y divide-zinc-800/80">
            {users.length === 0 ? (
              <div className="px-5 py-8 text-center text-xs text-zinc-500">
                No licenses issued yet. Create one above to test desktop authorization.
              </div>
            ) : (
              users.map((user) => (
                <div
                  key={user.id}
                  className="flex flex-col gap-4 px-5 py-4 lg:flex-row lg:items-center lg:justify-between"
                >
                  <div className="space-y-1.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-sm font-semibold text-white">{user.name}</span>
                      <span className="text-xs text-zinc-400">{user.email}</span>
                      <span className="rounded border border-zinc-700 bg-zinc-800 px-1.5 py-0.5 text-[10px] uppercase text-zinc-300">
                        {user.plan}
                      </span>
                      <span
                        className={`rounded px-2 py-0.5 text-[10px] font-semibold uppercase ${
                          user.status === "ACTIVE"
                            ? "bg-emerald-950 text-emerald-300 border border-emerald-800/70"
                            : user.status === "PAUSED"
                              ? "bg-amber-950 text-amber-300 border border-amber-800/70"
                              : "bg-red-950 text-red-300 border border-red-800/70"
                        }`}
                      >
                        {user.status}
                      </span>
                    </div>

                    <div className="flex flex-wrap items-center gap-3 text-xs text-zinc-400">
                      <button
                        type="button"
                        onClick={() => copyLicense(user.licenseKey)}
                        className="inline-flex items-center gap-1.5 rounded border border-zinc-800 bg-zinc-950 px-2 py-0.5 font-mono text-[11px] text-zinc-200 hover:border-zinc-700"
                      >
                        {user.licenseKey}
                        <Copy className="h-3 w-3 text-zinc-500" />
                        {copiedKey === user.licenseKey && (
                          <span className="text-emerald-400">Copied</span>
                        )}
                      </button>

                      <span>
                        Quota:{" "}
                        <strong className="text-zinc-200">
                          {user.usedThisMonth} / {user.monthlyLimit}
                        </strong>{" "}
                        reels
                      </span>

                      <span className="inline-flex items-center gap-1">
                        <Smartphone className="h-3.5 w-3.5 text-zinc-500" />
                        Devices: {user.devices.length} / {user.maxDevices}
                      </span>
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    {user.status !== "ACTIVE" ? (
                      <button
                        type="button"
                        onClick={() =>
                          handlePatchUser(
                            user.id,
                            { status: "ACTIVE" },
                            `Activated ${user.name}`
                          )
                        }
                        className="inline-flex items-center gap-1 rounded-lg border border-emerald-800 bg-emerald-950/60 px-2.5 py-1.5 text-xs font-medium text-emerald-200 hover:bg-emerald-900/60"
                      >
                        <PlayCircle className="h-3.5 w-3.5" />
                        Activate
                      </button>
                    ) : (
                      <button
                        type="button"
                        onClick={() =>
                          handlePatchUser(
                            user.id,
                            { status: "PAUSED" },
                            `Paused ${user.name} immediately`
                          )
                        }
                        className="inline-flex items-center gap-1 rounded-lg border border-amber-800 bg-amber-950/60 px-2.5 py-1.5 text-xs font-medium text-amber-200 hover:bg-amber-900/60"
                      >
                        <PauseCircle className="h-3.5 w-3.5" />
                        Pause
                      </button>
                    )}

                    {user.status !== "REVOKED" && (
                      <button
                        type="button"
                        onClick={() =>
                          handlePatchUser(
                            user.id,
                            { status: "REVOKED" },
                            `Revoked ${user.name}`
                          )
                        }
                        className="inline-flex items-center gap-1 rounded-lg border border-red-800 bg-red-950/60 px-2.5 py-1.5 text-xs font-medium text-red-200 hover:bg-red-900/60"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                        Revoke
                      </button>
                    )}

                    <button
                      type="button"
                      onClick={() =>
                        handlePatchUser(
                          user.id,
                          { monthlyLimit: user.monthlyLimit + 50 },
                          `Added +50 monthly quota to ${user.name}`
                        )
                      }
                      className="rounded-lg border border-zinc-700 bg-zinc-800 px-2.5 py-1.5 text-xs text-zinc-200 hover:bg-zinc-700"
                    >
                      +50 Quota
                    </button>

                    <button
                      type="button"
                      onClick={() =>
                        handlePatchUser(
                          user.id,
                          { usedThisMonth: 0 },
                          `Reset monthly usage for ${user.name}`
                        )
                      }
                      className="rounded-lg border border-zinc-700 bg-zinc-800 px-2.5 py-1.5 text-xs text-zinc-200 hover:bg-zinc-700"
                    >
                      Reset Usage
                    </button>

                    <button
                      type="button"
                      onClick={() =>
                        handlePatchUser(
                          user.id,
                          { clearDevices: true },
                          `Cleared bound devices for ${user.name}`
                        )
                      }
                      className="rounded-lg border border-zinc-700 bg-zinc-800 px-2.5 py-1.5 text-xs text-zinc-200 hover:bg-zinc-700"
                    >
                      Reset Devices
                    </button>
                  </div>
                </div>
              ))
            )}
          </div>
        </section>

        {/* Live Activity Audit Log */}
        <section className="rounded-xl border border-zinc-800 bg-zinc-900/60">
          <div className="flex items-center gap-2 border-b border-zinc-800 px-5 py-3.5">
            <Activity className="h-4 w-4 text-zinc-400" />
            <h2 className="text-sm font-semibold text-white">Live Desktop &amp; Audit Activity</h2>
          </div>

          <div className="max-h-96 divide-y divide-zinc-800/70 overflow-y-auto">
            {events.length === 0 ? (
              <div className="px-5 py-8 text-center text-xs text-zinc-500">
                No activity recorded yet.
              </div>
            ) : (
              events.map((ev) => (
                <div
                  key={ev.id}
                  className="flex flex-col gap-1 px-5 py-3 text-xs sm:flex-row sm:items-center sm:justify-between"
                >
                  <div className="flex flex-wrap items-center gap-2">
                    <span
                      className={`rounded px-1.5 py-0.5 font-mono text-[10px] font-semibold ${
                        ev.action === "AUTHORIZED" || ev.action === "COMPLETED"
                          ? "bg-emerald-950 text-emerald-300"
                          : ev.action === "FAILED" || ev.action.startsWith("BLOCKED_")
                            ? "bg-red-950 text-red-300"
                            : "bg-zinc-800 text-zinc-300"
                      }`}
                    >
                      {ev.action}
                    </span>
                    <span className="font-medium text-zinc-200">{ev.email}</span>
                    <span className="text-zinc-400">{ev.detail}</span>
                  </div>
                  <div className="font-mono text-[11px] text-zinc-500">
                    v{ev.appVersion} · {new Date(ev.ts).toLocaleString()}
                  </div>
                </div>
              ))
            )}
          </div>
        </section>
      </main>
    </div>
  );
}
