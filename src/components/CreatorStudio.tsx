"use client";

import { useEffect, useState } from "react";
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
} from "lucide-react";
import { BUILTIN_CAFE_TRACKS } from "@/engine/builtin-audio";
import { CREATOR_PLANS, type CreatorRenderJob } from "@/engine/types";
import type { ColorLook, MotionStyle } from "@/engine/motion-planner";

type StudioTab = "studio" | "pricing" | "api";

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

export function CreatorStudio() {
  const [tab, setTab] = useState<StudioTab>("studio");
  const [mobileMenu, setMobileMenu] = useState(false);

  // Inputs
  const [clips, setClips] = useState<File[]>([]);
  const [audioFile, setAudioFile] = useState<File | null>(null);
  const [builtinTrackId, setBuiltinTrackId] = useState<string>("indie-groove");
  const [brandName, setBrandName] = useState("");
  const [hook, setHook] = useState("");
  const [captions, setCaptions] = useState("");
  const [cta, setCta] = useState("");
  const [style, setStyle] = useState<MotionStyle | "auto">("auto");
  const [recipeId, setRecipeId] = useState<string>("auto");
  const [recipes, setRecipes] = useState<
    Array<{ id: string; name: string; lifespan: string; target_sec: number }>
  >([]);
  const [look, setLook] = useState<ColorLook | "auto">("warm-cafe");
  const [accentColor, setAccentColor] = useState("#10B981");

  // Render state
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [job, setJob] = useState<CreatorRenderJob | null>(null);
  const [currency, setCurrency] = useState<"INR" | "USD">("INR");
  const [copiedCurl, setCopiedCurl] = useState(false);

  useEffect(() => {
    fetch("/api/tracks")
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (d?.recipes) setRecipes(d.recipes);
      })
      .catch(() => {});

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

  async function startRender(customSeed?: number) {
    if (clips.length === 0) {
      setError("Upload at least 1 video or photo clip to render.");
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

      <div className="border-t border-white/[0.06] p-3">
        <div className="rounded-lg border border-emerald-400/20 bg-emerald-400/[0.06] px-3 py-2 text-[11px] text-emerald-400">
          1080×1920 MP4 · Sequential Queue
        </div>
      </div>
    </div>
  );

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

          {tab === "studio" && (
            <button
              type="button"
              disabled={submitting || clips.length === 0}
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

          {tab === "studio" && (
            <div className="grid gap-6 lg:grid-cols-12">
              {/* Left Editor Controls */}
              <div className="lg:col-span-7 space-y-5">
                {/* 1. Clips Upload */}
                <section className="rounded-xl border border-white/[0.07] bg-[#111114] p-5 space-y-4">
                  <div className="flex items-center justify-between">
                    <div>
                      <h2 className="text-sm font-semibold text-white">
                        1. Clips &amp; Photos
                      </h2>
                      <p className="text-xs text-zinc-400">
                        Upload 1–15 MP4, MOV, WebM, JPG, PNG, or WebP files.
                      </p>
                    </div>
                    <span className="text-xs font-mono text-zinc-400">
                      {clips.length} selected
                    </span>
                  </div>

                  <label className="flex flex-col items-center justify-center rounded-xl border border-dashed border-white/15 bg-[#0c0c0f] p-6 text-center hover:border-white/30 transition cursor-pointer">
                    <Upload className="h-6 w-6 text-zinc-400" />
                    <span className="mt-2 text-xs font-medium text-white">
                      Click to add videos or photos
                    </span>
                    <input
                      type="file"
                      multiple
                      accept="video/mp4,video/quicktime,video/webm,image/jpeg,image/png,image/webp"
                      className="hidden"
                      onChange={(e) => {
                        const files = Array.from(e.target.files ?? []);
                        if (files.length > 0) {
                          setClips((prev) => [...prev, ...files].slice(0, 15));
                        }
                      }}
                    />
                  </label>

                  {clips.length > 0 && (
                    <div className="space-y-1.5">
                      {clips.map((file, idx) => (
                        <div
                          key={`${file.name}-${idx}`}
                          className="flex items-center justify-between rounded-lg border border-white/[0.06] bg-[#0c0c0f] px-3 py-2 text-xs"
                        >
                          <span className="truncate text-zinc-200">{file.name}</span>
                          <button
                            type="button"
                            onClick={() =>
                              setClips((prev) => prev.filter((_, i) => i !== idx))
                            }
                            className="text-zinc-500 hover:text-red-400 cursor-pointer"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                </section>

                {/* 2. Music & Beat-Sync */}
                <section className="rounded-xl border border-white/[0.07] bg-[#111114] p-5 space-y-4">
                  <div>
                    <h2 className="text-sm font-semibold text-white flex items-center gap-2">
                      <Music className="h-4 w-4 text-emerald-400" />
                      <span>2. Audio &amp; Beat-Sync</span>
                    </h2>
                    <p className="text-xs text-zinc-400">
                      Upload custom music (MP3/WAV/M4A) or use a built-in beat-locked track.
                    </p>
                  </div>

                  <div className="grid gap-3 sm:grid-cols-2">
                    <div>
                      <label className="mb-1.5 block text-[11px] text-zinc-400">
                        Built-in Royalty-Free Track
                      </label>
                      <select
                        value={audioFile ? "" : builtinTrackId}
                        onChange={(e) => {
                          setAudioFile(null);
                          setBuiltinTrackId(e.target.value);
                        }}
                        className="w-full rounded-lg border border-white/10 bg-[#0c0c0f] px-3 py-2 text-xs text-white focus:border-white/30 focus:outline-none"
                      >
                        {BUILTIN_CAFE_TRACKS.map((t) => (
                          <option key={t.id} value={t.id}>
                            {t.label}
                          </option>
                        ))}
                      </select>
                    </div>

                    <div>
                      <label className="mb-1.5 block text-[11px] text-zinc-400">
                        Or Upload Custom Audio
                      </label>
                      <label className="flex items-center justify-between rounded-lg border border-white/10 bg-[#0c0c0f] px-3 py-2 text-xs text-zinc-300 hover:border-white/25 cursor-pointer">
                        <span className="truncate">
                          {audioFile ? audioFile.name : "Choose MP3 / WAV / M4A"}
                        </span>
                        <Upload className="h-3.5 w-3.5 shrink-0 text-zinc-400" />
                        <input
                          type="file"
                          accept="audio/mpeg,audio/mp3,audio/wav,audio/mp4,audio/aac,.mp3,.mpeg,.mpga,.wav,.m4a,.aac"
                          className="hidden"
                          onChange={(e) => setAudioFile(e.target.files?.[0] ?? null)}
                        />
                      </label>
                    </div>
                  </div>
                </section>

                {/* 3. Format, Color & Captions */}
                <section className="rounded-xl border border-white/[0.07] bg-[#111114] p-5 space-y-4">
                  <h2 className="text-sm font-semibold text-white">
                    3. Style, Look &amp; Captions
                  </h2>

                  <div className="grid gap-3 sm:grid-cols-3">
                    <div>
                      <label className="mb-1.5 block text-[11px] text-zinc-400">
                        Trend Recipe (JSON)
                      </label>
                      <select
                        value={recipeId}
                        onChange={(e) => setRecipeId(e.target.value)}
                        className="w-full rounded-lg border border-white/10 bg-[#0c0c0f] px-3 py-2 text-xs text-white focus:border-white/30 focus:outline-none"
                      >
                        <option value="auto">Auto-Pick Best Recipe</option>
                        {recipes.map((r) => (
                          <option key={r.id} value={r.id}>
                            {r.name} ({r.lifespan})
                          </option>
                        ))}
                      </select>
                    </div>

                    <div>
                      <label className="mb-1.5 block text-[11px] text-zinc-400">
                        Layout / Motion Override
                      </label>
                      <select
                        value={style}
                        onChange={(e) => setStyle(e.target.value as MotionStyle | "auto")}
                        className="w-full rounded-lg border border-white/10 bg-[#0c0c0f] px-3 py-2 text-xs text-white focus:border-white/30 focus:outline-none"
                      >
                        {STYLE_OPTIONS.map((opt) => (
                          <option key={opt.id} value={opt.id}>
                            {opt.label}
                          </option>
                        ))}
                      </select>
                    </div>

                    <div>
                      <label className="mb-1.5 block text-[11px] text-zinc-400">
                        Color Grade
                      </label>
                      <select
                        value={look}
                        onChange={(e) => setLook(e.target.value as ColorLook | "auto")}
                        className="w-full rounded-lg border border-white/10 bg-[#0c0c0f] px-3 py-2 text-xs text-white focus:border-white/30 focus:outline-none"
                      >
                        {LOOK_OPTIONS.map((opt) => (
                          <option key={opt.id} value={opt.id}>
                            {opt.label}
                          </option>
                        ))}
                      </select>
                    </div>
                  </div>

                  <div className="grid gap-3 sm:grid-cols-3">
                    <div>
                      <label className="mb-1.5 block text-[11px] text-zinc-400">
                        Creator Handle
                      </label>
                      <input
                        value={brandName}
                        onChange={(e) => setBrandName(e.target.value)}
                        placeholder="e.g. @nodoubtcafe"
                        className="w-full rounded-lg border border-white/10 bg-[#0c0c0f] px-3 py-2 text-xs text-white placeholder-zinc-500 focus:border-white/30 focus:outline-none"
                      />
                    </div>
                    <div className="sm:col-span-2">
                      <label className="mb-1.5 block text-[11px] text-zinc-400">
                        Opening Hook (0–2.5s)
                      </label>
                      <input
                        value={hook}
                        onChange={(e) => setHook(e.target.value)}
                        className="w-full rounded-lg border border-white/10 bg-[#0c0c0f] px-3 py-2 text-xs text-white focus:border-white/30 focus:outline-none"
                      />
                    </div>
                  </div>

                  <div>
                    <label className="mb-1.5 block text-[11px] text-zinc-400">
                      On-Screen Beat Captions (one per line)
                    </label>
                    <textarea
                      rows={3}
                      value={captions}
                      onChange={(e) => setCaptions(e.target.value)}
                      className="w-full rounded-lg border border-white/10 bg-[#0c0c0f] px-3 py-2 text-xs text-white focus:border-white/30 focus:outline-none"
                    />
                  </div>

                  <div className="grid gap-3 sm:grid-cols-3">
                    <div className="sm:col-span-2">
                      <label className="mb-1.5 block text-[11px] text-zinc-400">
                        Outro Call-To-Action
                      </label>
                      <input
                        value={cta}
                        onChange={(e) => setCta(e.target.value)}
                        className="w-full rounded-lg border border-white/10 bg-[#0c0c0f] px-3 py-2 text-xs text-white focus:border-white/30 focus:outline-none"
                      />
                    </div>
                    <div>
                      <label className="mb-1.5 block text-[11px] text-zinc-400">
                        Accent Color
                      </label>
                      <input
                        type="color"
                        value={accentColor}
                        onChange={(e) => setAccentColor(e.target.value)}
                        className="h-9 w-full rounded-lg border border-white/10 bg-[#0c0c0f] px-1 py-1 cursor-pointer"
                      />
                    </div>
                  </div>
                </section>
              </div>

              {/* Right 9:16 Preview & Output */}
              <div className="lg:col-span-5">
                <div className="sticky top-20 rounded-xl border border-white/[0.07] bg-[#111114] p-5 space-y-4">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-semibold text-white">
                      9:16 Output Preview
                    </span>
                    {job && (
                      <span className="rounded-md bg-white/[0.06] px-2 py-0.5 text-[10px] font-mono text-zinc-300">
                        {job.status} · {job.progress}%
                      </span>
                    )}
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
                    ) : (
                      <div className="p-6 text-center space-y-2">
                        <Film className="mx-auto h-8 w-8 text-zinc-600" />
                        <p className="text-xs text-zinc-400">
                          Upload clips and click{" "}
                          <strong className="text-white">Render 9:16 Reel</strong>
                        </p>
                      </div>
                    )}
                  </div>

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
