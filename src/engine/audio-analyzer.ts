import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import OpenAI from "openai";

export interface AudioAnalysisResult {
  bpm: number;
  spikesSec: number[];
  beatGridSec: number[];
  durationSec: number;
}

export interface TimedWord {
  text: string;
  startSec: number;
  endSec: number;
}

const WHISPER_HALLUCINATION_PHRASES = [
  "thank you",
  "thanks for watching",
  "subscribe",
  "amara.org",
  "subtitles by",
  "you",
  "bye",
];

/**
 * Decodes mono PCM floats via ffmpeg, separates low-band kick/percussion energy
 * from broadband flux at 10ms resolution (100Hz), and computes:
 * - Accurate BPM (80..160)
 * - Phase-locked `beatGridSec` aligned to the real first kick/beat
 * - Real transient onset `spikesSec` (snare/kick/drop hits)
 */
export async function analyzeAudioSpikes(
  audioPath: string,
  maxSeconds = 35
): Promise<AudioAnalysisResult> {
  const ffmpegBin = process.env.FFMPEG_PATH || "ffmpeg";
  const sr = 22050;

  const pcmBuf = await new Promise<Buffer>((resolve, reject) => {
    const child = spawn(ffmpegBin, [
      "-v",
      "error",
      "-t",
      String(maxSeconds),
      "-i",
      audioPath,
      "-vn",
      "-ac",
      "1",
      "-ar",
      String(sr),
      "-f",
      "f32le",
      "-",
    ]);
    const chunks: Buffer[] = [];
    child.stdout.on("data", (c: Buffer) => chunks.push(c));
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve(Buffer.concat(chunks));
      else reject(new Error(`ffmpeg PCM decode failed with code ${code}`));
    });
  });

  const sampleCount = Math.floor(pcmBuf.length / 4);
  if (sampleCount < sr) {
    return {
      bpm: 116,
      spikesSec: [],
      beatGridSec: [],
      durationSec: sampleCount / sr,
    };
  }

  const samples = new Float32Array(
    pcmBuf.buffer,
    pcmBuf.byteOffset,
    sampleCount
  );

  // 10ms hop -> 100 frames/sec for tight beat-phase synchronization
  const hop = 220;
  const frameCount = Math.floor(sampleCount / hop);
  const fullRms = new Float32Array(frameCount);
  const kickRms = new Float32Array(frameCount);

  // Simple 1-pole low-pass (~220Hz) to isolate kick/bass transients through vocals
  let lp = 0;
  const alpha = 0.06;

  for (let i = 0; i < frameCount; i += 1) {
    let sumSq = 0;
    let kickSumSq = 0;
    const base = i * hop;
    for (let j = 0; j < hop; j += 1) {
      const v = samples[base + j];
      lp += alpha * (v - lp);
      sumSq += v * v;
      kickSumSq += lp * lp;
    }
    fullRms[i] = Math.sqrt(sumSq / hop);
    kickRms[i] = Math.sqrt(kickSumSq / hop);
  }

  // Combined positive spectral/energy flux (60% kick band + 40% broadband)
  const flux = new Float32Array(frameCount);
  for (let i = 1; i < frameCount; i += 1) {
    const df = Math.max(0, fullRms[i] - fullRms[i - 1]);
    const dk = Math.max(0, kickRms[i] - kickRms[i - 1]);
    flux[i] = dk * 0.6 + df * 0.4;
  }

  // Subtract moving ~280ms local baseline (29 frames)
  const onset = new Float32Array(frameCount);
  let sumOnset = 0;
  for (let i = 0; i < frameCount; i += 1) {
    let localSum = 0;
    let count = 0;
    for (
      let k = Math.max(0, i - 14);
      k <= Math.min(frameCount - 1, i + 14);
      k += 1
    ) {
      localSum += flux[k];
      count += 1;
    }
    const val = Math.max(0, flux[i] - localSum / count);
    onset[i] = val;
    sumOnset += val;
  }

  const mean = sumOnset / Math.max(1, frameCount);
  let varSum = 0;
  for (let i = 0; i < frameCount; i += 1) {
    const d = onset[i] - mean;
    varSum += d * d;
  }
  const std = Math.sqrt(varSum / Math.max(1, frameCount));
  const threshold = mean + 1.05 * std;

  // Peak pick with 0.28s (28 frames) minimum separation
  const minGapFrames = 28;
  const spikesSec: number[] = [];
  let lastPeakFrame = -minGapFrames;

  for (let i = 2; i < frameCount - 2; i += 1) {
    if (
      onset[i] > threshold &&
      onset[i] >= onset[i - 1] &&
      onset[i] >= onset[i + 1] &&
      i - lastPeakFrame >= minGapFrames
    ) {
      spikesSec.push(Number(((i * hop) / sr).toFixed(3)));
      lastPeakFrame = i;
    }
  }

  // Autocorrelation at 100 Hz (range 82..158 BPM)
  const rate = sr / hop;
  const minLag = Math.round((rate * 60) / 158);
  const maxLag = Math.round((rate * 60) / 82);
  let bestLag = Math.round((rate * 60) / 118);
  let bestCorr = -1;

  for (let lag = minLag; lag <= maxLag; lag += 1) {
    let corr = 0;
    for (let i = 0; i < frameCount - lag; i += 1) {
      corr += onset[i] * onset[i + lag];
    }
    if (corr > bestCorr) {
      bestCorr = corr;
      bestLag = lag;
    }
  }

  const bpm = Math.max(82, Math.min(158, Math.round((60 * rate) / Math.max(1, bestLag))));

  // Find phase-locked beat offset (which 10ms slot hits the strongest beats)
  let bestPhase = 0;
  let bestPhaseScore = -1;
  for (let phi = 0; phi < bestLag; phi += 1) {
    let score = 0;
    for (let f = phi; f < frameCount; f += bestLag) {
      const windowMax = Math.max(
        onset[Math.max(0, f - 1)],
        onset[f],
        onset[Math.min(frameCount - 1, f + 1)]
      );
      score += windowMax;
    }
    if (score > bestPhaseScore) {
      bestPhaseScore = score;
      bestPhase = phi;
    }
  }

  const durationSec = Number((sampleCount / sr).toFixed(2));
  const beatStepSec = (bestLag * hop) / sr;
  const firstBeatSec = (bestPhase * hop) / sr;
  const beatGridSec: number[] = [];

  for (let t = firstBeatSec; t < durationSec - 0.1; t += beatStepSec) {
    beatGridSec.push(Number(t.toFixed(3)));
  }

  return {
    bpm,
    spikesSec,
    beatGridSec,
    durationSec,
  };
}

