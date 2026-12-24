import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import OpenAI from "openai";
import { z } from "zod";
import { candidateTimes, type ScoredMediaAsset } from "./media-scorer";
import { runFfmpegCommand } from "./normalizer";
import { SHOT_SUBJECTS, SHOT_TYPES, type ShotSubject, type ShotType } from "./recipe-schema";

/**
 * Optional AI "assistant editor": logs every clip once with a cheap vision model
 * (shot size, subject, quality, best moment) so the planner can put the right shot
 * on the right cut. Results are cached per file; without OPENAI_API_KEY it is skipped.
 */
export interface ClipTag {
  shot: ShotType;
  subject: ShotSubject;
  quality: number;
  usable: boolean;
  /** 0..1 human interest: smiles, handshakes, applause. Unset when the tagger did not judge it */
  moment?: number;
  /** Only set when the tagger compared several frames of the clip */
  bestSec?: number;
  note: string;
}

const ClipTagSchema = z.object({
  shot: z.enum(SHOT_TYPES).catch("any"),
  subject: z.enum(SHOT_SUBJECTS).catch("any"),
  quality: z.number().min(0).max(1).catch(0.5),
  usable: z.boolean().catch(true),
  moment: z.number().min(0).max(1).optional().catch(undefined),
  best_frame: z.number().int().min(0).catch(0),
  note: z.string().catch(""),
});

const CACHE_DIR = path.resolve(process.cwd(), "storage", "ai-cache");
const BATCH_SIZE = 10;

const visionModel = () => process.env.OPENAI_VISION_MODEL || "gpt-4.1-mini";

const TAG_FIELDS = `
 "shot": "wide" | "medium" | "close",
 "subject": "crowd" (audience seen as a mass) | "speaker" (someone presenting or addressing a room) | "stage" (stage, performance, ceremony, award handover) | "people" (a few people talking, candid moments) | "group" (posed group photo) | "activity" (hands-on work: laptops, coding, writing, building) | "product" (products, displays, banners, branding, signage) | "venue" (establishing shot of the space, decor, exterior) | "detail" (close detail: hands, objects, food, gear),
 "quality": 0..1 (sharp, well exposed, steady, well composed = high; blurry, shaky, dark, tilted at floor = low; someone's back or head filling the frame = 0.2 at most),
 "moment": 0..1 (would a viewer feel something? 0.9 = smiles, laughter, handshake, gift or award handover, applause, celebration; 0.5 = people clearly engaged; 0.1 = nothing happening, empty chairs, backs of heads),
 "usable": false only if a pro editor would never use it (accidental recording, violent shake, black or blank, lens covered),`;

const PROMPT = `You log B-roll for a professional editor cutting a short vertical event reel.
Look at the frames (in time order) of ONE clip and reply with JSON only:
{${TAG_FIELDS}
 "best_frame": index of the frame that makes the strongest shot,
 "note": "what is happening, max 12 words"
}`;

const BATCH_PROMPT = `You log B-roll for a professional editor cutting a short vertical event reel.
Each image is one frame from a DIFFERENT clip, labelled with its id. Judge every image on its own and reply with JSON only:
{"clips": [{
 "id": the label printed before the image,${TAG_FIELDS}
 "note": "max 6 words"
}]}`;

export function aiDirectorEnabled(): boolean {
  const key = process.env.OPENAI_API_KEY;
  return Boolean(key && key !== "sk-proj-replace-me");
}

export async function tagClips(
  assets: ScoredMediaAsset[],
  onProgress?: (done: number, total: number) => Promise<void> | void
): Promise<Map<number, ClipTag> | null> {
  if (!aiDirectorEnabled()) return null;
  const client = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });
  const model = visionModel();
  await fs.mkdir(CACHE_DIR, { recursive: true });

  const tags = new Map<number, ClipTag>();
  let next = 0;
  let done = 0;
  const worker = async () => {
    while (next < assets.length) {
      const a = assets[next++];
      try {
        tags.set(a.index, await tagOne(client, model, a));
      } catch (err) {
        console.warn(`[ai-director] tagging failed for ${a.filename}:`, err instanceof Error ? err.message : err);
      }
      await onProgress?.(++done, assets.length);
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, assets.length) }, worker));
  return tags.size > 0 ? tags : null;
}

/**
 * Tags clips from one small frame each, for desktop clients whose footage never leaves their machine.
 * Batched so replies stay short enough to finish; a failed batch leaves its clips untagged.
 */
