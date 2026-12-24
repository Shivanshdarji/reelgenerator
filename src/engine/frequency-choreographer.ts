import { spawn } from "node:child_process";

export type AudioTrigger =
  | "bass_drop"
  | "vocal_hold"
  | "high_riser"
  | "silence_dip";

export type PaceShift = "fast_to_slow" | "slow_to_fast" | "steady";

export interface BandEnvelope {
  /** Sample rate of the envelope in Hz (10 = 100ms windows) */
  hz: number;
  bass: number[];
  vocal: number[];
  high: number[];
}

export interface CutChoreography {
  t: number;
  durationSec: number;
  trigger: AudioTrigger;
  paceShift: PaceShift;
  bassLevel: number;
  vocalLevel: number;
  highLevel: number;
  suggestedFx: "none" | "whip" | "flash" | "zoom";
  suggestedTransition: "zoomin" | "smoothleft" | "dissolve" | "fadefast" | "wipeleft" | "fade";
  suggestedEffect: "flash_cut" | "whip_shake" | "beat_pump" | "punch_zoom" | "glitch_rgb" | "drift_pan" | "soft_fade";
}

export interface LearnedPatternInput {
  patternKey: string;
  trigger: AudioTrigger;
  paceShift: PaceShift;
  fx: string;
  look: string;
  transitionName: string;
  effectPrimitive: string;
}

async function extractBandRms(
  mediaPath: string,
  filterExpr: string,
  maxSeconds = 35
): Promise<number[]> {
  const ffmpegBin = process.env.FFMPEG_PATH || "ffmpeg";
  const sampleRate = 8000;
  const windowSamples = 800; // 100ms windows -> 10 Hz envelope

  const pcm = await new Promise<Buffer>((resolve) => {
    const chunks: Buffer[] = [];
    const proc = spawn(ffmpegBin, [
      "-v", "quiet",
      "-t", String(maxSeconds),
      "-i", mediaPath,
      "-vn",
      "-af", `${filterExpr},aresample=${sampleRate}`,
      "-ac", "1",
      "-f", "s16le",
      "pipe:1",
    ]);
    proc.stdout.on("data", (d: Buffer) => chunks.push(d));
    proc.on("close", () => resolve(Buffer.concat(chunks)));
    proc.on("error", () => resolve(Buffer.alloc(0)));
  });

  if (pcm.length < 4) return [];

  const totalSamples = Math.floor(pcm.length / 2);
  const env: number[] = [];
  for (let i = 0; i + windowSamples <= totalSamples; i += windowSamples) {
    let sumSq = 0;
    for (let j = 0; j < windowSamples; j++) {
      const s = pcm.readInt16LE((i + j) * 2) / 32768;
      sumSq += s * s;
    }
    env.push(Math.sqrt(sumSq / windowSamples));
  }

  const maxVal = Math.max(0.0001, ...env);
  return env.map((v) => Number((v / maxVal).toFixed(4)));
}

/**
 * Analyzes 3 frequency bands (Sub-Bass 20-150Hz, Vocals 300-3kHz, Highs 4kHz+)
 * in 100ms windows so cuts can be correlated with exact frequency triggers.
 */
export async function analyzeAudioFrequencyBands(
  mediaPath: string,
  durationSec: number
): Promise<BandEnvelope> {
  const maxSec = Math.min(45, Math.ceil(durationSec));
  const [bass, vocal, high] = await Promise.all([
    extractBandRms(mediaPath, "lowpass=f=150", maxSec),
    extractBandRms(mediaPath, "highpass=f=300,lowpass=f=3000", maxSec),
    extractBandRms(mediaPath, "highpass=f=4000", maxSec),
  ]);
  return { hz: 10, bass, vocal, high };
}

function windowAvg(arr: number[], startSec: number, endSec: number, hz: number): number {
  if (arr.length === 0) return 0;
  const i0 = Math.max(0, Math.min(arr.length - 1, Math.floor(startSec * hz)));
  const i1 = Math.max(i0 + 1, Math.min(arr.length, Math.ceil(endSec * hz)));
  let sum = 0;
  for (let i = i0; i < i1; i++) sum += arr[i];
  return sum / (i1 - i0);
}

/**
 * Correlates cut timestamps & segment durations with 3-band audio energy
 * to detect bass drops, vocal holds, high-frequency risers, and fast<->slow speed shifts.
 */
export function correlateAudioVisualChoreography(params: {
  starts: number[];
  totalDuration: number;
  envelope: BandEnvelope;
}): CutChoreography[] {
  const { starts, totalDuration, envelope } = params;
  const result: CutChoreography[] = [];

  for (let i = 0; i < starts.length; i++) {
    const t = starts[i];
    const nextT = starts[i + 1] ?? totalDuration;
    const dur = Math.max(0.25, nextT - t);
    const prevDur = i > 0 ? t - starts[i - 1] : dur;

    const bassLevel = windowAvg(envelope.bass, t, Math.min(nextT, t + 0.35), envelope.hz);
    const vocalLevel = windowAvg(envelope.vocal, t, nextT, envelope.hz);
    const highLevel = windowAvg(envelope.high, t, Math.min(nextT, t + 0.4), envelope.hz);

    let paceShift: PaceShift = "steady";
    if (prevDur < 0.75 && dur > 1.25) paceShift = "fast_to_slow";
    else if (prevDur > 1.15 && dur < 0.7) paceShift = "slow_to_fast";

    let trigger: AudioTrigger = "vocal_hold";
    if (bassLevel < 0.14 && vocalLevel < 0.14 && highLevel < 0.14) {
      trigger = "silence_dip";
    } else if (bassLevel > 0.58 && bassLevel > vocalLevel * 1.18 && bassLevel >= highLevel) {
      trigger = "bass_drop";
    } else if (highLevel > 0.55 && highLevel > vocalLevel * 1.15 && dur < 0.9) {
      trigger = "high_riser";
    }

    let suggestedFx: CutChoreography["suggestedFx"] = "none";
    let suggestedTransition: CutChoreography["suggestedTransition"] = "fade";
    let suggestedEffect: CutChoreography["suggestedEffect"] = "punch_zoom";

    if (trigger === "bass_drop") {
      suggestedFx = dur < 0.75 ? "flash" : "whip";
      suggestedTransition = paceShift === "slow_to_fast" ? "zoomin" : "fadefast";
      suggestedEffect = dur < 0.7 ? "flash_cut" : "whip_shake";
    } else if (trigger === "high_riser") {
      suggestedFx = dur < 0.65 ? "whip" : "zoom";
      suggestedTransition = "smoothleft";
      suggestedEffect = dur < 0.55 ? "glitch_rgb" : "beat_pump";
    } else if (trigger === "vocal_hold") {
      suggestedFx = paceShift === "fast_to_slow" || i === 0 ? "zoom" : "none";
      suggestedTransition = "dissolve";
      suggestedEffect = dur > 1.4 ? "drift_pan" : "punch_zoom";
    } else {
      suggestedFx = "none";
      suggestedTransition = "fade";
      suggestedEffect = "soft_fade";
    }

    result.push({
      t,
      durationSec: Number(dur.toFixed(3)),
      trigger,
      paceShift,
      bassLevel: Number(bassLevel.toFixed(3)),
      vocalLevel: Number(vocalLevel.toFixed(3)),
      highLevel: Number(highLevel.toFixed(3)),
      suggestedFx,
      suggestedTransition,
      suggestedEffect,
    });
  }

  return result;
}
