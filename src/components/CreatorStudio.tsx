"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import {
  Film,
  Music,
  Sparkles,
  Upload,
  Download,
  RefreshCw,
  Check,
  Loader2,
  Trash2,
  Code2,
  CreditCard,
  Wand2,
  Menu,
  X,
  Copy,
  ShieldCheck,
  KeyRound,
  FolderOpen,
  ArrowLeft,
  Play,
  LogOut,
  Lock,
  User,
} from "lucide-react";
import { BUILTIN_CAFE_TRACKS } from "@/engine/builtin-audio";
import { CREATOR_PLANS, type CreatorRenderJob } from "@/engine/types";
import type { ColorLook, MotionStyle } from "@/engine/motion-planner";

type StudioTab = "studio" | "account" | "pricing" | "api";

interface DesktopBridge {
  isDesktop: boolean;
  appVersion: string;
  pickMediaFiles: () => Promise<string[]>;
  pickMediaFolder?: () => Promise<string[]>;
  pickFolderPath?: () => Promise<string | null>;
  pickAudioFile: () => Promise<string | null>;
  renderLocalReel: (payload: {
    licenseKey: string;
    localVideoPaths: string[];
    folderPath?: string;
    localAudioPath?: string | null;
    builtinTrackId?: string;
    brandName: string;
    hook: string;
    captions: string;
    cta: string;
    style: string;
    recipeId: string;
    look: string;
    accentColor: string;
  }) => Promise<{
    ok: boolean;
    outputPath?: string;
    previewUrl?: string;
    durationSec?: number;
    cutCount?: number;
    error?: string;
    quota?: { used: number; limit: number };
  }>;
  openOutputFolder?: (filePath: string) => Promise<void>;
  onUpdateStatus?: (cb: (status: string) => void) => void;
  onRenderProgress?: (cb: (data: { progress: number; stage: string }) => void) => void;
  googleSignIn?: (opts: { supabaseUrl: string; codeChallenge: string }) => Promise<string>;
}

const b64url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

/** Exchange a Supabase PKCE code for an access token (no SDK needed). */
async function exchangeSupabaseCode(code: string, verifier: string): Promise<string> {
  const cfg = await fetch("/api/control/verify").then((r) => r.json());
  const res = await fetch(`${cfg.supabaseUrl}/auth/v1/token?grant_type=pkce`, {
    method: "POST",
    headers: { apikey: cfg.supabaseAnonKey, "Content-Type": "application/json" },
    body: JSON.stringify({ auth_code: code, code_verifier: verifier }),
  });
  const tok = await res.json();
  if (!tok.access_token) throw new Error(tok.error_description || tok.msg || "Google sign-in failed.");
  return tok.access_token as string;
}

declare global {
  interface Window {
    reelDesktop?: DesktopBridge;
  }
}

const STYLE_OPTIONS: Array<{ id: MotionStyle | "auto"; label: string; desc: string }> = [
  { id: "auto", label: "Auto Smart Pick", desc: "Picks best editorial layout for your clips" },
  { id: "split-triptych", label: "3-Panel Triptych", desc: "Stacked 3-clip showcase with labels" },
  { id: "kinetic-hook", label: "Kinetic Hook", desc: "Fast opening punch + beat-synced cuts" },
  { id: "split-duo", label: "Split Duo", desc: "2-frame side-by-side / top-bottom story" },
  { id: "polaroid-collage", label: "Polaroid Collage", desc: "Floating framed memory stack" },
  { id: "punchy", label: "Punchy Beat-Cut", desc: "Tight whip-zooms on every transient" },
  { id: "smooth", label: "Smooth Cinematic", desc: "Gentle drift & filmic pacing" },
];

const LOOK_OPTIONS: Array<{ id: ColorLook | "auto"; label: string }> = [
  { id: "auto", label: "Auto Grade" },
  { id: "warm-cafe", label: "Warm Film" },
  { id: "clean", label: "Clean Crisp" },
  { id: "punchy", label: "High Contrast" },
  { id: "teal-orange", label: "Teal & Orange" },
  { id: "film", label: "Matte Kodak" },
];

interface VibeItem {
  id: string;
  label: string;
  subtitle: string;
  accent: string;
}

interface RecipeCardItem {
  id: string;
  name: string;
  lifespan: string;
  target_sec: number;
  vibeId?: string;
  tagline?: string;
  recommendedClips?: string;
  paceLabel?: string;
  previewUrl?: string;
}

interface AuthSessionUser {
  name: string;
  email: string;
  licenseKey?: string;
  plan: string;
  monthlyLimit: number;
  usedThisMonth: number;
  maxDevices?: number;
  devices?: Array<{ deviceId: string; label: string; lastSeenAt: string; appVersion: string }>;
  hasPassword?: boolean;
}

