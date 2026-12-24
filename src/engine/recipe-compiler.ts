import fs from "node:fs/promises";
import path from "node:path";
import { buildAnimatedCaptionAss, pickCaptionAnimation } from "./animated-captions";
import { AMBIENCE_INPUT_ARGS, buildAmbienceBed } from "./ambience";
import { buildRecipeAssSubtitles } from "./ass-captions";
import { getEncodeSettings, getIntermediateEncodeSettings } from "./encode-config";
import { hasFfmpegFilter } from "./ffmpeg-capabilities";
import { colorLookToLutPreset, writeCubeLut } from "./lut-generator";
import { buildScaleCropFilter, normalizeMediaInput, runFfmpegCommand } from "./normalizer";
import {
  buildAudioMixGraph,
  buildGradeFilterFragment,
  buildSpeedRampFilterChain,
  PRIMITIVE_REGISTRY,
} from "./primitives";
import type { EffectRef, Recipe } from "./recipe-schema";
import { planSfxEvents, synthesizeSfxEvent } from "./sfx-synthesizer";
import type { PlannedReelBlueprint } from "./smart-planner";

const CUE_EFFECTS: Record<"none" | "whip" | "flash" | "zoom", EffectRef[]> = {
  none: [],
  whip: [{ primitive: "motion_blur_hit", params: { radius: 26, duration_sec: 0.16 } }],
  flash: [{ primitive: "flash_cut", params: { intensity: 0.85, duration_sec: 0.18 } }],
  zoom: [{ primitive: "punch_zoom", params: { start_scale: 1.0, end_scale: 1.15 } }],
};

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
  // Clean edits: real-time footage, hard cuts, no added camera moves on video, no cut sounds
  const isClean = recipe.edit_style === "clean";
  const useBRollSpeed = !isClean && recipe.cut_pattern.mode === "beat-snapped" && recipe.cut_pattern.min_cut_sec < 1.5;
  const useLensBlur = !isClean && /cinematic|film|moody|golden/.test(recipe.grade.preset);
  const isTimeline = Boolean(recipe.timeline?.length);
  const slotsN = blueprint.slots.length;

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

  const avgSegDur = blueprint.totalDurationSec / Math.max(1, slotsN);
  // Timeline recipes replay the reference's hard cuts. Pairwise xfade re-encodes the whole reel per cut, so cap it at 16 cuts.
  const useXfade = !isTimeline && !isClean && slotsN > 1 && slotsN <= 16 && xfadeSpecs.length > 0 && avgSegDur >= 0.52;
  // transDurs[i] is the overlap between segment i-1 and i. Segment i-1 renders that much longer,
  // so every cut still lands on its planned (beat) time instead of drifting earlier.
  const transSpecs = blueprint.slots.map((_, i) => (useXfade && i > 0 ? pickTransition(i) : null));
  const transDurs = blueprint.slots.map((s, i) => {
    const spec = transSpecs[i];
    return spec ? Math.min(spec.duration_sec, blueprint.slots[i - 1].durationSec * 0.35, s.durationSec * 0.35) : 0;
  });
  const segDurs = blueprint.slots.map((s, i) => s.durationSec + (transDurs[i + 1] ?? 0));
  const captionDuration = blueprint.totalDurationSec;

  const rampFor = (slot: (typeof blueprint.slots)[number]) =>
    isClean ? undefined : recipe.pacing.speed_ramps.find((r) => slot.slotId.startsWith(r.slot_id));

  // Source seconds consumed per output second, so sped-up segments still fill their full slot.
  const speedFactor = (slot: (typeof blueprint.slots)[number], i: number) => {
    const ramp = rampFor(slot);
    if (slot.isImage) return 1;
    if (ramp) return 1 / ramp.segments.reduce((acc, s) => acc + s.ratio / s.speed, 0);
    return useBRollSpeed && i > 0 && i < slotsN - 1 ? BROLL_SPEED : 1;
  };

  await params.onProgress?.(10, "Preparing footage (30fps, HDR->SDR, 9:16)...");

  // Step 1: stills are normalized once per asset; video cuts normalize inside their own render pass
  const imageDur = new Map<number, number>();
  blueprint.slots.forEach((s, i) => {
    if (s.isImage) imageDur.set(s.assetIndex, Math.max(imageDur.get(s.assetIndex) ?? 0, segDurs[i] + 1));
  });
  const normInput = (slot: (typeof blueprint.slots)[number]) => ({
    inputPath: slot.filePath,
    isHdr: slot.isHdr,
    cropFocusX: slot.cropFocusX,
    cropFocusY: slot.cropFocusY,
    targetWidth: cfg.width,
    targetHeight: cfg.height,
  });
  const normFiles = blueprint.slots.map((s) => `norm-img-${s.assetIndex}.mp4`);
  for (const [assetIndex, dur] of imageDur) {
    const slot = blueprint.slots.find((s) => s.assetIndex === assetIndex)!;
    await normalizeMediaInput({ ...normInput(slot), outputPath: path.join(workDir, `norm-img-${assetIndex}.mp4`), isImage: true, durationSec: dur });
  }

  await params.onProgress?.(14, "Cutting footage...");

  // Step 2: render each cut from exactly the source window it uses (seeked, so reused clips never run past the end)
  const segNames = blueprint.slots.map((_, i) => `seg-${i}.mp4`);
  // Two-pass stabilizer: smooths hand jitter, moving the frame at most 3% so the crop stays small
  const stabilizeFilter = async (inputArgs: string[], frameFilter: string, trf: string): Promise<string> => {
    if (!hasFfmpegFilter("vidstabdetect") || !hasFfmpegFilter("vidstabtransform")) return "";
    try {
      await runFfmpegCommand(
        ["-y", "-v", "error", "-threads", "2", ...inputArgs, "-an",
          "-vf", `${frameFilter},vidstabdetect=shakiness=6:accuracy=12:result=${trf}`, "-f", "null", "-"],
        workDir
      );
      const maxShift = Math.round(cfg.width * 0.03);
      return `vidstabtransform=input=${trf}:smoothing=12:maxshift=${maxShift}:maxangle=0.015:optzoom=1:interpol=bicubic,`;
    } catch (err) {
      console.warn("[RecipeCompiler] stabilizing skipped:", err instanceof Error ? err.message : err);
      return "";
    }
  };
  const renderCut = async (i: number) => {
    const slot = blueprint.slots[i];
    const normFile = normFiles[i];
    const segName = segNames[i];
    const outDur = segDurs[i];
    const srcDur = outDur * speedFactor(slot, i);
    const frames = Math.max(1, Math.round(outDur * cfg.fps));
    // Video cuts decode straight from the source: seek to the cut's in-point and normalize in the same pass
    const inputArgs = slot.isImage
      ? ["-i", normFile]
      : ["-ss", slot.inSec.toFixed(3), "-t", (srcDur + 0.3).toFixed(3), "-i", slot.filePath];
    const frameFilter = `${buildScaleCropFilter(normInput(slot))},fps=${cfg.fps}`;
    const steady = slot.stabilize && !slot.isImage ? await stabilizeFilter(inputArgs, frameFilter, `steady-${i}.trf`) : "";
    const src = slot.isImage ? "[0:v]" : `[0:v]${frameFilter},${steady}`;

    const ctx = {
      width: cfg.width,
      height: cfg.height,
      fps: cfg.fps,
      durationSec: outDur,
      focusX: slot.cropFocusX,
      focusY: slot.cropFocusY,
    };

    const bodyRef = recipe.effects.body.length > 0 ? [recipe.effects.body[i % recipe.effects.body.length]] : [];
    let effectRefs: EffectRef[];
    if (isClean && (slot.fx ?? "none") === "none") {
      effectRefs = slot.isImage ? recipe.effects.photo_default : [];
    } else if (slot.fx !== undefined) {
      // Timeline cue from the reference reel decides the treatment of this cut
      const base = slot.needsKenBurns ? recipe.effects.photo_default : bodyRef;
      effectRefs = slot.fx === "zoom" ? CUE_EFFECTS.zoom : [...base, ...CUE_EFFECTS[slot.fx]];
    } else if (i === 0) {
      effectRefs = recipe.effects.hook;
    } else if (slot.isDropBeat) {
      effectRefs = recipe.effects.drop;
    } else if (slot.needsKenBurns) {
      effectRefs = recipe.effects.photo_default;
    } else {
      effectRefs = bodyRef;
    }

    const lookFilter = slot.look === "bw" ? "hue=s=0" : slot.look === "invert" ? "negate" : "";
    const m = slot.match;
    const matchFilter = m
      ? [
          Math.abs(m.gamma - 1) > 0.02 ? `eq=gamma=${m.gamma}` : "",
          m.du || m.dv ? `lutyuv=u=clip(val+${m.du}\\,0\\,255):v=clip(val+${m.dv}\\,0\\,255)` : "",
        ]
          .filter(Boolean)
          .join(",")
      : "";
    const fxChain = [
      matchFilter,
      ...effectRefs.map((ef) => PRIMITIVE_REGISTRY[ef.primitive]?.(ef.params, ctx) ?? ""),
      lookFilter,
    ]
      .filter(Boolean)
      .join(",");
    // Hold the last frame if the source runs short, so every segment has exactly its planned frame count
    const hold = `tpad=stop_mode=clone:stop_duration=${outDur.toFixed(3)}`;

    const ramp = rampFor(slot);
    const segGraphParts: string[] = [];
    if (ramp && !slot.isImage) {
      segGraphParts.push(`${src}trim=start=0:end=${srcDur.toFixed(3)},setpts=PTS-STARTPTS[base]`);
      segGraphParts.push(
        buildSpeedRampFilterChain({
          inputLabel: "base",
          outputLabel: "ramped",
          clipDurationSec: srcDur,
          segments: ramp.segments,
          fps: cfg.fps,
        })
      );
      segGraphParts.push(
        `[ramped]${[hold, fxChain, "settb=AVTB", "format=yuv420p"].filter(Boolean).join(",")}[vseg]`
      );
    } else {
      const factor = speedFactor(slot, i);
      const baseTrim = slot.isImage
        ? `[0:v]trim=duration=${outDur.toFixed(3)},setpts=PTS-STARTPTS`
        : `${src}trim=start=0:end=${srcDur.toFixed(3)},setpts=(PTS-STARTPTS)/${factor.toFixed(3)}`;
      const fullFilter = [baseTrim, hold, fxChain, `fps=${cfg.fps}`, "settb=AVTB", "format=yuv420p"]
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
        ...inputArgs,
        "-filter_complex_script",
        segGraphFile,
        "-map",
        "[vseg]",
        "-an",
        "-frames:v",
        String(frames),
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

  };

  // ponytail: 3 cuts in flight (each ffmpeg runs 2 threads); raise for bigger machines
  let nextCut = 0;
  let cutsDone = 0;
  await Promise.all(
    Array.from({ length: Math.min(3, slotsN) }, async () => {
      while (nextCut < slotsN) {
        await renderCut(nextCut++);
        cutsDone++;
        await params.onProgress?.(14 + Math.round((cutsDone / slotsN) * 60), `Compiled segment ${cutsDone}/${slotsN}`);
      }
    })
  );

  // Step 3: Build final filtergraph script (xfade / concat + grade + ASS captions + audio)

  // Procedural LUT per render; kept local so a recipe object reused across renders never points at a deleted workDir file
  const grade =
    !recipe.grade.lut_cube && recipe.grade.preset !== "clean"
      ? { ...recipe.grade, lut_cube: await writeCubeLut(colorLookToLutPreset(recipe.grade.preset), workDir) }
      : recipe.grade;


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
        const spec = transSpecs[i]!;
        const transDur = transDurs[i];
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
        const spec = transSpecs[i]!;
        const nextDur = segDurs[i];
        const transDur = transDurs[i];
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
    const hero = blueprint.slots[0];
    const heroNormFile = "norm-hero.mp4";
    await normalizeMediaInput({
      ...normInput(hero),
      outputPath: path.join(workDir, heroNormFile),
      isImage: hero.isImage,
      seekStartSec: hero.isImage ? undefined : hero.inSec,
      durationSec: Math.max(4.5, endSec - startSec + 0.5),
    });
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

  const gradeExpr = buildGradeFilterFragment(grade);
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
  const sfxEvents = isTimeline || isClean ? [] : planSfxEvents({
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

  // Clean edits keep the footage's own sound under the music, or on its own when there is no music
  const naturalDb = !isClean ? null : recipe.music_rules.natural_sound_db === undefined ? -12 : recipe.music_rules.natural_sound_db;
  const ambienceFile =
    naturalDb === null
      ? null
      : await buildAmbienceBed({
          workDir,
          cuts: blueprint.slots,
          totalSec: finalVideoDuration,
          targetDb: recipe.music_rules.loudnorm_lufs + naturalDb,
          fadeOutSec: recipe.music_rules.fade_out_sec,
        });
  const hasAudio = Boolean(params.audioPath || ambienceFile);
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
    if (ambienceFile) ffmpegArgs.push(...AMBIENCE_INPUT_ARGS, "-i", ambienceFile);
    filterLines.push(
      buildAudioMixGraph({
        musicInputIndex: audioInputIdx,
        ambienceInputIndex: ambienceFile ? nextInputIdx++ : null,
        totalDurationSec: finalVideoDuration,
        musicRules: recipe.music_rules,
      })
    );
  } else if (ambienceFile) {
    ffmpegArgs.push(...AMBIENCE_INPUT_ARGS, "-i", ambienceFile);
    filterLines.push(`[${audioInputIdx}:a]loudnorm=I=-16:TP=-1.5:LRA=11[aout]`);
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
    durationSec: finalVideoDuration,
    renderMs: Date.now() - startedAt,
  };
}
