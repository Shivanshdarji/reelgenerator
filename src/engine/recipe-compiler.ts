import fs from "node:fs/promises";
import path from "node:path";
import { buildRecipeAssSubtitles } from "./ass-captions";
import { getEncodeSettings } from "./encode-config";
import { normalizeMediaInput, runFfmpegCommand } from "./normalizer";
import {
  buildAudioMixGraph,
  buildGradeFilterFragment,
  buildSpeedRampFilterChain,
  PRIMITIVE_REGISTRY,
} from "./primitives";
import type { Recipe } from "./recipe-schema";
import type { PlannedReelBlueprint } from "./smart-planner";

export interface CompileAndRenderResult {
  outputPath: string;
  filterGraphPath: string;
  filterGraphText: string;
  durationSec: number;
  renderMs: number;
}

/**
 * Phase 3 Compiler:
 * 1. Normalizes all unique source inputs (1080x1920, 30fps, setsar=1, HDR->SDR, yuv420p)
 * 2. Compiles Recipe + Blueprint into a deterministic filtergraph file (-filter_complex_script)
 * 3. Renders segments to intermediates when reel has >8 cuts (prevents giant graphs)
 * 4. Applies ASS subtitles (libass + optional fontsdir), grade, loudnorm audio, and final encode
 */
