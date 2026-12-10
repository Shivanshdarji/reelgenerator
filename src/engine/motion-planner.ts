export type MotionStyle =
  | "punchy"
  | "smooth"
  | "mixed"
  | "kinetic-hook"
  | "split-triptych"
  | "split-duo"
  | "polaroid-collage";

export type ColorLook = "clean" | "warm-cafe" | "punchy" | "teal-orange" | "film" | "cinematic-warm" | "cinematic-cool" | "moody-desaturated" | "golden-hour";
export type MotionType = "push" | "pull" | "drift_left" | "drift_right" | "punch";
export type EntryFx = "none" | "flash" | "punch" | "rgb" | "fade";

export interface SourceClipInfo {
  filePath: string;
  durationSec: number;
  width: number | null;
  height: number | null;
  fps: number;
  isHdr: boolean;
  isImage?: boolean;
}

export interface ShotWindow {
  clipIndex: number;
  filePath: string;
  startSec: number;
  endSec: number;
  fps: number;
  isHdr: boolean;
  isImage?: boolean;
}

export interface PlannedCut {
  index: number;
  clipIndex: number;
  filePath: string;
  inSec: number;
  frames: number;
  durationSec: number;
  speed: number;
  baseZoom: number;
  motion: MotionType;
  entryFx: EntryFx;
  exitFade: boolean;
  isHdr: boolean;
  srcFps: number;
  isImage?: boolean;
  stutter?: boolean;
}

export interface MotionPlan {
  seed: number;
  style: MotionStyle;
  look: ColorLook;
  bpm: number;
  totalDurationSec: number;
  cuts: PlannedCut[];
  cutTimingsSec: number[];
  spikeSynced: boolean;
}

export const FPS = 30;

export const COLOR_LOOK_FILTERS: Record<ColorLook, string> = {
  clean: "eq=contrast=1.05:saturation=1.08",
  "warm-cafe":
    "colorbalance=rs=0.04:gs=0.02:bs=-0.05:rh=0.04:bh=-0.04,eq=contrast=1.07:saturation=1.12",
  punchy: "eq=contrast=1.14:saturation=1.24:gamma=0.97,unsharp=5:5:0.5",
  "teal-orange":
    "colorbalance=rs=-0.05:gs=-0.01:bs=0.07:rh=0.06:bh=-0.06,eq=contrast=1.10:saturation=1.14",
  film: "eq=contrast=1.06:saturation=0.86:gamma=1.02,vignette=PI/6",
  "cinematic-warm":
    "colorbalance=rs=0.03:gs=0.01:bs=-0.03:rh=0.03:bh=-0.03,eq=contrast=1.04:saturation=1.03",
  "cinematic-cool":
    "colorbalance=rs=-0.02:gs=0.005:bs=0.03:rh=-0.02:bh=0.02,eq=contrast=1.04:saturation=0.96",
  "moody-desaturated":
    "eq=contrast=1.06:saturation=0.82:gamma=0.97",
  "golden-hour":
    "colorbalance=rs=0.04:gs=0.02:bs=-0.04:rh=0.03:bh=-0.03,eq=contrast=1.03:saturation=1.08",
};

export function createSeededRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function randomSeed(): number {
  return Math.floor(Math.random() * 900_000) + 100_000;
}

