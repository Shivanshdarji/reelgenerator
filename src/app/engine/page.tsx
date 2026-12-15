"use client";

import { useState, useEffect, useRef, useCallback } from "react";

type JobStatus = "idle" | "submitting" | "queued" | "processing" | "completed" | "failed";

interface JobState {
  jobId: string | null;
  status: JobStatus;
  progress: number;
  stage: string;
  error: string | null;
  clipCount: number;
  downloadUrl: string | null;
}

export default function EnginePage() {
  const [folderPath, setFolderPath] = useState("");
  const [brandName, setBrandName] = useState("");
  const [hook, setHook] = useState("");
  const [cta, setCta] = useState("");
  const [recipeId, setRecipeId] = useState("");

  const [job, setJob] = useState<JobState>({
    jobId: null,
    status: "idle",
    progress: 0,
    stage: "",
    error: null,
    clipCount: 0,
    downloadUrl: null,
  });

  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const stopPolling = useCallback(() => {
    if (pollRef.current) {
      clearInterval(pollRef.current);
      pollRef.current = null;
    }
  }, []);

  useEffect(() => () => stopPolling(), [stopPolling]);

  const pollJob = useCallback(
    (jobId: string) => {
      stopPolling();
      pollRef.current = setInterval(async () => {
        try {
          const res = await fetch(`/api/render/${jobId}`);
          if (!res.ok) return;
          const data = await res.json();
          const j = data.job;

          if (j.status === "COMPLETED") {
            setJob((prev) => ({
              ...prev,
              status: "completed",
              progress: 100,
              stage: j.stage || "Done",
              downloadUrl: `/api/render/${jobId}/download?download=1`,
            }));
            stopPolling();
          } else if (j.status === "FAILED") {
            setJob((prev) => ({
              ...prev,
              status: "failed",
              stage: j.stage || "Failed",
              error: j.errorMessage || "Render failed",
            }));
            stopPolling();
          } else {
            setJob((prev) => ({
              ...prev,
              status: j.status === "QUEUED" ? "queued" : "processing",
              progress: j.progress || 0,
              stage: j.stage || "Working...",
            }));
          }
        } catch {
          // ignore transient fetch errors
        }
      }, 1500);
    },
    [stopPolling]
  );

  async function handleGenerate() {
    if (!folderPath.trim()) return;

    setJob({
      jobId: null,
      status: "submitting",
      progress: 0,
      stage: "Submitting...",
      error: null,
      clipCount: 0,
      downloadUrl: null,
    });

    try {
      const res = await fetch("/api/engine/generate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          folderPath: folderPath.trim(),
          brandName: brandName.trim() || "MyBrand",
          hook: hook.trim(),
          cta: cta.trim(),
          recipeId: recipeId.trim() || undefined,
        }),
      });

      const data = await res.json();

      if (!res.ok) {
        setJob((prev) => ({
          ...prev,
          status: "failed",
          error: data.error || "Request failed",
          stage: "",
        }));
        return;
      }

      setJob((prev) => ({
        ...prev,
        jobId: data.jobId,
        status: "queued",
        stage: "Queued...",
        clipCount: data.clipCount,
      }));

      pollJob(data.jobId);
    } catch (err) {
      setJob((prev) => ({
        ...prev,
        status: "failed",
        error: err instanceof Error ? err.message : "Network error",
        stage: "",
      }));
    }
  }

  const isRunning = ["submitting", "queued", "processing"].includes(job.status);

  return (
    <div className="min-h-screen bg-[#09090b] text-zinc-100 p-8">
      <div className="max-w-2xl mx-auto">
        <h1 className="text-3xl font-bold mb-2">Reel Engine</h1>
        <p className="text-zinc-400 mb-8">
          Point to a folder of event footage. Engine picks clips, plans cuts, renders reel.
        </p>

        {/* Form */}
        <div className="space-y-4 mb-8">
          <div>
            <label className="block text-sm text-zinc-400 mb-1">Footage folder path *</label>
            <input
              type="text"
              value={folderPath}
              onChange={(e) => setFolderPath(e.target.value)}
              placeholder="C:\Users\you\footage\event-2024"
              className="w-full bg-zinc-900 border border-zinc-700 rounded-lg px-4 py-3 text-zinc-100 placeholder-zinc-600 focus:outline-none focus:border-zinc-500"
              disabled={isRunning}
            />
          </div>

          <div className="grid grid-cols-2 gap-4">
            <div>
              <label className="block text-sm text-zinc-400 mb-1">Brand name</label>
              <input
                type="text"
                value={brandName}
                onChange={(e) => setBrandName(e.target.value)}
                placeholder="MyBrand"
                className="w-full bg-zinc-900 border border-zinc-700 rounded-lg px-4 py-3 text-zinc-100 placeholder-zinc-600 focus:outline-none focus:border-zinc-500"
                disabled={isRunning}
              />
            </div>
            <div>
              <label className="block text-sm text-zinc-400 mb-1">Recipe ID (optional)</label>
              <input
                type="text"
                value={recipeId}
                onChange={(e) => setRecipeId(e.target.value)}
                placeholder="event-recap-v1"
                className="w-full bg-zinc-900 border border-zinc-700 rounded-lg px-4 py-3 text-zinc-100 placeholder-zinc-600 focus:outline-none focus:border-zinc-500"
                disabled={isRunning}
              />
            </div>
          </div>

          <div className="grid grid-cols-2 gap-4">
            <div>
              <label className="block text-sm text-zinc-400 mb-1">Hook text (optional)</label>
              <input
                type="text"
                value={hook}
                onChange={(e) => setHook(e.target.value)}
                placeholder="Sales Hackathon 2024"
                className="w-full bg-zinc-900 border border-zinc-700 rounded-lg px-4 py-3 text-zinc-100 placeholder-zinc-600 focus:outline-none focus:border-zinc-500"
                disabled={isRunning}
              />
            </div>
            <div>
              <label className="block text-sm text-zinc-400 mb-1">CTA text (optional)</label>
              <input
                type="text"
                value={cta}
                onChange={(e) => setCta(e.target.value)}
                placeholder="Follow @brand for more"
                className="w-full bg-zinc-900 border border-zinc-700 rounded-lg px-4 py-3 text-zinc-100 placeholder-zinc-600 focus:outline-none focus:border-zinc-500"
                disabled={isRunning}
              />
            </div>
          </div>

          <button
            onClick={handleGenerate}
            disabled={isRunning || !folderPath.trim()}
            className="w-full bg-white text-black font-semibold py-3 rounded-lg hover:bg-zinc-200 disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
          >
            {isRunning ? "Generating..." : "Generate Reel"}
          </button>
        </div>

        {/* Progress */}
        {job.status !== "idle" && (
          <div className="bg-zinc-900 border border-zinc-800 rounded-xl p-6">
            {/* Progress bar */}
            {isRunning && (
              <div className="mb-4">
                <div className="flex justify-between text-sm mb-2">
                  <span className="text-zinc-400">{job.stage}</span>
                  <span className="text-zinc-500">{job.progress}%</span>
                </div>
                <div className="w-full bg-zinc-800 rounded-full h-2">
                  <div
                    className="bg-white h-2 rounded-full transition-all duration-500"
                    style={{ width: `${job.progress}%` }}
                  />
                </div>
                {job.clipCount > 0 && (
                  <p className="text-xs text-zinc-500 mt-2">
                    {job.clipCount} clips detected
                  </p>
                )}
              </div>
            )}

            {/* Completed */}
            {job.status === "completed" && job.downloadUrl && (
              <div className="text-center">
                <div className="text-2xl mb-2">Done</div>
                <p className="text-zinc-400 mb-4">Your reel is ready</p>

                {/* Video preview */}
                <video
                  src={job.downloadUrl.replace("?download=1", "")}
                  controls
                  className="w-full max-w-sm mx-auto rounded-lg mb-4"
                  style={{ aspectRatio: "9/16" }}
                />

                <a
                  href={job.downloadUrl}
                  className="inline-block bg-white text-black font-semibold px-8 py-3 rounded-lg hover:bg-zinc-200 transition-colors"
                >
                  Download MP4
                </a>
              </div>
            )}

            {/* Failed */}
            {job.status === "failed" && (
              <div className="text-center">
                <div className="text-2xl mb-2 text-red-400">Failed</div>
                <p className="text-zinc-400">{job.error}</p>
                <button
                  onClick={() =>
                    setJob({
                      jobId: null,
                      status: "idle",
                      progress: 0,
                      stage: "",
                      error: null,
                      clipCount: 0,
                      downloadUrl: null,
                    })
                  }
                  className="mt-4 text-sm text-zinc-500 hover:text-zinc-300 underline"
                >
                  Try again
                </button>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
