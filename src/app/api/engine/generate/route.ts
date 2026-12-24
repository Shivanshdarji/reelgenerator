import { NextRequest, NextResponse } from "next/server";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { enqueueCreatorRender } from "@/engine/render-queue";
import type { CreatorReelScript } from "@/engine/types";

export const runtime = "nodejs";
export const maxDuration = 300;

const VIDEO_EXTS = new Set([".mp4", ".mov", ".avi", ".mkv", ".webm", ".m4v", ".mts"]);
const IMAGE_EXTS = new Set([".jpg", ".jpeg", ".png", ".webp", ".avif", ".bmp"]);
const AUDIO_EXTS = new Set([".mp3", ".wav", ".m4a", ".aac", ".ogg", ".flac"]);

function isMedia(f: string) {
  const ext = path.extname(f).toLowerCase();
  return VIDEO_EXTS.has(ext) || IMAGE_EXTS.has(ext);
}

function isAudio(f: string) {
  return AUDIO_EXTS.has(path.extname(f).toLowerCase());
}

export async function POST(req: NextRequest) {
  try {
    const body = await req.json();
    const folderPath: string = body.folderPath?.trim();
    const brandName: string = (body.brandName || "MyBrand").trim().slice(0, 60);
    const hook: string = (body.hook ?? "").trim().slice(0, 120);
    const cta: string = (body.cta ?? "").trim().slice(0, 120);
    const recipeId: string | null = body.recipeId?.trim() || null;
    const musicPath: string | null = body.musicPath?.trim() || null;

    if (!folderPath) {
      return NextResponse.json({ error: "folderPath is required" }, { status: 400 });
    }

    // Validate folder exists
    let stat;
    try {
      stat = await fs.stat(folderPath);
    } catch {
      return NextResponse.json({ error: `Folder not found: ${folderPath}` }, { status: 400 });
    }
    if (!stat.isDirectory()) {
      return NextResponse.json({ error: `Not a directory: ${folderPath}` }, { status: 400 });
    }

    // Scan for media files
    const entries = await fs.readdir(folderPath);
    const clipPaths = entries
      .filter(f => isMedia(f))
      .sort()
      .map(f => path.join(folderPath, f));

    if (clipPaths.length === 0) {
      return NextResponse.json({ error: "No media files found in folder" }, { status: 400 });
    }

    // Resolve music: explicit path > auto-detect in folder
    let resolvedMusic = musicPath;
    if (resolvedMusic) {
      try {
        const ms = await fs.stat(resolvedMusic);
        if (!ms.isFile()) resolvedMusic = null;
      } catch {
        return NextResponse.json({ error: `Music file not found: ${resolvedMusic}` }, { status: 400 });
      }
    }
    if (!resolvedMusic) {
      const audioFile = entries.find(f => isAudio(f));
      if (audioFile) {
        resolvedMusic = path.join(folderPath, audioFile);
      } else if (recipeId) {
        const safeId = recipeId.replace(/[^a-zA-Z0-9_-]/g, "");
        const tplPreview = path.resolve(process.cwd(), "storage", "previews", `${safeId}.mp4`);
        try {
          await fs.access(tplPreview);
          resolvedMusic = tplPreview;
        } catch {
          // no preview audio fallback
        }
      }
    }

    // Create work dir for render intermediates (source files stay untouched)
    const workDir = await fs.mkdtemp(path.join(os.tmpdir(), "reel-engine-"));

    const script: CreatorReelScript = {
      hook,
      scenes: clipPaths.map((_, i) => ({
        order: i + 1,
        durationSec: 2,
        visualCue: `Clip ${i + 1}`,
        onScreenText: "",
      })),
      onScreenText: hook ? [hook] : [],
      cta,
    };

    const job = await enqueueCreatorRender({
      workDir,
      clipPaths,
      audioPath: resolvedMusic,
      recipeId,
      script,
      brandName,
      style: "auto",
      look: "auto",
    });

    return NextResponse.json({
      jobId: job.id,
      clipCount: clipPaths.length,
      hasAudio: !!resolvedMusic,
    }, { status: 202 });
  } catch (err) {
    console.error("[POST /api/engine/generate] Error:", err);
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to start generation" },
      { status: 500 },
    );
  }
}
