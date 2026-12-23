import fs from "node:fs/promises";
import path from "node:path";
import { buildAnimatedCaptionAss, pickCaptionAnimation } from "./animated-captions";
import { buildRecipeAssSubtitles } from "./ass-captions";
import { getEncodeSettings, getIntermediateEncodeSettings } from "./encode-config";
import { colorLookToLutPreset, writeCubeLut } from "./lut-generator";
import { normalizeMediaInput, probeNormalizedDuration, runFfmpegCommand } from "./normalizer";
import {
  buildAudioMixGraph,
  buildGradeFilterFragment,
  buildSpeedRampFilterChain,
  PRIMITIVE_REGISTRY,
} from "./primitives";
import type { Recipe } from "./recipe-schema";
import { planSfxEvents, synthesizeSfxEvent } from "./sfx-synthesizer";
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
  const intCfg = getIntermediateEncodeSettings();
  const { workDir, recipe, blueprint } = params;
  await fs.mkdir(workDir, { recursive: true });

  // ponytail: smart technique selection from recipe personality
  const cleanBRoll = ["visual_beats_only", "none"].includes(recipe.text_templates.body_caption_source);
  const BROLL_SPEED = 1.15;
  const useBRollSpeed = recipe.cut_pattern.mode === "beat-snapped" && recipe.cut_pattern.min_cut_sec < 1.5;
  const useLensBlur = /cinematic|film|moody|golden/.test(recipe.grade.preset);

  // Precompute actual segment durations accounting for B-roll speed ramp
  const segDurs = blueprint.slots.map((slot, i) => {
    if (!useBRollSpeed || i === 0 || i === blueprint.slots.length - 1 || slot.isImage) return slot.durationSec;
    const hasRamp = recipe.pacing.speed_ramps.some((r) => slot.slotId.startsWith(r.slot_id));
    return hasRamp ? slot.durationSec : slot.durationSec / BROLL_SPEED;
  });
  const captionDuration = useBRollSpeed
    ? blueprint.totalDurationSec * segDurs.reduce((s, d) => s + d, 0) / blueprint.slots.reduce((s, sl) => s + sl.durationSec, 0)
    : blueprint.totalDurationSec;

  await params.onProgress?.(10, "Normalizing footage (30fps, HDR->SDR, 9:16)...");

  // Step 1: Normalize each unique asset referenced by the blueprint
  const assetUseCounts = new Map<number, number>();
  const maxEndByAsset = new Map<number, number>();
  for (const slot of blueprint.slots) {
    assetUseCounts.set(slot.assetIndex, (assetUseCounts.get(slot.assetIndex) ?? 0) + 1);
    const slotEnd = slot.inSec + slot.durationSec;
    maxEndByAsset.set(
      slot.assetIndex,
      Math.max(maxEndByAsset.get(slot.assetIndex) ?? 0, slotEnd)
    );
  }

  const normalizedByAsset = new Map<number, string>();
  const preSeekedOffsetByAsset = new Map<number, number>();
  const normDurationByAsset = new Map<number, number>();
  for (const slot of blueprint.slots) {
    if (normalizedByAsset.has(slot.assetIndex)) continue;
    const normName = `norm-${slot.assetIndex}.mp4`;
    const normPath = path.join(workDir, normName);
    const singleUseVideo = !slot.isImage && (assetUseCounts.get(slot.assetIndex) ?? 0) === 1;
    const seekOffset = singleUseVideo && slot.inSec > 0 ? slot.inSec : 0;
    const neededDur = singleUseVideo
      ? Math.max(4.5, slot.durationSec + 1.5)
      : Math.max(4.5, (maxEndByAsset.get(slot.assetIndex) ?? slot.durationSec) + 1.5);
    await normalizeMediaInput({
      inputPath: slot.filePath,
      outputPath: normPath,
      isImage: slot.isImage,
      isHdr: slot.isHdr,
      cropFocusX: slot.cropFocusX,
      cropFocusY: slot.cropFocusY,
      seekStartSec: seekOffset > 0 ? seekOffset : undefined,
      durationSec: neededDur,
      targetWidth: cfg.width,
      targetHeight: cfg.height,
    });
    const normDur = await probeNormalizedDuration(normPath);
    normalizedByAsset.set(slot.assetIndex, normName);
    preSeekedOffsetByAsset.set(slot.assetIndex, seekOffset);
    normDurationByAsset.set(slot.assetIndex, normDur ?? neededDur);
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

    const normDur = normDurationByAsset.get(slot.assetIndex) ?? slot.durationSec;
    const rawTrimStart = Math.max(
      0,
      slot.inSec - (preSeekedOffsetByAsset.get(slot.assetIndex) ?? 0)
    );
    const maxValidStart = Math.max(0, normDur - slot.durationSec - 0.05);
    const segTrimStart = Math.min(rawTrimStart, maxValidStart);
    const padFilter =
      !slot.isImage && normDur < slot.durationSec + 0.05
        ? `tpad=stop_mode=clone:stop_duration=${(slot.durationSec - normDur + 0.2).toFixed(3)},`
        : "";
    const segGraphParts: string[] = [];
    if (ramp && !slot.isImage) {
      segGraphParts.push(
        `[0:v]${padFilter}trim=start=${segTrimStart.toFixed(3)}:end=${(segTrimStart + slot.durationSec).toFixed(3)},setpts=PTS-STARTPTS[base]`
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
      // B-roll speed ramp: 1.15x on middle non-image segments for beat-snapped recipes
      const isBRollSpeedSeg = useBRollSpeed && i > 0 && i < blueprint.slots.length - 1 && !slot.isImage;
      const setPts = isBRollSpeedSeg
        ? `setpts=(PTS-STARTPTS)/${BROLL_SPEED.toFixed(3)}`
        : "setpts=PTS-STARTPTS";
      const baseTrim = slot.isImage
        ? `[0:v]trim=duration=${slot.durationSec.toFixed(3)},setpts=PTS-STARTPTS`
        : `[0:v]${padFilter}trim=start=${segTrimStart.toFixed(3)}:end=${(segTrimStart + slot.durationSec).toFixed(3)},${setPts}`;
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
        intCfg.codec,
        "-preset",
        intCfg.preset,
        "-crf",
        String(intCfg.crf),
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

  // Generate procedural LUT if recipe has a grade preset but no custom LUT
  if (!recipe.grade.lut_cube && recipe.grade.preset !== "clean") {
    const lutPreset = colorLookToLutPreset(recipe.grade.preset);
    const lutFile = await writeCubeLut(lutPreset, workDir);
    recipe.grade.lut_cube = lutFile;
  }

  // Caption restraint — clean B-roll for visual-first recipes, keep captions for narrative/listicle
  const captionScript: typeof blueprint.script = cleanBRoll
    ? { ...blueprint.script, scenes: blueprint.script.scenes.map((sc) => ({ ...sc, onScreenText: "" })) }
    : blueprint.script;

  const animation = pickCaptionAnimation(
    blueprint.bpm,
    Boolean(params.timedWords?.length),
    recipe.caption_style.preset
  );
  const useAnimatedCaptions = animation !== "color-wipe" || (params.timedWords && params.timedWords.length >= 3);
  const assText = useAnimatedCaptions
    ? buildAnimatedCaptionAss({
        recipe,
        script: captionScript,
        totalDurationSec: captionDuration,
        timedWords: params.timedWords,
        bpm: blueprint.bpm,
      })
    : buildRecipeAssSubtitles({
        recipe,
        script: captionScript,
        totalDurationSec: captionDuration,
        timedWords: params.timedWords,
      });
  const assFile = "captions.ass";
  await fs.writeFile(path.join(workDir, assFile), assText, "utf8");

  const xfadeSpecs = recipe.transition_set.filter((t) => t.type === "xfade");
  // ponytail: pad transition pool to 3+ to avoid monotonous repetition
  const transPool = xfadeSpecs.length >= 3 ? xfadeSpecs : [
    ...xfadeSpecs,
    ...([
      { type: "xfade" as const, name: "dissolve" as const, duration_sec: 0.4 },
      { type: "xfade" as const, name: "fade" as const, duration_sec: 0.35 },
      { type: "xfade" as const, name: "smoothleft" as const, duration_sec: 0.35 },
    ] satisfies typeof xfadeSpecs).filter(
      (n) => !xfadeSpecs.some((x) => x.name === n.name)
    ).slice(0, 3 - xfadeSpecs.length),
  ];
  let prevTransName = "";
  function pickTransition(i: number) {
    let idx = (i - 1) % transPool.length;
    if (transPool.length > 1 && transPool[idx].name === prevTransName) {
      idx = (idx + 1) % transPool.length;
    }
    prevTransName = transPool[idx].name;
    return transPool[idx];
  }

  const avgSegDur =
    blueprint.slots.reduce((s, x) => s + x.durationSec, 0) /
    Math.max(1, blueprint.slots.length);
  // Apply xfade switches whenever average segment duration >= 0.52s
  const useXfade = segNames.length > 1 && xfadeSpecs.length > 0 && avgSegDur >= 0.52;

  let finalVideoInput = segNames[0];
  let finalVideoDuration = blueprint.totalDurationSec;
  const actualCutTimes: number[] = [];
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
      finalVideoDuration = segDurs[0];
    } else if (useXfade) {
      let prevLabel = "vs0";
      let offset = segDurs[0];
      for (let i = 1; i < segNames.length; i++) {
        const spec = pickTransition(i);
        const transDur = Math.min(
          spec.duration_sec,
          segDurs[i - 1] * 0.35,
          segDurs[i] * 0.35
        );
        const xOffset = Math.max(0.05, offset - transDur);
        actualCutTimes.push(xOffset + transDur / 2);
        const nextLabel = i === segNames.length - 1 ? "vjoined" : `vx${i}`;
        filterLines.push(
          `[${prevLabel}][vs${i}]xfade=transition=${spec.name}:duration=${transDur.toFixed(3)}:offset=${xOffset.toFixed(3)}[${nextLabel}]`
        );
        prevLabel = nextLabel;
        offset = xOffset + segDurs[i];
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
      let currentDur = segDurs[0];
      for (let i = 1; i < segNames.length; i++) {
        const spec = pickTransition(i);
        const nextDur = segDurs[i];
        const transDur = Math.min(spec.duration_sec, currentDur * 0.35, nextDur * 0.35);
        const xOffset = Math.max(0.05, currentDur - transDur);
        actualCutTimes.push(xOffset + transDur / 2);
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
            intCfg.codec,
            "-preset",
            intCfg.preset,
            "-crf",
            String(intCfg.crf),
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

  // Fallback: for concat paths (no xfade), derive cut times from cumulative segment durations
  if (actualCutTimes.length === 0 && segNames.length > 1) {
    let acc = 0;
    for (let ci = 0; ci < segNames.length - 1; ci++) {
      acc += segDurs[ci];
      actualCutTimes.push(acc);
    }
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

  // Lens blur vignette — radial DoF simulation for cinematic/film presets
  if (useLensBlur) {
    const maskFile = "lens-mask.pgm";
    const cx = cfg.width / 2, cy = cfg.height / 2;
    const innerR = Math.min(cfg.width, cfg.height) * 0.3;
    const range = Math.min(cfg.width, cfg.height) * 0.2;
    const hdr = Buffer.from(`P5\n${cfg.width} ${cfg.height}\n255\n`, "ascii");
    const px = Buffer.alloc(cfg.width * cfg.height);
    for (let y = 0; y < cfg.height; y++) {
      for (let x = 0; x < cfg.width; x++) {
        const d = Math.hypot(x - cx, y - cy);
        px[y * cfg.width + x] = Math.round(Math.min(1, Math.max(0, (d - innerR) / range)) * 255);
      }
    }
    await fs.writeFile(path.join(workDir, maskFile), Buffer.concat([hdr, px]));

    const maskIdx = nextInputIdx++;
    ffmpegArgs.push("-stream_loop", "-1", "-i", maskFile);
    const dofIn = videoOutLabel;
    filterLines.push(
      `[${dofIn}]split[_ls][_lb]`,
      `[_lb]gblur=sigma=4[_lbg]`,
      `[${maskIdx}:v]format=gray,fps=${cfg.fps},settb=AVTB[_lmask]`,
      `[_ls][_lbg][_lmask]maskedmerge[_ldof]`
    );
    videoOutLabel = "_ldof";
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

  // Generate SFX events aligned to actual xfade cut midpoints (not blueprint start times)
  const sfxEvents = planSfxEvents({
    cutTimingsSec: actualCutTimes,
    spikesSec: actualCutTimes.filter((_, i) => i % 3 === 0),
    bpm: blueprint.bpm,
    totalDurationSec: finalVideoDuration,
    dropTimestampSec: finalVideoDuration * recipe.cut_pattern.drop_timestamp_ratio,
  });
  const sfxPaths: string[] = [];
  for (let si = 0; si < sfxEvents.length; si++) {
    const sfxBuf = synthesizeSfxEvent(sfxEvents[si]);
    const sfxName = `sfx-${si}.wav`;
    await fs.writeFile(path.join(workDir, sfxName), Buffer.from(sfxBuf));
    sfxPaths.push(sfxName);
  }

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

  // Mix SFX into audio (each SFX is a short WAV placed at its event time)
  if (sfxPaths.length > 0 && hasAudio) {
    const sfxInputIndices: number[] = [];
    for (const sfxFile of sfxPaths) {
      sfxInputIndices.push(nextInputIdx++);
      ffmpegArgs.push("-i", sfxFile);
    }
    // Merge SFX tracks into one, then mix with main audio
    const sfxLabels = sfxInputIndices.map((idx, i) => {
      const ev = sfxEvents[i];
      const label = `sfx${i}`;
      const gainLinear = Math.pow(10, (ev.gainDb ?? -6) / 20);
      filterLines.push(
        `[${idx}:a]adelay=${Math.round(ev.timestampSec * 1000)}|${Math.round(ev.timestampSec * 1000)},volume=${gainLinear.toFixed(2)}[${label}]`
      );
      return `[${label}]`;
    });
    filterLines.push(
      `${sfxLabels.join("")}amix=inputs=${sfxLabels.length}:duration=longest:normalize=0[sfx_mix]`
    );
    // Re-route: replace [aout] with mixed version
    const lastAudioLine = filterLines.findIndex((l) => l.includes("[aout]"));
    if (lastAudioLine >= 0) {
      filterLines[lastAudioLine] = filterLines[lastAudioLine].replace("[aout]", "[aout_pre]");
      filterLines.push(
        `[aout_pre][sfx_mix]amix=inputs=2:duration=first:weights=1 0.35:normalize=0[aout]`
      );
    }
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