/**
 * Extracts word-level timestamps from spoken video OR vocal lyrics in uploaded audio
 * using OpenAI Whisper API (zero local model RAM required for hosting!).
 * Filters out Whisper instrumental hallucinations automatically.
 */
export async function extractTimedWordsViaApi(params: {
  mediaPath: string;
  workDir: string;
  maxSeconds?: number;
}): Promise<TimedWord[]> {
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey || apiKey === "sk-proj-replace-me") {
    return [];
  }

  const ffmpegBin = process.env.FFMPEG_PATH || "ffmpeg";
  const snippetPath = path.join(params.workDir, "speech-snippet.mp3");

  try {
    await new Promise<void>((resolve, reject) => {
      const child = spawn(ffmpegBin, [
        "-y",
        "-v",
        "error",
        "-t",
        String(params.maxSeconds ?? 25),
        "-i",
        params.mediaPath,
        "-vn",
        "-ac",
        "1",
        "-ar",
        "16000",
        "-b:a",
        "48k",
        snippetPath,
      ]);
      child.on("error", reject);
      child.on("close", (code) => {
        if (code === 0) resolve();
        else reject(new Error("no audio track"));
      });
    });

    const stat = await fs.stat(snippetPath);
    if (stat.size < 1500) return [];

    const client = new OpenAI({ apiKey });
    const fileStream = (await import("node:fs")).createReadStream(snippetPath);
    const resp = await client.audio.transcriptions.create({
      file: fileStream,
      model: "whisper-1",
      response_format: "verbose_json",
      timestamp_granularities: ["word"],
    });

    const rawText = ((resp as unknown as { text?: string }).text || "")
      .trim()
      .toLowerCase()
      .replace(/[.!?,]/g, "");

    if (
      !rawText ||
      WHISPER_HALLUCINATION_PHRASES.some(
        (h) => rawText === h || rawText === `${h}.`
      )
    ) {
      return [];
    }

    const words = (resp as unknown as {
      words?: Array<{ word?: string; start?: number; end?: number }>;
    }).words;

    if (!Array.isArray(words)) return [];

    const cleanWords = words
      .filter((w) => w.word && w.word.trim() && typeof w.start === "number")
      .map((w) => ({
        text: String(w.word).trim(),
        startSec: Number(w.start ?? 0),
        endSec: Number(w.end ?? (w.start ?? 0) + 0.25),
      }))
      .filter((w) => w.text.length > 0 && w.endSec > w.startSec);

    // Require at least 3 valid words so single hallucinated filler isn't burned
    return cleanWords.length >= 3 ? cleanWords : [];
  } catch {
    return [];
  } finally {
    await fs.rm(snippetPath, { force: true }).catch(() => {});
  }
}
