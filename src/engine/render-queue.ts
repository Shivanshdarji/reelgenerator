import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { renderReelWithFfmpeg } from "./reel-renderer";
import { verifyFfmpegCapabilities } from "./ffmpeg-capabilities";
import { synthesizeCafeTrackWav, getBuiltinCafeTrack } from "./builtin-audio";
import { analyzeAudioSpikes, extractTimedWordsViaApi } from "./audio-analyzer";
import { scoreMediaAssets } from "./media-scorer";
import { tagClips } from "./ai-director";
import { loadAllRecipes } from "./recipe-loader";
import { chooseRecipeForMedia, isBrollFolder, planReelFromRecipe } from "./smart-planner";
import { compileAndRenderRecipe } from "./recipe-compiler";
import { recordRecipeTelemetry } from "./recipe-telemetry";
import type { ColorLook, MotionStyle } from "./motion-planner";
import type { CreatorReelScript, CreatorRenderJob } from "./types";

const STORAGE_DIR = path.resolve(process.cwd(), "storage", "renders");

export interface EnqueueRenderInput {
  workDir: string;
  clipPaths: string[];
  audioPath?: string | null;
  builtinTrackId?: string | null;
  recipeId?: string | null;
  script: CreatorReelScript;
  brandName: string;
  primaryColor?: string;
  secondaryColor?: string;
  accentColor?: string;
  style?: MotionStyle | "auto";
  look?: ColorLook | "auto";
  seed?: number;
}

interface InternalQueueItem {
  jobId: string;
  input: EnqueueRenderInput;
}

const globalForQueue = globalThis as unknown as {
  __creatorRenderQueue?: InternalQueueItem[];
  __creatorRenderRunning?: boolean;
  __creatorJobCache?: Map<string, CreatorRenderJob>;
};

if (!globalForQueue.__creatorRenderQueue) {
  globalForQueue.__creatorRenderQueue = [];
}
if (!globalForQueue.__creatorJobCache) {
  globalForQueue.__creatorJobCache = new Map();
}

async function ensureStorageDir() {
  await fs.mkdir(STORAGE_DIR, { recursive: true });
}

export function getJobMetaPath(jobId: string): string {
  const safeId = jobId.replace(/[^a-zA-Z0-9_-]/g, "");
  return path.join(STORAGE_DIR, `${safeId}.json`);
}

export function getJobOutputPath(jobId: string): string {
  const safeId = jobId.replace(/[^a-zA-Z0-9_-]/g, "");
  return path.join(STORAGE_DIR, `${safeId}.mp4`);
}

export async function readRenderJob(jobId: string): Promise<CreatorRenderJob | null> {
  const cached = globalForQueue.__creatorJobCache?.get(jobId);
  if (cached) return cached;
  try {
    const raw = await fs.readFile(getJobMetaPath(jobId), "utf8");
    const parsed = JSON.parse(raw) as CreatorRenderJob;
    globalForQueue.__creatorJobCache?.set(jobId, parsed);
    return parsed;
  } catch {
    return null;
  }
}

async function writeRenderJob(job: CreatorRenderJob): Promise<void> {
  globalForQueue.__creatorJobCache?.set(job.id, job);
  await ensureStorageDir();
  const target = getJobMetaPath(job.id);
  const payload = JSON.stringify(job, null, 2);
  const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
  await fs.writeFile(tmp, payload, "utf8");
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await fs.rename(tmp, target);
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 40 * (attempt + 1)));
    }
  }
  await fs.unlink(tmp).catch(() => {});
  await fs.writeFile(target, payload, "utf8");
}

export function getQueueDepth(): number {
  return (
    (globalForQueue.__creatorRenderQueue?.length ?? 0) +
    (globalForQueue.__creatorRenderRunning ? 1 : 0)
  );
}

