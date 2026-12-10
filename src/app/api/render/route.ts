import { NextRequest, NextResponse } from "next/server";
import fs from "node:fs/promises";
import { createWriteStream } from "node:fs";
import { Readable } from "node:stream";
import os from "node:os";
import path from "node:path";
// @ts-expect-error — Next.js bundled busboy, no declared types
import Busboy from "next/dist/compiled/busboy";
import { enqueueCreatorRender } from "@/engine/render-queue";
import {
  PlaceholderValidationError,
  validateNoUnresolvedPlaceholders,
} from "@/engine/placeholder-guard";
import type { ColorLook, MotionStyle } from "@/engine/motion-planner";
import type { CreatorReelScript } from "@/engine/types";

export const runtime = "nodejs";
export const maxDuration = 300;

const ALLOWED_VISUAL_EXT = /\.(mp4|mov|webm|jpe?g|png|webp)$/i;
const ALLOWED_AUDIO_EXT = /\.(mp3|mpeg|mpga|wav|m4a|aac|ogg)$/i;

function sanitizeExt(filename: string, fallback: string): string {
  const ext = path.extname(filename).toLowerCase();
  return ext || fallback;
}

interface ParsedUpload {
  fields: Record<string, string>;
  clipPaths: string[];
  audioPath: string | null;
  validationError: string | null;
}

// ponytail: busboy streams files to disk — no memory buffering, no size limit blow-up
async function parseMultipartUpload(
  req: NextRequest,
  workDir: string,
): Promise<ParsedUpload> {
  const contentType = req.headers.get("content-type") || "";
  const fields: Record<string, string> = {};
  const clipPaths: string[] = [];
  let audioPath: string | null = null;
  let validationError: string | null = null;
  let clipIdx = 0;

  await new Promise<void>((resolve, reject) => {
    const bb = Busboy({ headers: { "content-type": contentType } });
    const fileWrites: Promise<void>[] = [];

    bb.on("field", (name: string, value: string) => {
      fields[name] = value;
    });

    bb.on(
      "file",
      (
        fieldname: string,
        stream: NodeJS.ReadableStream,
        info: { filename: string },
      ) => {
        const { filename } = info;

        if (fieldname === "clips") {
          if (!ALLOWED_VISUAL_EXT.test(filename)) {
            validationError ??= `Unsupported visual file "${filename}". Allowed: MP4, MOV, WebM, JPG, PNG, WebP.`;
            stream.resume();
            return;
          }
          if (clipIdx >= 15) {
            validationError ??= "Maximum 15 clips per reel.";
            stream.resume();
            return;
          }
          const ext = sanitizeExt(filename, ".mp4");
          const target = path.join(workDir, `clip-${clipIdx++}${ext}`);
          clipPaths.push(target);
          fileWrites.push(
            new Promise<void>((res, rej) => {
              const ws = createWriteStream(target);
              stream.pipe(ws);
              ws.on("finish", res);
              ws.on("error", rej);
            }),
          );
        } else if (fieldname === "audio") {
          if (!ALLOWED_AUDIO_EXT.test(filename)) {
            validationError ??= `Unsupported audio file "${filename}". Allowed: MP3, WAV, M4A, AAC.`;
            stream.resume();
            return;
          }
          const ext = sanitizeExt(filename, ".mp3");
          const dest = path.join(workDir, `audio${ext}`);
          audioPath = dest;
          fileWrites.push(
            new Promise<void>((res, rej) => {
              const ws = createWriteStream(dest);
              stream.pipe(ws);
              ws.on("finish", res);
              ws.on("error", rej);
            }),
          );
        } else {
          stream.resume();
        }
      },
    );

    bb.on("finish", () => {
      Promise.all(fileWrites).then(() => resolve(), reject);
    });
    bb.on("error", reject);

    const body = req.body;
    if (!body) {
      reject(new Error("Empty request body"));
      return;
    }
    Readable.fromWeb(body as unknown as import("node:stream/web").ReadableStream).pipe(bb);
  });

  return { fields, clipPaths, audioPath, validationError };
}

export async function POST(req: NextRequest) {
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
      { status: 401 },
    );
  }

  let workDir: string | null = null;

  try {
    workDir = await fs.mkdtemp(path.join(os.tmpdir(), "creator-reel-"));

    const { fields, clipPaths, audioPath, validationError } =
      await parseMultipartUpload(req, workDir);

    if (validationError) {
      await fs.rm(workDir, { recursive: true, force: true }).catch(() => {});
      return NextResponse.json({ error: validationError }, { status: 400 });
    }

    if (clipPaths.length === 0) {
      return NextResponse.json(
        { error: "Upload at least 1 video or photo clip under 'clips'." },
        { status: 400 },
      );
    }

    const brandName = (fields.brandName || "").trim().slice(0, 60);
    const hook = (fields.hook || "").trim().slice(0, 120);
    const cta = (fields.cta || (brandName ? `Follow ${brandName}` : "")).trim().slice(0, 120);
    const captionsRaw = (fields.captions || "").trim();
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
        { status: 400 },
      );
    }

    const triptychRaw = (fields.triptychLabels || "").trim();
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

    const style = (fields.style || "auto") as MotionStyle | "auto";
    const look = (fields.look || "auto") as ColorLook | "auto";
    const recipeId = (fields.recipeId || "").trim() || null;
    const builtinTrackId = (fields.builtinTrackId || "").trim() || null;
    const accentColor = (fields.accentColor || "#10B981").trim();
    const seedRaw = Number(fields.seed);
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
    console.error("[POST /api/render] Fatal:", err);
    if (workDir) {
      await fs.rm(workDir, { recursive: true, force: true }).catch(() => {});
    }
    return NextResponse.json(
      {
        error: err instanceof Error ? err.message : "Could not queue reel render.",
      },
      { status: 500 },
    );
  }
}