export async function compileAndRenderRecipe(params: {
  workDir: string;
  recipe: Recipe;
  blueprint: PlannedReelBlueprint;
  audioPath?: string | null;
  outputPath: string;
  timedWords?: Array<{ text: string; startSec: number; endSec: number }>;
  onProgress?: (percent: number, stage: string) => Promise<void> | void;
}): Promise<CompileAndRenderResult> {
  const startedAt = Date.now();
  const cfg = getEncodeSettings();
  const { workDir, recipe, blueprint } = params;
  await fs.mkdir(workDir, { recursive: true });

  await params.onProgress?.(10, "Normalizing footage (30fps, HDR->SDR, 9:16)...");

  // Step 1: Normalize each unique asset referenced by the blueprint
  const normalizedByAsset = new Map<number, string>();
  for (const slot of blueprint.slots) {
    if (normalizedByAsset.has(slot.assetIndex)) continue;
    const normName = `norm-${slot.assetIndex}.mp4`;
    const normPath = path.join(workDir, normName);
    await normalizeMediaInput({
      inputPath: slot.filePath,
      outputPath: normPath,
      isImage: slot.isImage,
      isHdr: slot.isHdr,
      cropFocusX: slot.cropFocusX,
      cropFocusY: slot.cropFocusY,
      durationSec: Math.max(4.5, slot.durationSec + 1),
      targetWidth: cfg.width,
      targetHeight: cfg.height,
    });
    normalizedByAsset.set(slot.assetIndex, normName);
  }

  await params.onProgress?.(38, "Compiling deterministic filtergraph...");

  // Step 2: Render each slot segment cleanly with its recipe primitives
  const segNames: string[] = [];
  for (let i = 0; i < blueprint.slots.length; i++) {
    const slot = blueprint.slots[i];
    const normFile = normalizedByAsset.get(slot.assetIndex)!;
    const segName = `seg-${i}.mp4`;
    segNames.push(segName);

    const ctx = {
      width: cfg.width,
      height: cfg.height,
      fps: cfg.fps,
      durationSec: slot.durationSec,
      focusX: slot.cropFocusX,
      focusY: slot.cropFocusY,
    };

    let effectRefs =
      i === 0
        ? recipe.effects.hook
        : slot.isDropBeat
          ? recipe.effects.drop
          : slot.needsKenBurns
            ? recipe.effects.photo_default
            : recipe.effects.body;

    // Rotate through body effects (zoom-in, pull-out, pan left/right, fade) so cuts never feel identical
    if (i > 0 && !slot.isDropBeat && !slot.needsKenBurns && recipe.effects.body.length > 1) {
      effectRefs = [recipe.effects.body[i % recipe.effects.body.length]];
    }

    // On rapid beat-cut reels, cycle drop/impact effects (flash, shake, glitch) on beat hits
    if (
      i > 0 &&
      !slot.isDropBeat &&
      !slot.needsKenBurns &&
      recipe.effects.drop.length > 0 &&
      i % 2 === 1
    ) {
      const hitEffect = recipe.effects.drop[i % recipe.effects.drop.length];
      effectRefs = [...effectRefs, hitEffect];
    }

    const fxChain = effectRefs
      .map((ef) => PRIMITIVE_REGISTRY[ef.primitive]?.(ef.params, ctx) ?? "")
      .filter(Boolean)
      .join(",");

    const ramp = recipe.pacing.speed_ramps.find((r) =>
      slot.slotId.startsWith(r.slot_id)
    );

    const segGraphParts: string[] = [];
    if (ramp && !slot.isImage) {
      segGraphParts.push(
        `[0:v]trim=start=${slot.inSec.toFixed(3)}:end=${(slot.inSec + slot.durationSec).toFixed(3)},setpts=PTS-STARTPTS[base]`
      );
      segGraphParts.push(
        buildSpeedRampFilterChain({
          inputLabel: "base",
          outputLabel: "ramped",
          clipDurationSec: slot.durationSec,
          segments: ramp.segments,
          fps: cfg.fps,
        })
      );
      segGraphParts.push(
        fxChain
          ? `[ramped]${fxChain},settb=AVTB,format=yuv420p[vseg]`
          : `[ramped]settb=AVTB,format=yuv420p[vseg]`
      );
    } else {
      const baseTrim = slot.isImage
        ? `[0:v]trim=duration=${slot.durationSec.toFixed(3)},setpts=PTS-STARTPTS`
        : `[0:v]trim=start=${slot.inSec.toFixed(3)}:end=${(slot.inSec + slot.durationSec).toFixed(3)},setpts=PTS-STARTPTS`;
      const fullFilter = [baseTrim, fxChain, `fps=${cfg.fps}`, "settb=AVTB", "format=yuv420p"]
        .filter(Boolean)
        .join(",");
      segGraphParts.push(`${fullFilter}[vseg]`);
    }

    const segGraphFile = `seg-${i}.filtergraph.txt`;
    await fs.writeFile(
      path.join(workDir, segGraphFile),
      segGraphParts.join(";"),
      "utf8"
    );

    await runFfmpegCommand(
      [
        "-y",
        "-v",
        "error",
        "-threads",
        "2",
        "-i",
        normFile,
        "-filter_complex_script",
        segGraphFile,
        "-map",
        "[vseg]",
        "-an",
        "-frames:v",
        String(slot.frames),
        "-c:v",
        cfg.videoCodec,
        "-preset",
        "veryfast",
        "-crf",
        "18",
        "-r",
        String(cfg.fps),
        segName,
      ],
      workDir
    );

    const pct = 38 + Math.round(((i + 1) / blueprint.slots.length) * 35);
    await params.onProgress?.(pct, `Compiled segment ${i + 1}/${blueprint.slots.length}`);
  }

  // Step 3: Build final filtergraph script (xfade / concat + grade + ASS captions + audio)
  const assText = buildRecipeAssSubtitles({
    recipe,
    script: blueprint.script,
    totalDurationSec: blueprint.totalDurationSec,
    timedWords: params.timedWords,
  });
  const assFile = "captions.ass";
  await fs.writeFile(path.join(workDir, assFile), assText, "utf8");

  const xfadeSpecs = recipe.transition_set.filter((t) => t.type === "xfade");
  const avgSegDur =
    blueprint.slots.reduce((s, x) => s + x.durationSec, 0) /
    Math.max(1, blueprint.slots.length);
  // Apply xfade switches whenever average segment duration >= 0.52s
  const useXfade = segNames.length > 1 && xfadeSpecs.length > 0 && avgSegDur >= 0.52;

  let finalVideoInput = segNames[0];
  let finalVideoDuration = blueprint.totalDurationSec;
  const filterLines: string[] = [];
  const ffmpegArgs: string[] = ["-y", "-v", "error", "-threads", "2"];

  if (segNames.length <= 2) {
    // Small reel: single-pass xfade/concat uses at most 2 decoders
    for (let i = 0; i < segNames.length; i++) {
      filterLines.push(
        `[${i}:v]fps=${cfg.fps},settb=AVTB,setsar=1,format=${cfg.pixFmt}[vs${i}]`
      );
      ffmpegArgs.push("-i", segNames[i]);
    }

    if (segNames.length === 1) {
      filterLines.push(`[vs0]null[vjoined]`);
      finalVideoDuration = blueprint.slots[0].durationSec;
    } else if (useXfade) {
      let prevLabel = "vs0";
      let offset = blueprint.slots[0].durationSec;
      for (let i = 1; i < segNames.length; i++) {
        const spec = xfadeSpecs[(i - 1) % xfadeSpecs.length];
        const transDur = Math.min(
          spec.duration_sec,
          blueprint.slots[i - 1].durationSec * 0.35,
          blueprint.slots[i].durationSec * 0.35
        );
        const xOffset = Math.max(0.05, offset - transDur);
        const nextLabel = i === segNames.length - 1 ? "vjoined" : `vx${i}`;
        filterLines.push(
          `[${prevLabel}][vs${i}]xfade=transition=${spec.name}:duration=${transDur.toFixed(3)}:offset=${xOffset.toFixed(3)}[${nextLabel}]`
        );
        prevLabel = nextLabel;
        offset = xOffset + blueprint.slots[i].durationSec;
      }
      finalVideoDuration = Number(offset.toFixed(3));
    } else {
      const inputs = segNames.map((_, idx) => `[vs${idx}]`).join("");
      filterLines.push(`${inputs}concat=n=${segNames.length}:v=1:a=0[vjoined]`);
    }
  } else {
    // 4+ segments: pairwise/concat intermediate pass keeps max 2 decoders in RAM (prevents ENOMEM -12)
    if (useXfade) {
      let currentJoined = segNames[0];
      let currentDur = blueprint.slots[0].durationSec;
      for (let i = 1; i < segNames.length; i++) {
        const spec = xfadeSpecs[(i - 1) % xfadeSpecs.length];
        const nextDur = blueprint.slots[i].durationSec;
        const transDur = Math.min(spec.duration_sec, currentDur * 0.35, nextDur * 0.35);
        const xOffset = Math.max(0.05, currentDur - transDur);
        const outPair = `join-${i}.mp4`;
        const pairGraph = `pair-${i}.filtergraph.txt`;
        await fs.writeFile(
          path.join(workDir, pairGraph),
          `[0:v]fps=${cfg.fps},settb=AVTB,setsar=1,format=${cfg.pixFmt}[pa];[1:v]fps=${cfg.fps},settb=AVTB,setsar=1,format=${cfg.pixFmt}[pb];[pa][pb]xfade=transition=${spec.name}:duration=${transDur.toFixed(3)}:offset=${xOffset.toFixed(3)}[pv]`,
          "utf8"
        );
        await runFfmpegCommand(
          [
            "-y",
            "-v",
            "error",
            "-threads",
            "2",
            "-i",
            currentJoined,
            "-i",
            segNames[i],
            "-filter_complex_script",
            pairGraph,
            "-map",
            "[pv]",
            "-an",
            "-c:v",
            cfg.videoCodec,
            "-preset",
            "veryfast",
            "-crf",
            "17",
            "-r",
            String(cfg.fps),
            outPair,
          ],
          workDir
        );
        currentJoined = outPair;
        currentDur = xOffset + nextDur;
      }
      finalVideoInput = currentJoined;
      finalVideoDuration = Number(currentDur.toFixed(3));
    } else {
      const concatTxt = segNames.map((f) => `file '${f}'`).join("\n") + "\n";
      await fs.writeFile(path.join(workDir, "seg-concat.txt"), concatTxt, "utf8");
      await runFfmpegCommand(
        [
          "-y",
          "-v",
          "error",
          "-threads",
          "2",
          "-f",
          "concat",
          "-safe",
          "0",
          "-i",
          "seg-concat.txt",
          "-an",
          "-c:v",
          "copy",
          "joined-concat.mp4",
        ],
        workDir
      );
      finalVideoInput = "joined-concat.mp4";
    }

    ffmpegArgs.push("-i", finalVideoInput);
    filterLines.push(`[0:v]fps=${cfg.fps},settb=AVTB,setsar=1,format=${cfg.pixFmt}[vjoined]`);
  }

  let videoOutLabel = "vjoined";
  let nextInputIdx = segNames.length <= 2 ? segNames.length : 1;

  // Dual-Layer Hero Foreground + Rapidly Switching B-Roll Background
  if (recipe.dual_layer_overlay?.enabled && segNames.length >= 2) {
    const dl = recipe.dual_layer_overlay;
    const startSec = Number((finalVideoDuration * dl.start_ratio).toFixed(3));
    const endSec = Number(
      Math.max(startSec + 0.5, finalVideoDuration * dl.end_ratio).toFixed(3)
    );
    const heroNormFile = normalizedByAsset.get(blueprint.slots[0].assetIndex)!;
    const insetW = Math.round((cfg.width * dl.fg_scale) / 2) * 2;
    const insetH =
      dl.shape === "circle"
        ? insetW
        : Math.round((cfg.height * dl.fg_scale * 0.88) / 2) * 2;

    const heroIdx = nextInputIdx++;
    ffmpegArgs.push("-stream_loop", "-1", "-i", heroNormFile);

    filterLines.push(
      `[${videoOutLabel}]boxblur=12:2:enable='between(t,${startSec},${endSec})',eq=brightness=-0.12:enable='between(t,${startSec},${endSec})'[vbg_dl]`
    );

    if (dl.shape === "circle") {
      const maskFile = "circle-mask.png";
      const radius = Math.floor(insetW / 2) - 4;
      await runFfmpegCommand(
        [
          "-y",
          "-v",
          "error",
          "-f",
          "lavfi",
          "-i",
          `color=c=black:s=${insetW}x${insetW}`,
          "-vf",
          `format=gray,geq=lum='if(lte(hypot(X-W/2,Y-H/2),${radius}),255,0)'`,
          "-frames:v",
          "1",
          maskFile,
        ],
        workDir
      );
      const maskIdx = nextInputIdx++;
      ffmpegArgs.push("-loop", "1", "-i", maskFile);

      filterLines.push(
        `[${heroIdx}:v]fps=${cfg.fps},scale=${insetW}:${insetW}:force_original_aspect_ratio=increase,crop=${insetW}:${insetW},format=yuva420p[fg_scaled]`,
        `[${maskIdx}:v]format=gray[fg_mask]`,
        `[fg_scaled][fg_mask]alphamerge[fg_layer]`,
        `[vbg_dl][fg_layer]overlay=(W-w)/2:(H-h)/2:shortest=0:enable='between(t,${startSec},${endSec})'[vdl_out]`
      );
    } else {
      const border = dl.border_px > 0 ? `,drawbox=x=0:y=0:w=iw:h=ih:color=${dl.border_color}@0.9:t=${dl.border_px}` : "";
      filterLines.push(
        `[${heroIdx}:v]fps=${cfg.fps},scale=${insetW}:${insetH}:force_original_aspect_ratio=increase,crop=${insetW}:${insetH}${border},format=yuva420p[fg_layer]`,
        `[vbg_dl][fg_layer]overlay=(W-w)/2:(H-h)/2:shortest=0:enable='between(t,${startSec},${endSec})'[vdl_out]`
      );
    }

    videoOutLabel = "vdl_out";
  }

  const gradeExpr = buildGradeFilterFragment(recipe.grade);
  const fontsDirPath = path.resolve(process.cwd(), "fonts");
  let hasCustomFonts = false;
  try {
    const fontEntries = await fs.readdir(fontsDirPath);
    const ttfFiles = fontEntries.filter((f) => /\.(ttf|otf)$/i.test(f));
    if (ttfFiles.length > 0) {
      const workFonts = path.join(workDir, "fonts");
      await fs.mkdir(workFonts, { recursive: true });
      await Promise.all(
        ttfFiles.map((f) =>
          fs.copyFile(path.join(fontsDirPath, f), path.join(workFonts, f))
        )
      );
      hasCustomFonts = true;
    }
  } catch {
    hasCustomFonts = false;
  }

  const assFilter = hasCustomFonts ? `ass=${assFile}:fontsdir=fonts` : `ass=${assFile}`;
  const videoChain = [gradeExpr, assText ? assFilter : ""]
    .filter(Boolean)
    .join(",");

  filterLines.push(
    videoChain
      ? `[${videoOutLabel}]${videoChain},format=${cfg.pixFmt}[vout]`
      : `[${videoOutLabel}]format=${cfg.pixFmt}[vout]`
  );

  const hasAudio = Boolean(params.audioPath);
  const audioInputIdx = nextInputIdx++;
  if (params.audioPath) {
    const relAudio = path.basename(params.audioPath);
    const audioTarget = path.join(workDir, relAudio);
    if (path.resolve(params.audioPath) !== path.resolve(audioTarget)) {
      await fs.copyFile(params.audioPath, audioTarget);
    }
    const normAudioFile = "audio-norm.wav";
    await runFfmpegCommand(
      [
        "-y",
        "-v",
        "error",
        "-threads",
        "2",
        "-stream_loop",
        "-1",
        "-i",
        relAudio,
        "-t",
        (finalVideoDuration + 0.5).toFixed(3),
        "-vn",
        "-ac",
        "2",
        "-ar",
        String(cfg.audioSampleRate),
        normAudioFile,
      ],
      workDir
    );
    ffmpegArgs.push("-i", normAudioFile);
    filterLines.push(
      buildAudioMixGraph({
        musicInputIndex: audioInputIdx,
        totalDurationSec: finalVideoDuration,
        musicRules: recipe.music_rules,
      })
    );
  }

  const finalGraphText = filterLines.join(";\n");
  const finalGraphFile = "final.filtergraph.txt";
  const finalGraphPath = path.join(workDir, finalGraphFile);
  await fs.writeFile(finalGraphPath, finalGraphText, "utf8");

  console.info(
    `[RecipeCompiler:${recipe.id}] Filtergraph (${finalGraphFile}):\n${finalGraphText}`
  );

  await params.onProgress?.(82, "Encoding final 1080×1920 MP4...");

  const localOut = path.basename(params.outputPath);
  ffmpegArgs.push("-filter_complex_script", finalGraphFile, "-map", "[vout]");

  if (hasAudio) {
    ffmpegArgs.push(
      "-map",
      "[aout]",
      "-c:a",
      cfg.audioCodec,
      "-b:a",
      cfg.audioBitrate,
      "-ar",
      String(cfg.audioSampleRate),
      "-shortest"
    );
  } else {
    ffmpegArgs.push("-an");
  }

  ffmpegArgs.push(
    "-c:v",
    cfg.videoCodec,
    "-preset",
    cfg.preset,
    "-crf",
    String(cfg.crf),
    "-pix_fmt",
    cfg.pixFmt,
    "-r",
    String(cfg.fps),
    "-movflags",
    cfg.movflags,
    "-t",
    finalVideoDuration.toFixed(3),
    localOut
  );

  await runFfmpegCommand(ffmpegArgs, workDir);

  const localOutFull = path.join(workDir, localOut);
  if (path.resolve(localOutFull) !== path.resolve(params.outputPath)) {
    await fs.mkdir(path.dirname(params.outputPath), { recursive: true });
    await fs.copyFile(localOutFull, params.outputPath);
  }

  await params.onProgress?.(100, "Complete");

  return {
    outputPath: params.outputPath,
    filterGraphPath: finalGraphPath,
    filterGraphText: finalGraphText,
    durationSec: blueprint.totalDurationSec,
    renderMs: Date.now() - startedAt,
  };
}