export function CreatorStudio() {
  const [tab, setTab] = useState<StudioTab>("studio");
  const [studioView, setStudioView] = useState<"vibes" | "editor">("vibes");
  const [selectedVibe, setSelectedVibe] = useState<string>("all");
  const [vibes, setVibes] = useState<VibeItem[]>([]);
  const [mobileMenu, setMobileMenu] = useState(false);

  // Auth Gate state
  const [authChecked, setAuthChecked] = useState(false);
  const [authUnlocked, setAuthUnlocked] = useState(false);
  const [authUser, setAuthUser] = useState<AuthSessionUser | null>(null);
  const [authMode, setAuthMode] = useState<"license" | "google">("google");
  const [authLoading, setAuthLoading] = useState(false);
  const [authError, setAuthError] = useState<string | null>(null);

  // Account settings password update + reel history
  const [curPwd, setCurPwd] = useState("");
  const [newPwd, setNewPwd] = useState("");
  const [pwdMsg, setPwdMsg] = useState<string | null>(null);
  const [myHistory, setMyHistory] = useState<
    Array<{
      id: string;
      templateName: string;
      brandName: string;
      outputPath: string;
      status: string;
      durationSec: number;
      createdAt: string;
    }>
  >([]);

  // Blueprint extraction / import state
  const [bpMode, setBpMode] = useState<"none" | "extract" | "import">("none");
  const [bpFile, setBpFile] = useState<File | null>(null);
  const [bpName, setBpName] = useState("");
  const [bpVibe, setBpVibe] = useState<string>("energy");
  const [bpTagline, setBpTagline] = useState("");
  const [bpJsonText, setBpJsonText] = useState("");
  const [bpSaving, setBpSaving] = useState(false);

  // Inputs (exact ReelGenerator Engine parameters)
  const [folderPath, setFolderPath] = useState("");
  const [musicPath, setMusicPath] = useState("");
  const [clips, setClips] = useState<File[]>([]);
  const [audioFile, setAudioFile] = useState<File | null>(null);
  const [builtinTrackId, setBuiltinTrackId] = useState<string>("indie-groove");
  const [brandName, setBrandName] = useState("");
  const [hook, setHook] = useState("");
  const [captions, setCaptions] = useState("");
  const [cta, setCta] = useState("");
  const [style, setStyle] = useState<MotionStyle | "auto">("auto");
  const [recipeId, setRecipeId] = useState<string>("auto");
  const [recipes, setRecipes] = useState<RecipeCardItem[]>([]);
  const [look, setLook] = useState<ColorLook | "auto">("warm-cafe");
  const [accentColor, setAccentColor] = useState("#10B981");

  // Optional Desktop App (20GB+ local compute) state
  const [desktopBridge, setDesktopBridge] = useState<DesktopBridge | null>(null);
  const [licenseKey, setLicenseKey] = useState("");
  const [localPaths, setLocalPaths] = useState<string[]>([]);
  const [localAudioPath, setLocalAudioPath] = useState<string | null>(null);
  const [desktopStatus, setDesktopStatus] = useState<string | null>(null);

  // Render state
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [job, setJob] = useState<CreatorRenderJob | null>(null);
  const [currency, setCurrency] = useState<"INR" | "USD">("INR");
  const [copiedCurl, setCopiedCurl] = useState(false);

  useEffect(() => {
    const isElectron = typeof window !== "undefined" && Boolean(window.reelDesktop?.isDesktop);
    const savedKey =
      typeof window !== "undefined" ? window.localStorage.getItem("appdice_desktop_license") || "" : "";
    const demoBypass =
      typeof window !== "undefined" && window.localStorage.getItem("appdice_web_demo") === "1";

    if (isElectron && window.reelDesktop) {
      setDesktopBridge(window.reelDesktop);
      setLicenseKey(savedKey);
      window.reelDesktop.onUpdateStatus?.((msg) => setDesktopStatus(msg));
      window.reelDesktop.onRenderProgress?.(({ progress, stage }) => {
        setJob((prev) => ({
          id: prev?.id || `local_${Date.now()}`,
          status: progress >= 100 ? "COMPLETED" : "PROCESSING",
          progress,
          stage,
          brandName: prev?.brandName || "AppDice",
          style: prev?.style || "auto",
          look: prev?.look || "warm-cafe",
          seed: prev?.seed || 1,
          createdAt: prev?.createdAt || new Date().toISOString(),
          outputFile: prev?.outputFile,
          recipeId: prev?.recipeId,
          cutCount: prev?.cutCount,
          durationSec: prev?.durationSec,
          spikeSynced: prev?.spikeSynced,
        }));
      });
    } else if (savedKey) {
      setLicenseKey(savedKey);
    }

    const oauthCode = new URLSearchParams(window.location.search).get("code");
    const oauthVerifier = window.sessionStorage.getItem("appdice_pkce");
    if (!savedKey && oauthCode && oauthVerifier) {
      window.sessionStorage.removeItem("appdice_pkce");
      window.history.replaceState(null, "", window.location.pathname);
      exchangeSupabaseCode(oauthCode, oauthVerifier)
        .then((accessToken) => unlockWith({ accessToken }))
        .catch((err) => setAuthError(err instanceof Error ? err.message : "Google sign-in failed."))
        .finally(() => setAuthChecked(true));
    } else if (savedKey) {
      fetch("/api/control/verify", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          licenseKey: savedKey,
          appVersion: isElectron ? window.reelDesktop?.appVersion || "1.0.0" : "1.0.0",
        }),
      })
        .then((r) => (r.ok ? r.json() : null))
        .then((d) => {
          if (d?.authorized && d.user) {
            setAuthUser(d.user);
            setAuthUnlocked(true);
          } else if (!isElectron && demoBypass) {
            setAuthUnlocked(true);
          }
        })
        .catch(() => {
          if (!isElectron && demoBypass) setAuthUnlocked(true);
        })
        .finally(() => setAuthChecked(true));
    } else {
      if (!isElectron && demoBypass) {
        setAuthUnlocked(true);
      }
      setAuthChecked(true);
    }

    fetch("/api/tracks")
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (d?.vibes) setVibes(d.vibes);
      })
      .catch(() => {});

    loadUserBlueprints();

    // Restore last active or completed render job after a browser/Next.js refresh
    const params = new URLSearchParams(window.location.search);
    const urlJobId = params.get("jobId");
    const savedJobId = urlJobId || window.localStorage.getItem("appdice_last_reel_job_id");
    if (savedJobId) {
      fetch(`/api/render/${savedJobId}`)
        .then((r) => (r.ok ? r.json() : null))
        .then((d) => {
          if (d?.job) {
            setJob(d.job);
          } else {
            window.localStorage.removeItem("appdice_last_reel_job_id");
          }
        })
        .catch(() => {});
    }
  }, []);

  // Auto-refresh public template inventory every 10s & on window focus (no app restart needed)
  useEffect(() => {
    if (!authUnlocked) return;
    const onFocus = () => {
      loadUserBlueprints();
    };
    window.addEventListener("focus", onFocus);
    const interval = setInterval(() => {
      if (tab === "studio" && studioView === "vibes") {
        loadUserBlueprints();
      }
    }, 10000);
    return () => {
      window.removeEventListener("focus", onFocus);
      clearInterval(interval);
    };
  }, [authUnlocked, tab, studioView]);

  useEffect(() => {
    if (!authUnlocked || tab !== "account") return;
    const activeKey = authUser?.licenseKey || licenseKey;
    if (!activeKey) return;
    fetch(`/api/control/history?licenseKey=${encodeURIComponent(activeKey)}`, {
      cache: "no-store",
    })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (Array.isArray(d?.history)) setMyHistory(d.history);
      })
      .catch(() => {});
  }, [authUnlocked, tab, authUser?.licenseKey, licenseKey]);

  // Poll active render job
  useEffect(() => {
    if (!job) return;
    window.localStorage.setItem("appdice_last_reel_job_id", job.id);
    if (job.status !== "QUEUED" && job.status !== "PROCESSING") return;
    const timer = setInterval(async () => {
      const res = await fetch(`/api/render/${job.id}`);
      if (res.ok) {
        const data = (await res.json()) as { job: CreatorRenderJob };
        setJob(data.job);
      }
    }, 1500);
    return () => clearInterval(timer);
  }, [job]);

  /** POST credentials to /api/control/verify and unlock the studio on success. */
  async function unlockWith(creds: { licenseKey?: string; accessToken?: string }) {
    const res = await fetch("/api/control/verify", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ...creds,
        appVersion: window.reelDesktop?.appVersion || "1.0.0",
        ...(window.reelDesktop ? { deviceLabel: "Desktop App" } : {}),
      }),
    });
    const data = await res.json();
    if (!res.ok || !data.authorized) {
      setAuthError(data.error || "Sign in failed.");
      return;
    }
    const resolvedKey = data.user?.licenseKey || creds.licenseKey?.toUpperCase();
    if (resolvedKey) {
      setLicenseKey(resolvedKey);
      window.localStorage.setItem("appdice_desktop_license", resolvedKey);
    }
    window.localStorage.removeItem("appdice_web_demo");
    setAuthUser(data.user);
    setAuthUnlocked(true);
  }

  async function handleLicenseSignIn(e: React.FormEvent) {
    e.preventDefault();
    if (!licenseKey.trim()) {
      setAuthError("Enter your APPDICE license key.");
      return;
    }
    setAuthLoading(true);
    setAuthError(null);
    try {
      await unlockWith({ licenseKey: licenseKey.trim() });
    } catch {
      setAuthError("Could not reach Cloud Control Plane.");
    } finally {
      setAuthLoading(false);
    }
  }

  async function handleGoogleSignIn() {
    setAuthLoading(true);
    setAuthError(null);
    try {
      const cfg = await fetch("/api/control/verify").then((r) => r.json());
      if (!cfg.supabaseUrl || !cfg.supabaseAnonKey) throw new Error("Google sign-in is not configured yet.");
      const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
      const codeChallenge = b64url(
        new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)))
      );
      if (desktopBridge) {
        // Google refuses OAuth inside Electron windows; the exe opens the system browser.
        if (!desktopBridge.googleSignIn) throw new Error("Update the desktop app to sign in with Google.");
        const code = await desktopBridge.googleSignIn({ supabaseUrl: cfg.supabaseUrl, codeChallenge });
        await unlockWith({ accessToken: await exchangeSupabaseCode(code, verifier) });
      } else {
        window.sessionStorage.setItem("appdice_pkce", verifier);
        const q = new URLSearchParams({
          provider: "google",
          redirect_to: `${window.location.origin}/`,
          code_challenge: codeChallenge,
          code_challenge_method: "s256",
        });
        window.location.href = `${cfg.supabaseUrl}/auth/v1/authorize?${q}`;
        return;
      }
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : "Google sign-in failed.");
    } finally {
      setAuthLoading(false);
    }
  }

  async function handleChangePassword(e: React.FormEvent) {
    e.preventDefault();
    setPwdMsg(null);
    const activeKey = authUser?.licenseKey || licenseKey;
    if (!activeKey) {
      setPwdMsg("Sign in with an account first.");
      return;
    }
    try {
      const res = await fetch("/api/control/account", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          licenseKey: activeKey,
          currentPassword: curPwd || undefined,
          newPassword: newPwd,
        }),
      });
      const data = await res.json();
      if (!res.ok || !data.ok) {
        setPwdMsg(data.error || "Could not update password.");
        return;
      }
      setCurPwd("");
      setNewPwd("");
      setAuthUser((u) => (u ? { ...u, hasPassword: true } : u));
      setPwdMsg("Password updated successfully.");
    } catch {
      setPwdMsg("Network error updating password.");
    }
  }

  function handleSignOut() {
    window.localStorage.removeItem("appdice_desktop_license");
    window.localStorage.removeItem("appdice_web_demo");
    setAuthUser(null);
    setAuthUnlocked(false);
  }

  async function loadUserBlueprints() {
    try {
      const res = await fetch("/api/blueprints", { cache: "no-store" });
      if (!res.ok) return;
      const d = await res.json();
      const list = Array.isArray(d?.blueprints) ? d.blueprints : [];
      setRecipes(
        list.map((b: {
          id: string;
          name: string;
          vibeId: string;
          tagline: string;
          targetSec: number;
          bpm?: number;
          cutCount?: number;
          previewUrl: string;
        }) => ({
          id: b.id,
          name: b.name,
          lifespan: "evergreen",
          target_sec: b.targetSec,
          vibeId: b.vibeId,
          tagline: b.tagline,
          recommendedClips: b.cutCount ? `${b.cutCount} cuts` : "4–8 clips",
          paceLabel: b.bpm ? `${b.bpm} BPM` : "Blueprint",
          previewUrl: b.previewUrl,
        }))
      );
    } catch {
      // ignore
    }
  }

  async function handleExtractBlueprint(e: React.FormEvent) {
    e.preventDefault();
    if (!bpFile || !bpName.trim()) {
      setError("Upload a reference reel and enter a template name.");
      return;
    }
    setBpSaving(true);
    setError(null);
    try {
      const form = new FormData();
      form.append("referenceVideo", bpFile);
      form.append("name", bpName.trim());
      form.append("vibeId", bpVibe);
      form.append("tagline", bpTagline.trim());
      const res = await fetch("/api/blueprints", { method: "POST", body: form });
      const data = await res.json();
      if (!res.ok) {
        setError(data.error || "Blueprint extraction failed.");
        return;
      }
      setBpFile(null);
      setBpName("");
      setBpTagline("");
      setBpMode("none");
      await loadUserBlueprints();
    } catch {
      setError("Network error while extracting blueprint.");
    } finally {
      setBpSaving(false);
    }
  }

  async function handleImportBlueprintJson(e: React.FormEvent) {
    e.preventDefault();
    if (!bpJsonText.trim()) {
      setError("Paste a Blueprint JSON first.");
      return;
    }
    setBpSaving(true);
    setError(null);
    try {
      const res = await fetch("/api/blueprints", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          rawJson: bpJsonText,
          vibeId: bpVibe,
          nameOverride: bpName.trim() || undefined,
          tagline: bpTagline.trim() || undefined,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        setError(data.error || "Invalid Blueprint JSON.");
        return;
      }
      setBpJsonText("");
      setBpName("");
      setBpTagline("");
      setBpMode("none");
      await loadUserBlueprints();
    } catch {
      setError("Failed to import Blueprint JSON.");
    } finally {
      setBpSaving(false);
    }
  }

  async function handleDeleteBlueprint(id: string) {
    try {
      await fetch(`/api/blueprints?id=${encodeURIComponent(id)}`, { method: "DELETE" });
      await loadUserBlueprints();
    } catch {
      // ignore
    }
  }

  function cleanLocalPath(val: string): string {
    return val.trim().replace(/^["']+|["']+$/g, "").trim();
  }

  async function startRender(customSeed?: number) {
    const cleanFolder = cleanLocalPath(folderPath);
    const cleanMusic = cleanLocalPath(musicPath);
    if (desktopBridge) {
      if (!cleanFolder && localPaths.length === 0) {
        setError("Select or enter a Footage folder path to render locally.");
        return;
      }
      if (!licenseKey.trim()) {
        setError("Sign in with your License Key or Email & Password to render locally.");
        return;
      }
      setSubmitting(true);
      setError(null);
      setDesktopStatus("Authorizing license with Cloud Control Plane & rendering locally...");
      setJob({
        id: `local_${Date.now()}`,
        status: "PROCESSING",
        progress: 5,
        stage: "Starting local render...",
        brandName: brandName || "AppDice",
        style,
        look,
        seed: customSeed || 1,
        createdAt: new Date().toISOString(),
        recipeId,
      });
      window.localStorage.setItem("appdice_desktop_license", licenseKey.trim());
      try {
        const res = await desktopBridge.renderLocalReel({
          licenseKey: licenseKey.trim(),
          localVideoPaths: localPaths,
          folderPath: cleanFolder || undefined,
          localAudioPath: cleanMusic || localAudioPath,
          builtinTrackId: cleanMusic || localAudioPath ? undefined : builtinTrackId,
          brandName,
          hook,
          captions,
          cta,
          style,
          recipeId,
          look,
          accentColor,
        });
        if (!res.ok) {
          setError(res.error || "Desktop render failed.");
          setDesktopStatus(null);
          setJob((prev) =>
            prev
              ? { ...prev, status: "FAILED", errorMessage: res.error || "Desktop render failed." }
              : null
          );
          return;
        }
        setDesktopStatus(
          `Rendered locally -> ${res.outputPath}${res.quota ? ` (Quota: ${res.quota.used}/${res.quota.limit})` : ""}`
        );
        const selectedTpl = recipes.find((r) => r.id === recipeId);
        setJob({
          id: `local_${Date.now()}`,
          status: "COMPLETED",
          progress: 100,
          stage: "Completed (100%)",
          brandName: brandName || "AppDice",
          style,
          look,
          seed: customSeed || 1,
          outputFile: res.previewUrl || res.outputPath,
          recipeId,
          durationSec: res.durationSec ?? selectedTpl?.target_sec ?? 15,
          cutCount: res.cutCount ?? 0,
          spikeSynced: true,
          createdAt: new Date().toISOString(),
        });
        fetch("/api/control/history", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            userId: authUser?.email || licenseKey.trim(),
            userEmail: authUser?.email || "desktop-user",
            licenseKey: licenseKey.trim(),
            recipeId,
            templateName: selectedTpl?.name || recipeId,
            brandName,
            hook,
            cta,
            outputPath: res.outputPath || "",
            status: "COMPLETED",
            durationSec: selectedTpl?.target_sec || 15,
          }),
        }).catch(() => {});
      } catch (err) {
        setError(err instanceof Error ? err.message : "Desktop render error.");
      } finally {
        setSubmitting(false);
      }
      return;
    }

    if (folderPath.trim()) {
      setSubmitting(true);
      setError(null);
      try {
        const res = await fetch("/api/engine/generate", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            folderPath: folderPath.trim(),
            musicPath: musicPath.trim() || undefined,
            brandName: brandName.trim() || "MyBrand",
            hook: hook.trim(),
            cta: cta.trim(),
            recipeId: recipeId && recipeId !== "auto" ? recipeId : undefined,
          }),
        });
        const data = await res.json();
        if (!res.ok) {
          setError(data.error || "Engine generation failed.");
          return;
        }
        const pollRes = await fetch(`/api/render/${data.jobId}`);
        if (pollRes.ok) {
          const pollData = await pollRes.json();
          if (pollData?.job) setJob(pollData.job);
        }
      } catch {
        setError("Network error starting Reel Engine.");
      } finally {
        setSubmitting(false);
      }
      return;
    }

    if (clips.length === 0) {
      setError("Enter a Footage Folder Path or upload at least 1 clip to render.");
      return;
    }
    setSubmitting(true);
    setError(null);

    try {
      const form = new FormData();
      clips.forEach((f) => form.append("clips", f));
      if (audioFile) {
        form.append("audio", audioFile);
      } else if (builtinTrackId) {
        form.append("builtinTrackId", builtinTrackId);
      }
      form.append("brandName", brandName);
      form.append("hook", hook);
      form.append("captions", captions);
      form.append("cta", cta);
      form.append("style", style);
      form.append("recipeId", recipeId);
      form.append("look", look);
      form.append("accentColor", accentColor);
      if (customSeed) form.append("seed", String(customSeed));

      const res = await fetch("/api/render", {
        method: "POST",
        headers: { "x-creator-studio": "1" },
        body: form,
      });
      const data = await res.json();
      if (!res.ok) {
        setError(data.error || "Could not start render.");
        return;
      }
      setJob(data.job);
    } catch {
      setError("Network error while uploading clips.");
    } finally {
      setSubmitting(false);
    }
  }

  const curlSnippet = `curl -X POST https://your-domain.com/api/render \\
  -H "x-api-key: YOUR_CREATOR_API_KEY" \\
  -F "clips=@clip1.mp4" \\
  -F "clips=@clip2.mp4" \\
  -F "audio=@music.mp3" \\
  -F "brandName=@yourhandle" \\
  -F "hook=Wait till the beat drops" \\
  -F "style=split-triptych"`;

  const renderNav = () => (
    <div className="flex h-full flex-col">
      <div className="flex h-14 items-center gap-2.5 border-b border-white/[0.06] px-4">
        <div className="flex h-7 w-7 items-center justify-center rounded-lg border border-white/10 bg-white/[0.06]">
          <Film className="h-4 w-4 text-white" />
        </div>
        <div>
          <span className="text-sm font-semibold tracking-tight text-white">
            AppDice
          </span>
          <span className="ml-1.5 rounded bg-white/[0.06] px-1.5 py-0.5 text-[10px] font-medium text-zinc-400">
            Reel Studio
          </span>
        </div>
      </div>

      <nav className="flex-1 space-y-1 p-3">
        <p className="px-2.5 pb-1 text-[10px] font-medium uppercase tracking-[0.12em] text-zinc-500">
          Creator Suite
        </p>
        <button
          type="button"
          onClick={() => {
            setTab("studio");
            setMobileMenu(false);
          }}
          className={`flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-xs transition cursor-pointer ${
            tab === "studio"
              ? "border border-white/[0.08] bg-white/[0.09] text-white font-medium"
              : "text-zinc-400 hover:bg-white/[0.04] hover:text-zinc-100"
          }`}
        >
          <Wand2 className="h-4 w-4" />
          <span>Reel Generator</span>
        </button>

        <button
          type="button"
          onClick={() => {
            setTab("account");
            setMobileMenu(false);
          }}
          className={`flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-xs transition cursor-pointer ${
            tab === "account"
              ? "border border-white/[0.08] bg-white/[0.09] text-white font-medium"
              : "text-zinc-400 hover:bg-white/[0.04] hover:text-zinc-100"
          }`}
        >
          <User className="h-4 w-4" />
          <span>Account Settings</span>
        </button>

        <button
          type="button"
          onClick={() => {
            setTab("pricing");
            setMobileMenu(false);
          }}
          className={`flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-xs transition cursor-pointer ${
            tab === "pricing"
              ? "border border-white/[0.08] bg-white/[0.09] text-white font-medium"
              : "text-zinc-400 hover:bg-white/[0.04] hover:text-zinc-100"
          }`}
        >
          <CreditCard className="h-4 w-4" />
          <span>Plans &amp; Pricing</span>
        </button>

        <button
          type="button"
          onClick={() => {
            setTab("api");
            setMobileMenu(false);
          }}
          className={`flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-xs transition cursor-pointer ${
            tab === "api"
              ? "border border-white/[0.08] bg-white/[0.09] text-white font-medium"
              : "text-zinc-400 hover:bg-white/[0.04] hover:text-zinc-100"
          }`}
        >
          <Code2 className="h-4 w-4" />
          <span>REST API Docs</span>
        </button>
      </nav>

      <div className="border-t border-white/[0.06] p-3 space-y-2">
        <Link
          href="/admin"
          className="flex w-full items-center gap-2 rounded-lg border border-white/[0.07] bg-white/[0.03] px-3 py-2 text-[11px] font-medium text-zinc-300 transition hover:bg-white/[0.07] hover:text-white"
        >
          <ShieldCheck className="h-3.5 w-3.5 text-emerald-400" />
          <span>Admin Control Plane</span>
        </Link>
        <div className="rounded-lg border border-emerald-400/20 bg-emerald-400/[0.06] px-3 py-2 text-[11px] text-emerald-400">
          {desktopBridge
            ? `Desktop v${desktopBridge.appVersion} · Local GPU/CPU`
            : "1080×1920 MP4 · Sequential Queue"}
        </div>
      </div>
    </div>
  );

  if (!authChecked) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-[#09090b] text-zinc-100">
        <Loader2 className="h-6 w-6 animate-spin text-emerald-400" />
      </div>
    );
  }

  if (!authUnlocked) {
    return (
      <div className="flex min-h-screen flex-col items-center justify-center bg-[#09090b] px-4 text-zinc-100">
        <div className="w-full max-w-md space-y-6 rounded-2xl border border-white/[0.08] bg-[#111114] p-7 shadow-2xl">
          <div className="flex items-center gap-3">
            <div className="flex h-10 w-10 items-center justify-center rounded-xl border border-white/10 bg-white/[0.06]">
              <Lock className="h-5 w-5 text-emerald-400" />
            </div>
            <div>
              <h1 className="text-base font-semibold text-white">AppDice Reel Studio</h1>
              <p className="text-xs text-zinc-400">
                Sign in with Google or your creator license key
              </p>
            </div>
          </div>

          {authError && (
            <div className="rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-300">
              {authError}
            </div>
          )}

          <div className="inline-flex w-full rounded-lg border border-white/10 bg-[#0c0c0f] p-0.5 text-xs">
            <button
              type="button"
              onClick={() => setAuthMode("google")}
              className={`flex-1 rounded-md py-1.5 font-medium cursor-pointer ${
                authMode === "google" ? "bg-white text-zinc-950" : "text-zinc-400"
              }`}
            >
              Google
            </button>
            <button
              type="button"
              onClick={() => setAuthMode("license")}
              className={`flex-1 rounded-md py-1.5 font-medium cursor-pointer ${
                authMode === "license" ? "bg-white text-zinc-950" : "text-zinc-400"
              }`}
            >
              License Key
            </button>
          </div>

          {authMode === "google" ? (
            <button
              type="button"
              onClick={handleGoogleSignIn}
              disabled={authLoading}
              className="flex w-full items-center justify-center gap-2 rounded-lg bg-white px-4 py-2.5 text-xs font-semibold text-zinc-950 transition hover:bg-zinc-200 disabled:opacity-50 cursor-pointer"
            >
              {authLoading && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
              <span>
                {authLoading
                  ? desktopBridge
                    ? "Finish signing in in your browser..."
                    : "Redirecting to Google..."
                  : "Continue with Google"}
              </span>
            </button>
          ) : (
          <form onSubmit={handleLicenseSignIn} className="space-y-4">
            <div>
                <label className="mb-1.5 block text-[11px] font-medium text-zinc-400">
                  Creator License Key
                </label>
                <input
                  type="text"
                  value={licenseKey}
                  onChange={(e) => setLicenseKey(e.target.value)}
                  placeholder="APPDICE-XXXX-XXXX-XXXX"
                  className="w-full rounded-lg border border-white/10 bg-[#0c0c0f] px-3 py-2.5 font-mono text-xs text-white placeholder:text-zinc-500 focus:border-emerald-400/50 focus:outline-none"
                />
              </div>

            <button
              type="submit"
              disabled={authLoading}
              className="flex w-full items-center justify-center gap-2 rounded-lg bg-white px-4 py-2.5 text-xs font-semibold text-zinc-950 transition hover:bg-zinc-200 disabled:opacity-50 cursor-pointer"
            >
              {authLoading ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <KeyRound className="h-3.5 w-3.5" />
              )}
              <span>{authLoading ? "Verifying..." : "Sign In & Unlock Studio"}</span>
            </button>
          </form>
          )}

          {!desktopBridge &&
            typeof window !== "undefined" &&
            (window.location.hostname === "localhost" ||
              window.location.hostname === "127.0.0.1") && (
              <div className="border-t border-white/[0.06] pt-4 text-center space-y-2">
                <button
                  type="button"
                  onClick={() => {
                    window.localStorage.setItem("appdice_web_demo", "1");
                    setAuthUnlocked(true);
                  }}
                  className="text-xs font-medium text-zinc-400 hover:text-white underline cursor-pointer"
                >
                  Continue in Web Demo Mode (Localhost Only)
                </button>
                <div>
                  <Link href="/admin" className="text-[11px] text-emerald-400 hover:underline">
                    Admin Control Plane (/admin)
                  </Link>
                </div>
              </div>
            )}
        </div>
      </div>
    );
  }

  return (
    <div className="flex min-h-screen bg-[#09090b] text-zinc-100">
      <aside className="hidden lg:flex lg:w-60 lg:shrink-0 lg:flex-col border-r border-white/[0.06] bg-[#0b0b0e] sticky top-0 h-screen">
        {renderNav()}
      </aside>

      {mobileMenu && (
        <div className="fixed inset-0 z-50 flex lg:hidden">
          <div
            className="fixed inset-0 bg-black/75 backdrop-blur-sm"
            onClick={() => setMobileMenu(false)}
          />
          <aside className="relative z-10 w-64 bg-[#0b0b0e] border-r border-white/[0.08] h-full">
            <button
              type="button"
              onClick={() => setMobileMenu(false)}
              className="absolute right-3 top-3.5 rounded-lg p-1.5 text-zinc-400 hover:text-white cursor-pointer"
            >
              <X className="h-4 w-4" />
            </button>
            {renderNav()}
          </aside>
        </div>
      )}

      <div className="flex-1 min-w-0 flex flex-col bg-[radial-gradient(ellipse_75%_30%_at_50%_-5%,rgba(255,255,255,0.035),transparent)]">
        <header className="sticky top-0 z-30 flex h-14 items-center justify-between border-b border-white/[0.06] bg-[#09090b]/85 px-4 sm:px-8 backdrop-blur-xl">
          <div className="flex items-center gap-3">
            <button
              type="button"
              onClick={() => setMobileMenu(true)}
              className="lg:hidden rounded-lg border border-white/10 p-2 text-zinc-300 cursor-pointer"
            >
              <Menu className="h-4 w-4" />
            </button>
            <div>
              <h1 className="text-sm sm:text-base font-semibold tracking-tight text-white">
                {tab === "studio"
                  ? "Creator Reel Studio"
                  : tab === "pricing"
                    ? "Plans & Pricing"
                    : "Creator REST API"}
              </h1>
              <p className="hidden sm:block text-xs text-zinc-400">
                {tab === "studio"
                  ? "Drop raw clips & music to render a beat-synced 9:16 MP4 Reel."
                  : tab === "pricing"
                    ? "Ready-to-sell SaaS tiers for creators, editors, and agencies."
                    : "Integrate automated 9:16 Reel rendering into your own product."}
              </p>
            </div>
          </div>

          {tab === "studio" && studioView === "editor" && (
            <button
              type="button"
              disabled={
                submitting ||
                (!folderPath.trim() && (desktopBridge ? localPaths.length === 0 : clips.length === 0))
              }
              onClick={() => startRender()}
              className="inline-flex items-center gap-2 rounded-lg bg-white px-4 py-2 text-xs font-semibold text-zinc-950 hover:bg-zinc-200 disabled:opacity-50 transition cursor-pointer"
            >
              {submitting ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Sparkles className="h-3.5 w-3.5" />
              )}
              <span>{submitting ? "Uploading..." : "Render 9:16 Reel"}</span>
            </button>
          )}
        </header>

        <main className="w-full max-w-6xl mx-auto px-4 py-6 sm:px-8 space-y-6">
          {error && (
            <div className="flex items-center justify-between rounded-xl border border-red-500/30 bg-red-500/10 px-4 py-3 text-xs text-red-300">
              <span>{error}</span>
              <button onClick={() => setError(null)} className="cursor-pointer">
                <X className="h-4 w-4" />
              </button>
            </div>
          )}

          {tab === "studio" && studioView === "vibes" && (
            <div className="space-y-6">
              <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-white/[0.07] bg-[#111114] p-4">
                <div>
                  <h2 className="text-sm font-semibold text-white">
                    Shared Reel Template Inventory
                  </h2>
                  <p className="text-xs text-zinc-400">
                    Extract blueprints from any reference reel to publish to the public inventory, or pick any community template below.
                  </p>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={() => setBpMode(bpMode === "extract" ? "none" : "extract")}
                    className="inline-flex items-center gap-1.5 rounded-lg bg-white px-3 py-1.5 text-xs font-semibold text-zinc-950 hover:bg-zinc-200 cursor-pointer"
                  >
                    <Sparkles className="h-3.5 w-3.5" />
                    <span>Extract Blueprint</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setBpMode(bpMode === "import" ? "none" : "import")}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-white/15 bg-[#0c0c0f] px-3 py-1.5 text-xs font-medium text-zinc-200 hover:border-white/30 cursor-pointer"
                  >
                    <Code2 className="h-3.5 w-3.5" />
                    <span>Add Blueprint JSON</span>
                  </button>
                  {authUser ? (
                    <span className="rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-1 text-[11px] text-emerald-300">
                      {authUser.name} · {authUser.usedThisMonth}/{authUser.monthlyLimit} reels
                    </span>
                  ) : (
                    <span className="rounded-lg border border-zinc-700 bg-zinc-800/70 px-2.5 py-1 text-[11px] text-zinc-300">
                      Web Demo Mode
                    </span>
                  )}
                  <button
                    type="button"
                    onClick={handleSignOut}
                    title="Switch license or sign out"
                    className="inline-flex items-center gap-1 rounded-lg border border-white/10 bg-[#0c0c0f] px-2.5 py-1 text-[11px] text-zinc-300 hover:text-white cursor-pointer"
                  >
                    <LogOut className="h-3 w-3" />
                    <span>Switch Key</span>
                  </button>
                </div>
              </div>

              {bpMode === "extract" && (
                <form
                  onSubmit={handleExtractBlueprint}
                  className="rounded-xl border border-emerald-500/25 bg-[#111114] p-5 space-y-4"
                >
                  <div className="flex items-center justify-between">
                    <h3 className="text-sm font-semibold text-white">
                      Extract Blueprint from Reference Reel
                    </h3>
                    <button
                      type="button"
                      onClick={() => setBpMode("none")}
                      className="text-zinc-400 hover:text-white cursor-pointer"
                    >
                      <X className="h-4 w-4" />
                    </button>
                  </div>
                  <div className="grid gap-3 sm:grid-cols-3">
                    <input
                      type="text"
                      required
                      value={bpName}
                      onChange={(e) => setBpName(e.target.value)}
                      placeholder="Template Name (e.g. Fast Cafe Drop)"
                      className="rounded-lg border border-white/10 bg-[#0c0c0f] px-3 py-2 text-xs text-white placeholder:text-zinc-500 focus:border-white/30 focus:outline-none"
                    />
                    <select
                      value={bpVibe}
                      onChange={(e) => setBpVibe(e.target.value)}
                      className="rounded-lg border border-white/10 bg-[#0c0c0f] px-3 py-2 text-xs text-white focus:border-white/30 focus:outline-none"
                    >
                      {vibes.map((v) => (
                        <option key={v.id} value={v.id}>
                          {v.label}
                        </option>
                      ))}
                    </select>
                    <label className="flex items-center justify-between rounded-lg border border-white/10 bg-[#0c0c0f] px-3 py-2 text-xs text-zinc-300 cursor-pointer hover:border-white/30">
                      <span className="truncate">
                        {bpFile ? bpFile.name : "Upload Reference .MP4 / .MOV"}
                      </span>
                      <Upload className="h-3.5 w-3.5 shrink-0 text-emerald-400" />
                      <input
                        type="file"
                        accept="video/mp4,video/quicktime,video/webm"
                        className="hidden"
                        onChange={(e) => setBpFile(e.target.files?.[0] ?? null)}
                      />
                    </label>
                  </div>
                  <button
                    type="submit"
                    disabled={bpSaving}
                    className="inline-flex items-center gap-2 rounded-lg bg-white px-4 py-2 text-xs font-semibold text-zinc-950 hover:bg-zinc-200 disabled:opacity-50 cursor-pointer"
                  >
                    {bpSaving ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <Sparkles className="h-3.5 w-3.5" />
                    )}
                    <span>{bpSaving ? "Extracting Blueprint..." : "Extract & Save Template"}</span>
                  </button>
                </form>
              )}

              {bpMode === "import" && (
                <form
                  onSubmit={handleImportBlueprintJson}
                  className="rounded-xl border border-white/15 bg-[#111114] p-5 space-y-4"
                >
                  <div className="flex items-center justify-between">
                    <h3 className="text-sm font-semibold text-white">Add Blueprint JSON</h3>
                    <button
                      type="button"
                      onClick={() => setBpMode("none")}
                      className="text-zinc-400 hover:text-white cursor-pointer"
                    >
                      <X className="h-4 w-4" />
                    </button>
                  </div>
                  <div className="grid gap-3 sm:grid-cols-2">
                    <input
                      type="text"
                      value={bpName}
                      onChange={(e) => setBpName(e.target.value)}
                      placeholder="Optional Name Override"
                      className="rounded-lg border border-white/10 bg-[#0c0c0f] px-3 py-2 text-xs text-white placeholder:text-zinc-500 focus:border-white/30 focus:outline-none"
                    />
                    <select
                      value={bpVibe}
                      onChange={(e) => setBpVibe(e.target.value)}
                      className="rounded-lg border border-white/10 bg-[#0c0c0f] px-3 py-2 text-xs text-white focus:border-white/30 focus:outline-none"
                    >
                      {vibes.map((v) => (
                        <option key={v.id} value={v.id}>
                          {v.label}
                        </option>
                      ))}
                    </select>
                  </div>
                  <textarea
                    rows={5}
                    required
                    value={bpJsonText}
                    onChange={(e) => setBpJsonText(e.target.value)}
                    placeholder="Paste extracted blueprint / recipe JSON here..."
                    className="w-full rounded-lg border border-white/10 bg-[#0c0c0f] p-3 font-mono text-[11px] text-white placeholder:text-zinc-500 focus:border-white/30 focus:outline-none"
                  />
                  <button
                    type="submit"
                    disabled={bpSaving}
                    className="inline-flex items-center gap-2 rounded-lg bg-white px-4 py-2 text-xs font-semibold text-zinc-950 hover:bg-zinc-200 disabled:opacity-50 cursor-pointer"
                  >
                    {bpSaving ? "Saving..." : "Save Blueprint Template"}
                  </button>
                </form>
              )}

              {/* Vibe Filter Pills */}
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  onClick={() => setSelectedVibe("all")}
                  className={`rounded-lg px-3.5 py-2 text-xs font-medium transition cursor-pointer ${
                    selectedVibe === "all"
                      ? "bg-white text-zinc-950"
                      : "border border-white/10 bg-[#111114] text-zinc-300 hover:border-white/25"
                  }`}
                >
                  All Vibes ({recipes.length})
                </button>
                {vibes.map((v) => {
                  const count = recipes.filter((r) => r.vibeId === v.id).length;
                  return (
                    <button
                      key={v.id}
                      type="button"
                      onClick={() => setSelectedVibe(v.id)}
                      className={`rounded-lg px-3.5 py-2 text-xs font-medium transition cursor-pointer ${
                        selectedVibe === v.id
                          ? "bg-white text-zinc-950"
                          : "border border-white/10 bg-[#111114] text-zinc-300 hover:border-white/25"
                      }`}
                    >
                      {v.label} ({count})
                    </button>
                  );
                })}
              </div>

              {/* Template Cards with 9:16 Cover Preview Reels */}
              {recipes.filter((r) => selectedVibe === "all" || r.vibeId === selectedVibe).length === 0 ? (
                <div className="rounded-2xl border border-dashed border-white/15 bg-[#111114]/60 p-10 text-center space-y-3">
                  <Film className="mx-auto h-8 w-8 text-zinc-500" />
                  <h3 className="text-sm font-semibold text-white">No Blueprint Templates Yet</h3>
                  <p className="mx-auto max-w-md text-xs text-zinc-400">
                    Click <strong className="text-white">Extract Blueprint</strong> to upload any reference reel and save its pacing, cuts, and beat structure as a reusable template — or click <strong className="text-white">Add Blueprint JSON</strong>.
                  </p>
                  <div className="pt-2 flex flex-wrap justify-center gap-2">
                    <button
                      type="button"
                      onClick={() => setBpMode("extract")}
                      className="rounded-lg bg-white px-4 py-2 text-xs font-semibold text-zinc-950 hover:bg-zinc-200 cursor-pointer"
                    >
                      + Extract Blueprint from Reel
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setRecipeId("auto");
                        setStudioView("editor");
                      }}
                      className="rounded-lg border border-white/15 bg-[#0c0c0f] px-4 py-2 text-xs font-medium text-zinc-200 hover:border-white/30 cursor-pointer"
                    >
                      Open Engine Directly →
                    </button>
                  </div>
                </div>
              ) : (
                <div className="grid gap-5 sm:grid-cols-2 lg:grid-cols-3">
                  {recipes
                    .filter((r) => selectedVibe === "all" || r.vibeId === selectedVibe)
                    .map((r) => (
                      <div
                        key={r.id}
                        className="flex flex-col overflow-hidden rounded-xl border border-white/[0.08] bg-[#111114] transition hover:border-white/20"
                      >
                        <div className="relative aspect-[9/14] max-h-[260px] w-full overflow-hidden bg-gradient-to-br from-zinc-900 via-[#0d1117] to-zinc-950 flex items-center justify-center">
                          {r.previewUrl && (
                            <video
                              src={r.previewUrl}
                              muted
                              loop
                              playsInline
                              autoPlay
                              onError={(e) => {
                                e.currentTarget.style.display = "none";
                              }}
                              className="h-full w-full object-cover"
                            />
                          )}
                          <div className="pointer-events-none absolute inset-0 flex flex-col justify-between bg-gradient-to-t from-black/80 via-transparent to-black/40 p-3">
                            <div className="flex items-center justify-between">
                              <span className="rounded bg-black/60 px-2 py-0.5 font-mono text-[10px] text-emerald-300 border border-emerald-500/30">
                                {r.paceLabel || r.lifespan}
                              </span>
                              <span className="rounded bg-black/60 px-2 py-0.5 font-mono text-[10px] text-zinc-200">
                                {r.target_sec}s · 9:16
                              </span>
                            </div>
                            <div className="flex items-center gap-1.5 text-[11px] text-zinc-200">
                              <Play className="h-3.5 w-3.5 text-emerald-400" />
                              <span>{r.recommendedClips || "4–8 clips"}</span>
                            </div>
                          </div>
                        </div>

                        <div className="flex flex-1 flex-col justify-between space-y-3 p-4">
                          <div>
                            <h3 className="text-sm font-semibold text-white">{r.name}</h3>
                            <p className="mt-1 text-xs text-zinc-400 line-clamp-2">
                              {r.tagline || "Saved Blueprint template."}
                            </p>
                          </div>

                          <button
                            type="button"
                            onClick={() => {
                              setRecipeId(r.id);
                              setJob(null);
                              setStudioView("editor");
                            }}
                            className="w-full rounded-lg bg-white px-3 py-2 text-xs font-semibold text-zinc-950 transition hover:bg-zinc-200 cursor-pointer"
                          >
                            Use Template →
                          </button>
                        </div>
                      </div>
                    ))}
                </div>
              )}
            </div>
          )}

          {tab === "studio" && studioView === "editor" && (
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-white/[0.07] bg-[#111114] px-4 py-3">
              <button
                type="button"
                onClick={() => setStudioView("vibes")}
                className="inline-flex items-center gap-1.5 text-xs font-medium text-zinc-300 hover:text-white cursor-pointer"
              >
                <ArrowLeft className="h-3.5 w-3.5" />
                <span>Back to Vibe Templates</span>
              </button>
              <span className="text-xs text-zinc-400">
                Selected Template:{" "}
                <strong className="text-white">
                  {recipes.find((r) => r.id === recipeId)?.name || "Auto Smart Pick"}
                </strong>
              </span>
            </div>
          )}

          {tab === "studio" && studioView === "editor" && desktopBridge && (
            <div className="rounded-xl border border-emerald-500/25 bg-emerald-500/[0.05] p-4 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex items-center gap-2 text-xs font-semibold text-emerald-300">
                  <KeyRound className="h-4 w-4" />
                  <span>Desktop Mode (Zero Upload · 20GB+ Local Compute)</span>
                </div>
                {desktopStatus && (
                  <span className="text-[11px] text-emerald-200">{desktopStatus}</span>
                )}
              </div>
              <div className="grid gap-3 sm:grid-cols-3">
                <input
                  type="text"
                  value={licenseKey}
                  onChange={(e) => setLicenseKey(e.target.value)}
                  placeholder="Enter License Key (e.g. REEL-XXXX-XXXX)"
                  className="rounded-lg border border-white/10 bg-[#0c0c0f] px-3 py-2 font-mono text-xs text-white placeholder:text-zinc-500 focus:border-emerald-400/50 focus:outline-none"
                />
                <button
                  type="button"
                  onClick={async () => {
                    const picked = await desktopBridge.pickMediaFiles();
                    if (picked?.length) {
                      setLocalPaths((prev) => [...prev, ...picked].slice(0, 15));
                    }
                  }}
                  className="inline-flex items-center justify-center gap-2 rounded-lg border border-white/15 bg-[#0c0c0f] px-3 py-2 text-xs font-medium text-white hover:border-white/30 cursor-pointer"
                >
                  <FolderOpen className="h-3.5 w-3.5 text-emerald-400" />
                  <span>Pick Clips ({localPaths.length})</span>
                </button>
                {desktopBridge.pickMediaFolder && (
                  <button
                    type="button"
                    onClick={async () => {
                      const picked = await desktopBridge.pickMediaFolder?.();
                      if (picked?.length) {
                        setLocalPaths(picked.slice(0, 15));
                      }
                    }}
                    className="inline-flex items-center justify-center gap-2 rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-xs font-medium text-emerald-200 hover:bg-emerald-500/20 cursor-pointer"
                  >
                    <FolderOpen className="h-3.5 w-3.5 text-emerald-400" />
                    <span>Select Whole Folder</span>
                  </button>
                )}
                <button
                  type="button"
                  onClick={async () => {
                    const picked = await desktopBridge.pickAudioFile();
                    if (picked) setLocalAudioPath(picked);
                  }}
                  className="inline-flex items-center justify-center gap-2 rounded-lg border border-white/15 bg-[#0c0c0f] px-3 py-2 text-xs font-medium text-white hover:border-white/30 cursor-pointer"
                >
                  <Music className="h-3.5 w-3.5 text-emerald-400" />
                  <span>{localAudioPath ? "Custom Audio Selected" : "Pick Local Audio"}</span>
                </button>
              </div>
            </div>
          )}

          {tab === "studio" && studioView === "editor" && (
            <div className="grid gap-6 lg:grid-cols-12">
              {/* Left Editor Controls (Exact ReelGenerator Engine Inputs) */}
              <div className="lg:col-span-7 space-y-5">
                <section className="rounded-xl border border-white/[0.07] bg-[#111114] p-5 space-y-4">
                  <div>
                    <h2 className="text-sm font-semibold text-white">
                      Generate Reel (ReelGenerator Engine)
                    </h2>
                    <p className="text-xs text-zinc-400">
                      Uses your selected blueprint/recipe and local footage folder to sync cuts to music beats.
                    </p>
                  </div>

                  <div>
                    <label className="mb-1.5 block text-[11px] font-medium text-zinc-300">
                      Footage folder path *
                    </label>
                    <div className="flex gap-2">
                      <input
                        type="text"
                        value={folderPath}
                        onChange={(e) => setFolderPath(e.target.value)}
                        placeholder="C:\Users\you\footage\event-2024"
                        className="flex-1 rounded-lg border border-white/10 bg-[#0c0c0f] px-3 py-2.5 text-xs text-white placeholder:text-zinc-500 focus:border-emerald-400/50 focus:outline-none"
                      />
                      {desktopBridge?.pickFolderPath && (
                        <button
                          type="button"
                          onClick={async () => {
                            const picked = await desktopBridge.pickFolderPath?.();
                            if (picked) setFolderPath(picked);
                          }}
                          className="rounded-lg border border-white/15 bg-[#0c0c0f] px-3 py-2 text-xs font-medium text-zinc-200 hover:border-white/30 cursor-pointer"
                        >
                          Browse
                        </button>
                      )}
                    </div>
                  </div>

                  <div>
                    <label className="mb-1.5 block text-[11px] font-medium text-zinc-300">
                      Music file path (beats sync cuts — drop .mp3/.wav in footage folder, or paste path here)
                    </label>
                    <div className="flex gap-2">
                      <input
                        type="text"
                        value={musicPath}
                        onChange={(e) => setMusicPath(e.target.value)}
                        placeholder="C:\Users\you\music\track.mp3  (or put audio file in footage folder)"
                        className="flex-1 rounded-lg border border-white/10 bg-[#0c0c0f] px-3 py-2.5 text-xs text-white placeholder:text-zinc-500 focus:border-emerald-400/50 focus:outline-none"
                      />
                      {desktopBridge?.pickAudioFile && (
                        <button
                          type="button"
                          onClick={async () => {
                            const picked = await desktopBridge.pickAudioFile();
                            if (picked) setMusicPath(picked);
                          }}
                          className="rounded-lg border border-white/15 bg-[#0c0c0f] px-3 py-2 text-xs font-medium text-zinc-200 hover:border-white/30 cursor-pointer"
                        >
                          Browse
                        </button>
                      )}
                    </div>
                  </div>

                  <div className="grid gap-3 sm:grid-cols-2">
                    <div>
                      <label className="mb-1.5 block text-[11px] font-medium text-zinc-300">
                        Brand name
                      </label>
                      <input
                        type="text"
                        value={brandName}
                        onChange={(e) => setBrandName(e.target.value)}
                        placeholder="MyBrand"
                        className="w-full rounded-lg border border-white/10 bg-[#0c0c0f] px-3 py-2.5 text-xs text-white placeholder:text-zinc-500 focus:border-white/30 focus:outline-none"
                      />
                    </div>
                    <div>
                      <label className="mb-1.5 block text-[11px] font-medium text-zinc-300">
                        Recipe ID (optional)
                      </label>
                      <input
                        type="text"
                        value={recipeId === "auto" ? "" : recipeId}
                        onChange={(e) => setRecipeId(e.target.value || "auto")}
                        placeholder="event-recap-v1"
                        className="w-full rounded-lg border border-white/10 bg-[#0c0c0f] px-3 py-2.5 font-mono text-xs text-white placeholder:text-zinc-500 focus:border-white/30 focus:outline-none"
                      />
                    </div>
                  </div>

                  <div className="grid gap-3 sm:grid-cols-2">
                    <div>
                      <label className="mb-1.5 block text-[11px] font-medium text-zinc-300">
                        Hook text (blank = no overlay)
                      </label>
                      <input
                        type="text"
                        value={hook}
                        onChange={(e) => setHook(e.target.value)}
                        placeholder="Sales Hackathon 2024"
                        className="w-full rounded-lg border border-white/10 bg-[#0c0c0f] px-3 py-2.5 text-xs text-white placeholder:text-zinc-500 focus:border-white/30 focus:outline-none"
                      />
                    </div>
                    <div>
                      <label className="mb-1.5 block text-[11px] font-medium text-zinc-300">
                        CTA text (blank = no footer)
                      </label>
                      <input
                        type="text"
                        value={cta}
                        onChange={(e) => setCta(e.target.value)}
                        placeholder="Follow @brand for more"
                        className="w-full rounded-lg border border-white/10 bg-[#0c0c0f] px-3 py-2.5 text-xs text-white placeholder:text-zinc-500 focus:border-white/30 focus:outline-none"
                      />
                    </div>
                  </div>

                  <button
                    type="button"
                    disabled={submitting || (!folderPath.trim() && !desktopBridge)}
                    onClick={() => startRender()}
                    className="w-full rounded-lg bg-white px-4 py-2.5 text-xs font-semibold text-zinc-950 hover:bg-zinc-200 disabled:opacity-50 transition cursor-pointer"
                  >
                    {submitting ? "Generating..." : "Generate Reel"}
                  </button>
                </section>
              </div>

              {/* Right 9:16 Preview & Output */}
              <div className="lg:col-span-5">
                <div className="sticky top-20 rounded-xl border border-white/[0.07] bg-[#111114] p-5 space-y-4">
                  {(() => {
                    const selectedTemplate = recipes.find((r) => r.id === recipeId);
                    return (
                      <>
                        <div className="flex items-center justify-between">
                          <span className="text-xs font-semibold text-white">
                            {job?.status === "COMPLETED"
                              ? "Your Generated 9:16 Reel"
                              : selectedTemplate
                                ? `Template Preview · ${selectedTemplate.name}`
                                : "9:16 Output Preview"}
                          </span>
                          {job ? (
                            <span className="rounded-md bg-white/[0.06] px-2 py-0.5 text-[10px] font-mono text-zinc-300">
                              {job.status} · {job.progress}%
                            </span>
                          ) : selectedTemplate ? (
                            <span className="rounded-md border border-emerald-500/30 bg-emerald-500/10 px-2 py-0.5 text-[10px] font-mono text-emerald-300">
                              Reference · {selectedTemplate.target_sec}s
                            </span>
                          ) : null}
                        </div>

                        <div className="mx-auto aspect-[9/16] max-w-[270px] overflow-hidden rounded-2xl border border-white/10 bg-[#09090b] flex items-center justify-center">
                          {job?.status === "COMPLETED" && job.outputFile ? (
                            <video
                              key={job.id}
                              src={job.outputFile}
                              controls
                              playsInline
                              className="h-full w-full object-cover"
                            />
                          ) : job && (job.status === "QUEUED" || job.status === "PROCESSING") ? (
                            <div className="p-6 text-center space-y-3">
                              <Loader2 className="mx-auto h-7 w-7 animate-spin text-emerald-400" />
                              <p className="text-xs font-medium text-white">{job.stage}</p>
                              <div className="h-1.5 w-44 mx-auto overflow-hidden rounded-full bg-white/10">
                                <div
                                  className="h-full bg-emerald-400 transition-all duration-300"
                                  style={{ width: `${Math.max(5, job.progress)}%` }}
                                />
                              </div>
                            </div>
                          ) : job?.status === "FAILED" ? (
                            <div className="p-6 text-center space-y-2">
                              <p className="text-xs font-medium text-red-300">Render Failed</p>
                              <p className="text-[11px] text-zinc-400">{job.errorMessage}</p>
                            </div>
                          ) : selectedTemplate?.previewUrl ? (
                            <video
                              key={selectedTemplate.id}
                              src={selectedTemplate.previewUrl}
                              controls
                              playsInline
                              loop
                              className="h-full w-full object-cover"
                            />
                          ) : (
                            <div className="p-6 text-center space-y-2">
                              <Film className="mx-auto h-8 w-8 text-zinc-600" />
                              <p className="text-xs text-zinc-400">
                                Select a footage folder and click{" "}
                                <strong className="text-white">Generate Reel</strong>
                              </p>
                            </div>
                          )}
                        </div>
                      </>
                    );
                  })()}

                  {job?.status === "COMPLETED" && job.outputFile && (
                    <div className="space-y-2.5">
                      <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-white/[0.06] bg-[#0c0c0f] px-3 py-2 text-[11px] text-zinc-300">
                        <span className="truncate font-mono text-[10px] text-zinc-200">
                          {job.recipeId || job.style}
                        </span>
                        <span>{job.cutCount} cuts</span>
                        <span>{job.durationSec?.toFixed(1)}s</span>
                        <span className="text-emerald-400">
                          {job.spikeSynced ? "Beat-Synced" : "Auto-Paced"}
                        </span>
                      </div>

                      <div className="grid grid-cols-2 gap-2">
                        <a
                          href={`${job.outputFile}?download=1`}
                          className="inline-flex items-center justify-center gap-1.5 rounded-lg bg-white px-3 py-2 text-xs font-semibold text-zinc-950 hover:bg-zinc-200 transition"
                        >
                          <Download className="h-3.5 w-3.5" />
                          <span>Download MP4</span>
                        </a>
                        <button
                          type="button"
                          onClick={() =>
                            startRender(Math.floor(Math.random() * 900000) + 100000)
                          }
                          className="inline-flex items-center justify-center gap-1.5 rounded-lg border border-white/10 bg-[#0c0c0f] px-3 py-2 text-xs font-medium text-white hover:bg-white/[0.06] transition cursor-pointer"
                        >
                          <RefreshCw className="h-3.5 w-3.5" />
                          <span>Remix Cut</span>
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              </div>
            </div>
          )}

          {tab === "account" && (
            <div className="space-y-6">
              <div className="rounded-xl border border-white/[0.07] bg-[#111114] p-6 space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <h2 className="text-sm font-semibold text-white">Account &amp; Quota Settings</h2>
                    <p className="text-xs text-zinc-400">
                      Your cloud subscription, device bindings, and login credentials.
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={handleSignOut}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-white/15 bg-[#0c0c0f] px-3 py-1.5 text-xs text-zinc-200 hover:border-white/30 cursor-pointer"
                  >
                    <LogOut className="h-3.5 w-3.5" />
                    <span>Sign Out</span>
                  </button>
                </div>

                {authUser ? (
                  <div className="grid gap-4 sm:grid-cols-3">
                    <div className="rounded-lg border border-white/[0.06] bg-[#0c0c0f] p-4">
                      <div className="text-[11px] text-zinc-400">Creator</div>
                      <div className="mt-1 text-sm font-semibold text-white">{authUser.name}</div>
                      <div className="text-xs text-zinc-400">{authUser.email}</div>
                    </div>
                    <div className="rounded-lg border border-white/[0.06] bg-[#0c0c0f] p-4">
                      <div className="text-[11px] text-zinc-400">Plan &amp; Monthly Quota</div>
                      <div className="mt-1 text-sm font-semibold uppercase text-emerald-400">
                        {authUser.plan} · {authUser.usedThisMonth} / {authUser.monthlyLimit}
                      </div>
                      <div className="mt-1 font-mono text-[11px] text-zinc-400">
                        {authUser.licenseKey || licenseKey}
                      </div>
                    </div>
                    <div className="rounded-lg border border-white/[0.06] bg-[#0c0c0f] p-4">
                      <div className="text-[11px] text-zinc-400">Bound Devices</div>
                      <div className="mt-1 text-sm font-semibold text-white">
                        {authUser.devices?.length ?? 1} / {authUser.maxDevices ?? 2}
                      </div>
                      <div className="text-xs text-zinc-500">Managed by Cloud Control</div>
                    </div>
                  </div>
                ) : (
                  <p className="text-xs text-zinc-400">
                    Currently in Web Demo Mode. Sign out and log in with your Email &amp; Password or License Key to view your cloud quota.
                  </p>
                )}
              </div>

              {authUser && (
                <div className="rounded-xl border border-white/[0.07] bg-[#111114] p-6 space-y-4">
                  <div className="flex items-center justify-between">
                    <h3 className="text-sm font-semibold text-white">My Generated Reels &amp; History</h3>
                    <span className="text-xs text-zinc-400">{myHistory.length} reels</span>
                  </div>
                  {myHistory.length === 0 ? (
                    <p className="text-xs text-zinc-500">No generated reels recorded yet.</p>
                  ) : (
                    <div className="divide-y divide-white/[0.06]">
                      {myHistory.map((h) => (
                        <div
                          key={h.id}
                          className="flex flex-wrap items-center justify-between gap-2 py-2.5 text-xs"
                        >
                          <div>
                            <span className="font-medium text-white">{h.templateName}</span>
                            {h.brandName && (
                              <span className="ml-2 text-zinc-400">({h.brandName})</span>
                            )}
                            {h.outputPath && (
                              <div className="font-mono text-[10px] text-zinc-500 truncate max-w-md">
                                {h.outputPath}
                              </div>
                            )}
                          </div>
                          <div className="font-mono text-[11px] text-zinc-400">
                            {h.status} · {new Date(h.createdAt).toLocaleString()}
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}

              {authUser && (
                <form
                  onSubmit={handleChangePassword}
                  className="rounded-xl border border-white/[0.07] bg-[#111114] p-6 space-y-4 max-w-lg"
                >
                  <h3 className="text-sm font-semibold text-white">
                    {authUser.hasPassword ? "Change Password" : "Set Account Password"}
                  </h3>
                  {pwdMsg && (
                    <div className="rounded-lg border border-white/10 bg-[#0c0c0f] px-3 py-2 text-xs text-emerald-300">
                      {pwdMsg}
                    </div>
                  )}
                  {authUser.hasPassword && (
                    <input
                      type="password"
                      required
                      value={curPwd}
                      onChange={(e) => setCurPwd(e.target.value)}
                      placeholder="Current Password"
                      className="w-full rounded-lg border border-white/10 bg-[#0c0c0f] px-3 py-2 text-xs text-white placeholder:text-zinc-500 focus:outline-none"
                    />
                  )}
                  <input
                    type="password"
                    required
                    minLength={6}
                    value={newPwd}
                    onChange={(e) => setNewPwd(e.target.value)}
                    placeholder="New Password (min 6 characters)"
                    className="w-full rounded-lg border border-white/10 bg-[#0c0c0f] px-3 py-2 text-xs text-white placeholder:text-zinc-500 focus:outline-none"
                  />
                  <button
                    type="submit"
                    className="rounded-lg bg-white px-4 py-2 text-xs font-semibold text-zinc-950 hover:bg-zinc-200 cursor-pointer"
                  >
                    Save Password
                  </button>
                </form>
              )}
            </div>
          )}

          {tab === "pricing" && (
            <div className="space-y-6">
              <div className="flex items-center justify-between">
                <p className="text-xs text-zinc-400">
                  Ready-to-sell subscription tiers for content creators &amp; agencies.
                </p>
                <div className="inline-flex rounded-lg border border-white/10 bg-[#111114] p-0.5 text-xs">
                  {(["INR", "USD"] as const).map((c) => (
                    <button
                      key={c}
                      type="button"
                      onClick={() => setCurrency(c)}
                      className={`rounded-md px-3 py-1 font-medium cursor-pointer ${
                        currency === c ? "bg-white text-black" : "text-zinc-400"
                      }`}
                    >
                      {c}
                    </button>
                  ))}
                </div>
              </div>

              <div className="grid gap-4 md:grid-cols-3">
                {CREATOR_PLANS.map((plan) => (
                  <div
                    key={plan.id}
                    className={`rounded-xl border p-5 flex flex-col justify-between space-y-5 ${
                      plan.id === "pro"
                        ? "border-white/25 bg-[#141418]"
                        : "border-white/[0.07] bg-[#111114]"
                    }`}
                  >
                    <div className="space-y-3">
                      <div className="flex items-center justify-between">
                        <h3 className="text-sm font-semibold text-white">
                          {plan.name}
                        </h3>
                        {plan.id === "pro" && (
                          <span className="rounded bg-emerald-400/15 px-2 py-0.5 text-[10px] font-medium text-emerald-400">
                            Popular
                          </span>
                        )}
                      </div>
                      <p className="text-2xl font-semibold tracking-tight text-white tabular-nums">
                        {currency === "INR"
                          ? `₹${plan.priceInr.toLocaleString("en-IN")}`
                          : `$${plan.priceUsd}`}
                        <span className="text-xs font-normal text-zinc-400">/mo</span>
                      </p>
                      <p className="text-xs text-zinc-400">{plan.tagline}</p>
                      <ul className="space-y-2 pt-2">
                        {plan.features.map((feat) => (
                          <li
                            key={feat}
                            className="flex items-start gap-2 text-xs text-zinc-200"
                          >
                            <Check className="h-3.5 w-3.5 text-emerald-400 shrink-0 mt-0.5" />
                            <span>{feat}</span>
                          </li>
                        ))}
                      </ul>
                    </div>

                    <button
                      type="button"
                      onClick={() => setTab("studio")}
                      className={`w-full rounded-lg py-2 text-xs font-semibold transition cursor-pointer ${
                        plan.id === "pro"
                          ? "bg-white text-zinc-950 hover:bg-zinc-200"
                          : "border border-white/10 bg-[#0c0c0f] text-white hover:bg-white/[0.06]"
                      }`}
                    >
                      Launch in Studio
                    </button>
                  </div>
                ))}
              </div>
            </div>
          )}

          {tab === "api" && (
            <div className="rounded-xl border border-white/[0.07] bg-[#111114] p-6 space-y-4">
              <div className="flex items-center justify-between">
                <div>
                  <h2 className="text-sm font-semibold text-white">
                    Commercial Render API (POST /api/render)
                  </h2>
                  <p className="text-xs text-zinc-400">
                    Set <code className="text-zinc-200">CREATOR_API_KEYS</code> in{" "}
                    <code className="text-zinc-200">.env</code> to sell API access per customer.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={async () => {
                    await navigator.clipboard.writeText(curlSnippet);
                    setCopiedCurl(true);
                    setTimeout(() => setCopiedCurl(false), 2000);
                  }}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-white/10 bg-[#0c0c0f] px-3 py-1.5 text-xs text-white hover:bg-white/[0.06] cursor-pointer"
                >
                  <Copy className="h-3.5 w-3.5" />
                  <span>{copiedCurl ? "Copied" : "Copy cURL"}</span>
                </button>
              </div>
              <pre className="overflow-x-auto rounded-xl border border-white/[0.06] bg-[#09090b] p-4 font-mono text-xs text-zinc-300">
                {curlSnippet}
              </pre>
            </div>
          )}
        </main>
      </div>
    </div>
  );
}