export async function tagThumbnails(
  thumbs: Array<{ index: number; b64: string }>,
  client: Pick<OpenAI, "chat"> | null = aiDirectorEnabled() ? new OpenAI({ apiKey: process.env.OPENAI_API_KEY }) : null
): Promise<Map<number, ClipTag> | null> {
  if (!client || thumbs.length === 0) return null;
  const tags = new Map<number, ClipTag>();
  const batches = Array.from({ length: Math.ceil(thumbs.length / BATCH_SIZE) }, (_, k) =>
    thumbs.slice(k * BATCH_SIZE, (k + 1) * BATCH_SIZE)
  );
  await Promise.all(
    batches.map(async (batch) => {
      try {
        const resp = await client.chat.completions.create({
          model: visionModel(),
          temperature: 0,
          max_tokens: 120 * batch.length + 100,
          response_format: { type: "json_object" },
          messages: [
            { role: "system", content: BATCH_PROMPT },
            {
              role: "user",
              content: batch.flatMap((t) => [
                { type: "text" as const, text: `id ${t.index}` },
                { type: "image_url" as const, image_url: { url: `data:image/jpeg;base64,${t.b64}`, detail: "low" as const } },
              ]),
            },
          ],
        });
        const reply = JSON.parse(resp.choices[0]?.message?.content || "{}") as { clips?: unknown[] };
        const asked = new Set(batch.map((t) => t.index));
        for (const raw of reply.clips ?? []) {
          const id = Number((raw as { id?: unknown } | null)?.id);
          if (!asked.has(id)) continue;
          const c = ClipTagSchema.parse(raw);
          tags.set(id, { shot: c.shot, subject: c.subject, quality: c.quality, usable: c.usable, moment: c.moment, note: c.note.slice(0, 120) });
        }
      } catch (err) {
        console.warn("[ai-director] thumbnail batch failed:", err instanceof Error ? err.message : err);
      }
    })
  );
  return tags.size > 0 ? tags : null;
}

async function tagOne(client: OpenAI, model: string, a: ScoredMediaAsset): Promise<ClipTag> {
  const st = await fs.stat(a.filePath);
  const key = crypto
    .createHash("sha1")
    .update(`v3|${model}|${a.filePath}|${st.size}|${st.mtimeMs}`)
    .digest("hex");
  const cachePath = path.join(CACHE_DIR, `${key}.json`);
  try {
    return JSON.parse(await fs.readFile(cachePath, "utf8")) as ClipTag;
  } catch {
    // not cached yet
  }

  const times = candidateTimes(a);
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "ai-tag-"));
  try {
    const images: string[] = [];
    for (const [k, t] of times.entries()) {
      const out = path.join(tmp, `f${k}.jpg`);
      await runFfmpegCommand(
        [
          "-y", "-v", "error",
          ...(a.isImage ? [] : ["-ss", t.toFixed(2)]),
          "-i", a.filePath,
          "-frames:v", "1",
          "-vf", "scale=384:384:force_original_aspect_ratio=decrease",
          "-q:v", "5",
          out,
        ],
        tmp
      );
      images.push((await fs.readFile(out)).toString("base64"));
    }

    const resp = await client.chat.completions.create({
      model,
      temperature: 0,
      max_tokens: 200,
      response_format: { type: "json_object" },
      messages: [
        { role: "system", content: PROMPT },
        {
          role: "user",
          content: [
            {
              type: "text",
              text: `Clip "${a.filename}" (${a.isImage ? "photo" : `${a.durationSec.toFixed(1)}s video`}), frames 0..${images.length - 1}.`,
            },
            ...images.map((b64) => ({
              type: "image_url" as const,
              image_url: { url: `data:image/jpeg;base64,${b64}`, detail: "low" as const },
            })),
          ],
        },
      ],
    });

    const parsed = ClipTagSchema.parse(JSON.parse(resp.choices[0]?.message?.content || "{}"));
    const tag: ClipTag = {
      shot: parsed.shot,
      subject: parsed.subject,
      quality: parsed.quality,
      usable: parsed.usable,
      moment: parsed.moment,
      bestSec: times[Math.min(parsed.best_frame, times.length - 1)],
      note: parsed.note.slice(0, 120),
    };
    await fs.writeFile(cachePath, JSON.stringify(tag), "utf8");
    return tag;
  } finally {
    await fs.rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
}