function shuffleWithRng<T>(arr: T[], rng: () => number): T[] {
  const copy = [...arr];
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rng() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

export function extractShotWindows(clips: SourceClipInfo[]): ShotWindow[] {
  const windows: ShotWindow[] = [];

  clips.forEach((clip, clipIndex) => {
    if (clip.isImage) {
      windows.push({
        clipIndex,
        filePath: clip.filePath,
        startSec: 0,
        endSec: 5.0,
        fps: FPS,
        isHdr: false,
        isImage: true,
      });
      return;
    }

    const dur = Math.max(1.0, clip.durationSec);
    const safeStart = dur > 3.0 ? 0.15 : 0.0;
    const safeEnd = dur > 3.0 ? dur - 0.15 : dur;
    const usable = Math.max(0.8, safeEnd - safeStart);

    const targetSlices =
      clips.length === 1
        ? Math.min(12, Math.max(4, Math.floor(usable / 2.2)))
        : Math.min(4, Math.max(1, Math.floor(usable / 2.5)));

    const step = usable / targetSlices;
    for (let s = 0; s < targetSlices; s += 1) {
      const wStart = safeStart + s * step;
      const wEnd = Math.min(safeEnd, wStart + Math.max(1.5, Math.min(3.8, step)));
      if (wEnd - wStart >= 0.7) {
        windows.push({
          clipIndex,
          filePath: clip.filePath,
          startSec: Number(wStart.toFixed(3)),
          endSec: Number(wEnd.toFixed(3)),
          fps: clip.fps || 30,
          isHdr: clip.isHdr,
        });
      }
    }
  });

  return windows;
}

export function pickStyleForSeed(
  requested: MotionStyle | "auto" | undefined,
  rng: () => number
): MotionStyle {
  if (requested && requested !== "auto") {
    return requested;
  }
  const styles: MotionStyle[] = [
    "kinetic-hook",
    "split-triptych",
    "split-duo",
    "polaroid-collage",
    "punchy",
    "mixed",
  ];
  return styles[Math.floor(rng() * styles.length)];
}

export function pickLookForStyle(style: MotionStyle, rng: () => number): ColorLook {
  const pool: ColorLook[] =
    style === "punchy" || style === "polaroid-collage"
      ? ["punchy", "warm-cafe", "teal-orange", "clean"]
      : style === "smooth" || style === "split-triptych" || style === "split-duo"
        ? ["warm-cafe", "film", "clean"]
        : ["warm-cafe", "clean", "teal-orange", "punchy"];
  return pool[Math.floor(rng() * pool.length)];
}

/**
 * Builds cut durations locked onto real audio beats & transient spikes when available,
 * otherwise uses a rhythmic BPM half-beat grid tailored to the MotionStyle.
 */
function buildCutDurations(params: {
  style: MotionStyle;
  totalSec: number;
  bpm: number;
  spikesSec?: number[];
  beatGridSec?: number[];
  rng: () => number;
}): { durations: number[]; spikeSynced: boolean } {
  const { style, totalSec, bpm, spikesSec, beatGridSec, rng } = params;

  if (style === "split-triptych" || style === "split-duo") {
    const segDur = Math.min(11.0, Math.max(7.0, totalSec));
    return {
      durations: [segDur],
      spikeSynced: Boolean((spikesSec?.length ?? 0) > 0 || (beatGridSec?.length ?? 0) > 0),
    };
  }

  // Merge strong spikes + phase-locked beat grid into sorted beat landmarks
  const mergedCandidates = Array.from(
    new Set([...(spikesSec ?? []), ...(beatGridSec ?? [])])
  )
    .filter((t) => t >= 0.4 && t <= totalSec - 0.35)
    .sort((a, b) => a - b);

  // Deduplicate hits closer than 0.25s, preferring detected onset spikes
  const landmarks: number[] = [];
  for (const t of mergedCandidates) {
    if (landmarks.length === 0 || t - landmarks[landmarks.length - 1] >= 0.28) {
      landmarks.push(t);
    }
  }

  if (landmarks.length >= 3) {
    const boundaries = [0];
    const minCut =
      style === "smooth"
        ? 1.15
        : style === "kinetic-hook"
          ? 0.42
          : style === "punchy" || style === "polaroid-collage"
            ? 0.42
            : 0.52;

    for (let idx = 0; idx < landmarks.length; idx += 1) {
      const hit = landmarks[idx];
      const prev = boundaries[boundaries.length - 1];
      const delta = hit - prev;

      // Hold the first cut ~1.6s on kinetic-hook so the editorial typography hook lands cleanly
      if (boundaries.length === 1 && style === "kinetic-hook" && delta < 1.55) {
        continue;
      }

      if (delta < minCut) continue;

      const wantSkip =
        style === "smooth"
          ? delta < 1.75 && rng() < 0.45
          : style === "mixed"
            ? boundaries.length % 2 === 1 && delta < 1.2 && rng() < 0.5
            : false;

      if (!wantSkip || delta >= 1.9) {
        boundaries.push(hit);
      }
    }

    if (totalSec - boundaries[boundaries.length - 1] >= 0.42) {
      boundaries.push(totalSec);
    } else {
      boundaries[boundaries.length - 1] = totalSec;
    }

    const durations: number[] = [];
    for (let i = 0; i < boundaries.length - 1; i += 1) {
      durations.push(boundaries[i + 1] - boundaries[i]);
    }
    if (durations.length >= 3) {
      return { durations, spikeSynced: true };
    }
  }

  // Fallback rhythmic BPM half-beat grid
  const halfBeatSec = 60 / bpm / 2;
  const durations: number[] = [];
  let elapsed = 0;
  let cutIdx = 0;

  while (elapsed < totalSec - 0.5) {
    let beatsMult: number;
    if (cutIdx === 0) {
      beatsMult = style === "kinetic-hook" ? 6 : style === "punchy" ? 3 : 4;
    } else if (style === "punchy" || style === "polaroid-collage") {
      beatsMult = [1, 2, 2][Math.floor(rng() * 3)];
    } else if (style === "smooth") {
      beatsMult = [4, 5, 6][Math.floor(rng() * 3)];
    } else {
      beatsMult =
        cutIdx % 2 === 0
          ? [3, 4][Math.floor(rng() * 2)]
          : [1, 2][Math.floor(rng() * 2)];
    }

    let dur = Math.max(0.45, Math.min(2.4, beatsMult * halfBeatSec));
    if (elapsed + dur > totalSec) {
      dur = totalSec - elapsed;
    }
    if (dur < 0.4 && durations.length > 0) {
      durations[durations.length - 1] += dur;
      break;
    }
    durations.push(dur);
    elapsed += dur;
    cutIdx += 1;
  }

  return { durations, spikeSynced: false };
}

export function planMotionReel(params: {
  clips: SourceClipInfo[];
  targetDurationSec: number;
  seed?: number;
  style?: MotionStyle | "auto";
  look?: ColorLook;
  bpm?: number;
  spikesSec?: number[];
  beatGridSec?: number[];
}): MotionPlan {
  if (params.clips.length === 0) {
    throw new Error("At least one clip is required to plan a motion reel.");
  }

  const seed = params.seed ?? randomSeed();
  const rng = createSeededRng(seed);
  const style = pickStyleForSeed(params.style, rng);
  const look = params.look ?? pickLookForStyle(style, rng);

  const bpm =
    params.bpm ??
    (style === "punchy"
      ? [118, 124, 128][Math.floor(rng() * 3)]
      : style === "smooth" || style === "split-triptych"
        ? [92, 100, 108][Math.floor(rng() * 3)]
        : [108, 116, 120][Math.floor(rng() * 3)]);

  const totalSec = Math.max(6, Math.min(24, params.targetDurationSec));
  const baseWindows = extractShotWindows(params.clips);

  if (style === "split-triptych" || style === "split-duo") {
    const panelCount = style === "split-triptych" ? 3 : 2;
    const shuffled = shuffleWithRng(baseWindows, rng);
    const chosen: ShotWindow[] = [];
    for (const w of shuffled) {
      if (chosen.length === 0) {
        chosen.push(w);
      } else if (
        params.clips.length >= panelCount &&
        !chosen.some((c) => c.filePath === w.filePath)
      ) {
        chosen.push(w);
      } else if (
        params.clips.length < panelCount &&
        !chosen.some((c) => Math.abs(c.startSec - w.startSec) < 0.6 && c.filePath === w.filePath)
      ) {
        chosen.push(w);
      }
      if (chosen.length >= panelCount) break;
    }
    while (chosen.length < panelCount) {
      chosen.push(shuffled[chosen.length % shuffled.length]);
    }

    const dur = Math.min(11.0, Math.max(7.0, totalSec));
    const frames = Math.round(dur * FPS);
    const exactDur = frames / FPS;
    const motions: MotionType[] = ["push", "drift_right", "pull"];

    const cuts: PlannedCut[] = chosen.map((win, idx) => {
      const span = win.endSec - win.startSec;
      const speed = !win.isImage && span < exactDur ? Math.max(0.65, span / exactDur) : 1.0;
      return {
        index: idx,
        clipIndex: win.clipIndex,
        filePath: win.filePath,
        inSec: win.isImage ? 0 : win.startSec,
        frames,
        durationSec: exactDur,
        speed: Number(speed.toFixed(3)),
        baseZoom: 1.04,
        motion: motions[idx % motions.length],
        entryFx: idx === 0 ? "fade" : "none",
        exitFade: true,
        isHdr: win.isHdr,
        srcFps: win.fps,
        isImage: win.isImage,
      };
    });

    return {
      seed,
      style,
      look,
      bpm,
      totalDurationSec: exactDur,
      cuts,
      cutTimingsSec: [0, exactDur],
      spikeSynced: Boolean((params.spikesSec?.length ?? 0) > 0 || (params.beatGridSec?.length ?? 0) > 0),
    };
  }

  const { durations: cutDurationsSec, spikeSynced } = buildCutDurations({
    style,
    totalSec,
    bpm,
    spikesSec: params.spikesSec,
    beatGridSec: params.beatGridSec,
    rng,
  });

  let queue = shuffleWithRng(baseWindows, rng);
  let prevFile = "";
  let prevWindowStart = -1;
  let prevFx: EntryFx = "none";

  const cuts: PlannedCut[] = [];
  let accumFrames = 0;

  for (let i = 0; i < cutDurationsSec.length; i += 1) {
    const dur = cutDurationsSec[i];
    const frames = Math.max(12, Math.round(dur * FPS));
    const exactDur = frames / FPS;

    const prevCut = cuts[cuts.length - 1];
    if (
      style === "punchy" &&
      prevCut &&
      !prevCut.stutter &&
      !prevCut.isImage &&
      exactDur <= 0.6 &&
      rng() < 0.3
    ) {
      const parentWin = baseWindows.find(
        (w) =>
          w.filePath === prevCut.filePath &&
          Math.abs(w.startSec - prevCut.inSec) < 1.5
      );
      const nextIn = prevCut.inSec + prevCut.durationSec * prevCut.speed;
      if (parentWin && nextIn + exactDur <= parentWin.endSec) {
        cuts.push({
          index: i,
          clipIndex: prevCut.clipIndex,
          filePath: prevCut.filePath,
          inSec: Number(nextIn.toFixed(3)),
          frames,
          durationSec: exactDur,
          speed: 1.0,
          baseZoom: Number((prevCut.baseZoom + 0.12).toFixed(2)),
          motion: "punch",
          entryFx: "none",
          exitFade: i === cutDurationsSec.length - 1,
          isHdr: prevCut.isHdr,
          srcFps: prevCut.srcFps,
          stutter: true,
        });
        accumFrames += frames;
        continue;
      }
    }

    if (queue.length === 0) {
      queue = shuffleWithRng(baseWindows, rng);
    }

    let pickIdx = queue.findIndex(
      (w) =>
        (params.clips.length > 1 ? w.filePath !== prevFile : true) &&
        Math.abs(w.startSec - prevWindowStart) > 0.5
    );
    if (pickIdx === -1) pickIdx = 0;
    const win = queue.splice(pickIdx, 1)[0];

    prevFile = win.filePath;
    prevWindowStart = win.startSec;

    let speed = 1.0;
    let inSec = 0;
    if (!win.isImage) {
      if (style !== "punchy" && win.fps >= 48 && exactDur >= 1.1 && rng() < 0.35) {
        speed = 0.5;
      }
      const maxSpan = win.endSec - win.startSec;
      const needSpan = exactDur * speed;
      if (maxSpan < needSpan) {
        speed = Math.max(0.65, maxSpan / exactDur);
      }

      const offsetMax = Math.max(0, maxSpan - exactDur * speed);
      inSec = Number((win.startSec + rng() * offsetMax).toFixed(3));
    }

    const motions: MotionType[] =
      style === "smooth"
        ? ["push", "pull", "drift_left", "drift_right"]
        : ["push", "pull", "punch", "drift_left", "drift_right"];
    const motion = motions[Math.floor(rng() * motions.length)];

    let entryFx: EntryFx = "none";
    if (i === 0) {
      entryFx = style === "smooth" || style === "kinetic-hook" ? "fade" : "punch";
    } else if (style === "punchy" || style === "polaroid-collage") {
      const fxPool: EntryFx[] = ["flash", "punch", "rgb", "none"];
      entryFx = fxPool[Math.floor(rng() * fxPool.length)];
    } else if (style === "mixed" || style === "kinetic-hook") {
      const fxPool: EntryFx[] = ["punch", "flash", "fade", "none", "none"];
      entryFx = fxPool[Math.floor(rng() * fxPool.length)];
    } else {
      entryFx = rng() < 0.25 ? "fade" : "none";
    }
    if (entryFx === prevFx && entryFx !== "none") {
      entryFx = "none";
    }
    prevFx = entryFx;

    cuts.push({
      index: i,
      clipIndex: win.clipIndex,
      filePath: win.filePath,
      inSec,
      frames,
      durationSec: exactDur,
      speed: Number(speed.toFixed(3)),
      baseZoom: Number((1.02 + rng() * 0.06).toFixed(2)),
      motion,
      entryFx,
      exitFade: i === cutDurationsSec.length - 1,
      isHdr: win.isHdr,
      srcFps: win.fps,
      isImage: win.isImage,
    });
    accumFrames += frames;
  }

  const cutTimingsSec: number[] = [0];
  let accSec = 0;
  for (const c of cuts) {
    accSec += c.durationSec;
    cutTimingsSec.push(Number(accSec.toFixed(3)));
  }

  return {
    seed,
    style,
    look,
    bpm,
    totalDurationSec: Number((accumFrames / FPS).toFixed(3)),
    cuts,
    cutTimingsSec,
    spikeSynced,
  };
}
