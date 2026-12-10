import { NextRequest, NextResponse } from "next/server";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { enqueueCreatorRender } from "@/engine/render-queue";
import {
  PlaceholderValidationError,
  validateNoUnresolvedPlaceholders,
} from "@/engine/placeholder-guard";
import type { ColorLook, MotionStyle } from "@/engine/motion-planner";
import type { CreatorReelScript } from "@/engine/types";

export const runtime = "nodejs";

const ALLOWED_VISUAL_EXT = /\.(mp4|mov|webm|jpe?g|png|webp)$/i;
const ALLOWED_AUDIO_EXT = /\.(mp3|mpeg|mpga|wav|m4a|aac|ogg)$/i;

function sanitizeExt(filename: string, fallback: string): string {
  const ext = path.extname(filename).toLowerCase();
  return ext || fallback;
}

export async function POST(req: NextRequest) {
  // Optional commercial API key gate when CREATOR_API_KEYS is configured
  const configuredKeys = (process.env.CREATOR_API_KEYS || "")
    .split(",")
    .map((k) => k.trim())
    .filter(Boolean);
  const incomingApiKey = req.headers.get("x-api-key")?.trim();
  if (
    configuredKeys.length > 0 &&
    req.headers.get("x-creator-studio") !== "1" &&
    (!incomingApiKey || !configuredKeys.includes(incomingApiKey))
  ) {
    return NextResponse.json(
      { error: "Valid x-api-key header required for API rendering." },
      { status: 401 }
    );
  }

  let workDir: string | null = null;

  try {
    const formData = await req.formData();
    const rawClips = formData.getAll("clips");
    const clipFiles = rawClips.filter((v): v is File => v instanceof File && v.size > 0);

    if (clipFiles.length === 0) {
      return NextResponse.json(
        { error: "Upload at least 1 video or photo clip under 'clips'." },
        { status: 400 }
      );
    }

    if (clipFiles.length > 15) {
      return NextResponse.json(
        { error: "Maximum 15 clips per reel." },
        { status: 400 }
      );
    }

    workDir = await fs.mkdtemp(path.join(os.tmpdir(), "creator-reel-"));
    const clipPaths: string[] = [];

    for (let i = 0; i < clipFiles.length; i++) {
      const file = clipFiles[i];
      if (!ALLOWED_VISUAL_EXT.test(file.name)) {
        await fs.rm(workDir, { recursive: true, force: true }).catch(() => {});
        return NextResponse.json(
          {
            error: `Unsupported visual file "${file.name}". Allowed: MP4, MOV, WebM, JPG, PNG, WebP.`,
          },
          { status: 400 }
        );
      }
      const ext = sanitizeExt(file.name, ".mp4");
      const target = path.join(workDir, `clip-${i}${ext}`);
      const buf = Buffer.from(await file.arrayBuffer());
      await fs.writeFile(target, buf);
      clipPaths.push(target);
    }

    let audioPath: string | null = null;
    const audioEntry = formData.get("audio");
    if (audioEntry instanceof File && audioEntry.size > 0) {
      if (!ALLOWED_AUDIO_EXT.test(audioEntry.name)) {
        await fs.rm(workDir, { recursive: true, force: true }).catch(() => {});
        return NextResponse.json(
          {
            error: `Unsupported audio file "${audioEntry.name}". Allowed: MP3, WAV, M4A, AAC.`,
          },
          { status: 400 }
        );
      }
      const ext = sanitizeExt(audioEntry.name, ".mp3");
      audioPath = path.join(workDir, `audio${ext}`);
      await fs.writeFile(audioPath, Buffer.from(await audioEntry.arrayBuffer()));
    }

    const brandName = String(formData.get("brandName") || "").trim().slice(0, 60);
    const hook = String(formData.get("hook") || "").trim().slice(0, 120);
    const cta = String(formData.get("cta") || (brandName ? `Follow ${brandName}` : "")).trim().slice(0, 120);
    const captionsRaw = String(formData.get("captions") || "").trim();
    const captionLines = captionsRaw
      ? captionsRaw
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter(Boolean)
          .slice(0, 8)
      : [];

    try {
      validateNoUnresolvedPlaceholders({
        brandName,
        hook: hook || (brandName ? `${brandName} highlights` : ""),
        captions: captionLines,
        cta,
      });
    } catch (validationErr) {
      await fs.rm(workDir, { recursive: true, force: true }).catch(() => {});
      return NextResponse.json(
        {
          error:
            validationErr instanceof PlaceholderValidationError
              ? validationErr.message
              : "Invalid creator text or placeholder.",
        },
        { status: 400 }
      );
    }

    const triptychRaw = String(formData.get("triptychLabels") || "").trim();
    let triptychLabels: Array<{ category: string; subtitle: string }> | null = null;
    if (triptychRaw) {
      try {
        const parsed = JSON.parse(triptychRaw);
        if (Array.isArray(parsed) && parsed.length === 3) {
          triptychLabels = parsed.map((item) => ({
            category: String(item.category || "CLIP").slice(0, 16),
            subtitle: String(item.subtitle || "HIGHLIGHT").slice(0, 28),
          }));
        }
      } catch {
        triptychLabels = null;
      }
    }

    const script: CreatorReelScript = {
      hook,
      scenes: captionLines.map((text, idx) => ({
        order: idx + 1,
        durationSec: 3,
        visualCue: `Scene ${idx + 1}`,
        onScreenText: text,
      })),
      onScreenText: [hook, ...captionLines],
      cta,
      triptychLabels,
    };

    const style = (String(formData.get("style") || "auto") as MotionStyle | "auto");
    const look = (String(formData.get("look") || "auto") as ColorLook | "auto");
    const recipeId = String(formData.get("recipeId") || "").trim() || null;
    const builtinTrackId = String(formData.get("builtinTrackId") || "").trim() || null;
    const accentColor = String(formData.get("accentColor") || "#10B981").trim();
    const seedRaw = Number(formData.get("seed"));
    const seed = Number.isFinite(seedRaw) && seedRaw > 0 ? Math.floor(seedRaw) : undefined;

    const job = await enqueueCreatorRender({
      workDir,
      clipPaths,
      audioPath,
      builtinTrackId,
      recipeId,
      script,
      brandName,
      accentColor,
      style,
      look,
      seed,
    });

    return NextResponse.json({ job }, { status: 202 });
  } catch (err) {
    if (workDir) {
      await fs.rm(workDir, { recursive: true, force: true }).catch(() => {});
    }
    return NextResponse.json(
      {
        error: err instanceof Error ? err.message : "Could not queue reel render.",
      },
      { status: 500 }
    );
  }
}