async function processNextInQueue() {
  if (globalForQueue.__creatorRenderRunning) return;
  const next = globalForQueue.__creatorRenderQueue?.shift();
  if (!next) return;

  globalForQueue.__creatorRenderRunning = true;
  const { jobId, input } = next;

  try {
    verifyFfmpegCapabilities();
    const existing = await readRenderJob(jobId);
    if (!existing) return;

    await writeRenderJob({
      ...existing,
      status: "PROCESSING",
      progress: 8,
      stage: "Analyzing clips & audio beat spikes...",
    });

    let resolvedAudioPath = input.audioPath ?? null;
    if (!resolvedAudioPath && input.builtinTrackId) {
      const track = getBuiltinCafeTrack(input.builtinTrackId);
      if (track) {
        const wavBuf = synthesizeCafeTrackWav(track.id, 22);
        const wavPath = path.join(input.workDir, track.filename);
        await fs.writeFile(wavPath, wavBuf);
        resolvedAudioPath = wavPath;
      }
    }

    const outputPath = getJobOutputPath(jobId);
    const workOutputPath = path.join(input.workDir, path.basename(outputPath));
    const isLegacyMultiPanel =
      input.style === "split-triptych" ||
      input.style === "split-duo" ||
      input.style === "polaroid-collage";

    let finalStyle: MotionStyle | "auto" = input.style ?? "auto";
    let finalRecipeId: string | undefined = input.recipeId ?? undefined;
    let finalLook: ColorLook | "auto" = input.look ?? "auto";
    let finalDurationSec = 12;
    let finalCutCount = 0;
    let finalSpikeSynced = false;

    const { recipes } = await loadAllRecipes();
    if (!isLegacyMultiPanel && recipes.length > 0 && (input.recipeId || input.style === "auto")) {
      const scored = await scoreMediaAssets(input.clipPaths);
      // Analyze the whole track: recipes run up to 75s, and cuts past the analyzed window lose beat sync.
      const audioInfo = resolvedAudioPath
        ? await analyzeAudioSpikes(resolvedAudioPath, 90)
        : null;
      const requested = recipes.find((r) => r.id === input.recipeId);
      // Only transcribe when the recipe captions speech; otherwise Whisper would burn song lyrics onto B-roll.
      const wantsSpeech =
        requested
          ? requested.text_templates.body_caption_source === "whisper_or_visual_beats"
          : !isBrollFolder(scored);
      const timedWords = resolvedAudioPath && wantsSpeech
        ? await extractTimedWordsViaApi({
            mediaPath: resolvedAudioPath,
            workDir: input.workDir,
            maxSeconds: 22,
          })
        : [];

      const selectedRecipe = chooseRecipeForMedia({
        assets: scored,
        recipes,
        requestedRecipeId:
          input.recipeId && input.recipeId !== "auto" ? input.recipeId : undefined,
        bpm: audioInfo?.bpm ?? 120,
        spikeCount: audioInfo?.spikesSec.length ?? 0,
        speechWordCount: timedWords.length,
        userHook: input.script.hook,
        userCaptions: input.script.scenes.map((s) => s.onScreenText),
        seed: input.seed,
      });
      const recipe =
        input.look && input.look !== "auto"
          ? {
              ...selectedRecipe,
              grade: { ...selectedRecipe.grade, preset: input.look },
            }
          : selectedRecipe;
      finalRecipeId = recipe.id;

      const tags = await tagClips(scored, async (done, total) => {
        const cur = await readRenderJob(jobId);
        if (cur) await writeRenderJob({ ...cur, progress: 8, stage: `AI director: logging clip ${done}/${total}...` });
      });

      const blueprint = planReelFromRecipe({
        recipe,
        tags: tags ?? undefined,
        assets: scored,
        brandName: input.brandName,
        userHook: input.script.hook,
        userCaptions: input.script.scenes.map((s) => s.onScreenText),
        userCta: input.script.cta,
        bpm: audioInfo?.bpm ?? 120,
        spikesSec: audioInfo?.spikesSec,
        beatGridSec: audioInfo?.beatGridSec,
      });

      const compiled = await compileAndRenderRecipe({
        workDir: input.workDir,
        recipe,
        blueprint,
        audioPath: resolvedAudioPath,
        outputPath: workOutputPath,
        timedWords,
        onProgress: async (percent, stage) => {
          const cur = await readRenderJob(jobId);
          if (!cur) return;
          await writeRenderJob({
            ...cur,
            status: "PROCESSING",
            progress: percent,
            stage,
          });
        },
      });

      finalStyle = input.style ?? "auto";
      finalLook = recipe.grade.preset;
      finalDurationSec = compiled.durationSec;
      finalCutCount = blueprint.slots.length;
      finalSpikeSynced = blueprint.spikeSynced;
      await recordRecipeTelemetry({
        recipeId: recipe.id,
        renderMs: compiled.renderMs,
        isReExport: Boolean(input.seed),
      });
    } else {
      const result = await renderReelWithFfmpeg({
        workDir: input.workDir,
        clipPaths: input.clipPaths,
        audioPath: resolvedAudioPath,
        script: input.script,
        businessName: input.brandName,
        primaryColor: input.primaryColor || "#FFFFFF",
        secondaryColor: input.secondaryColor || "#A1A1AA",
        accentColor: input.accentColor || "#10B981",
        outputPath: workOutputPath,
        style: input.style ?? "auto",
        seed: input.seed,
        onProgress: async (percent) => {
          const cur = await readRenderJob(jobId);
          if (!cur) return;
          await writeRenderJob({
            ...cur,
            status: "PROCESSING",
            progress: percent,
            stage:
              percent < 25
                ? "Detecting BPM & beat transients..."
                : percent < 82
                  ? "Rendering motion-synced 9:16 panels..."
                  : "Burning karaoke captions & exporting MP4...",
          });
        },
      });
      finalStyle = result.style;
      finalLook = result.look;
      finalDurationSec = result.durationSec;
      finalCutCount = result.cutCount;
      finalSpikeSynced = result.spikeSynced;
    }

    await ensureStorageDir();
    await fs.copyFile(workOutputPath, outputPath);
    await fs.stat(outputPath);

    const doneJob = await readRenderJob(jobId);
    if (doneJob) {
      await writeRenderJob({
        ...doneJob,
        status: "COMPLETED",
        progress: 100,
        stage: "Ready to download 1080×1920 MP4",
        recipeId: finalRecipeId,
        style: finalStyle,
        look: finalLook,
        seed: input.seed ?? doneJob.seed,
        durationSec: finalDurationSec,
        cutCount: finalCutCount,
        spikeSynced: finalSpikeSynced,
        outputFile: `/api/render/${jobId}/download`,
        completedAt: new Date().toISOString(),
      });
    }
  } catch (err) {
    const failedJob = await readRenderJob(jobId);
    if (failedJob) {
      await writeRenderJob({
        ...failedJob,
        status: "FAILED",
        stage: "Render failed",
        errorMessage:
          err instanceof Error ? err.message : "FFmpeg render failed unexpectedly",
        completedAt: new Date().toISOString(),
      });
    }
  } finally {
    await fs.rm(input.workDir, { recursive: true, force: true }).catch(() => {});
    globalForQueue.__creatorRenderRunning = false;
    void processNextInQueue();
  }
}

export async function enqueueCreatorRender(
  input: EnqueueRenderInput
): Promise<CreatorRenderJob> {
  await ensureStorageDir();
  const jobId = `reel_${crypto.randomBytes(6).toString("hex")}`;
  const seed = input.seed ?? Math.floor(Math.random() * 900000) + 100000;

  const job: CreatorRenderJob = {
    id: jobId,
    status: "QUEUED",
    progress: 2,
    stage: "Queued for sequential FFmpeg render...",
    brandName: input.brandName,
    style: input.style ?? "auto",
    look: input.look ?? "auto",
    seed,
    createdAt: new Date().toISOString(),
  };

  await writeRenderJob(job);
  globalForQueue.__creatorRenderQueue?.push({ jobId, input: { ...input, seed } });
  void processNextInQueue();
  return job;
}
