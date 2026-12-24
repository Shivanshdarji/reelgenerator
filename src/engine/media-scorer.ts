import { spawn } from "node:child_process";
import { statSync } from "node:fs";
import path from "node:path";
import { analyzeMoments, bestWindow, type ClipMoments, type Moment } from "./moment-analyzer";

export type MediaOrientation = "vertical" | "horizontal" | "square";

export interface ScoredMediaAsset {
  index: number;
  filePath: string;
  filename: string;
  isImage: boolean;
  durationSec: number;
  width: number;
  height: number;
  fps: number;
  isHdr: boolean;
  hasAudio: boolean;
  orientation: MediaOrientation;
  /** 0..1 normalized Laplacian sharpness score */
  sharpness: number;
  /** 0..1 normalized temporal motion energy (0.35 baseline for stills) */
  motion: number;
  /** 0..1 average luma (penalizes underexposed <0.12 or blown >0.92) */
  exposure: number;
  /** 0..100 composite quality score */
  qualityScore: number;
  /** Best start timestamp (seconds) for hook/action */
  bestStartSec: number;
  /** Subject-aware crop center (0..1 normalized) */
  cropFocusX: number;
  cropFocusY: number;
  /** 64-bit difference hash (16-char hex) for near-duplicate detection */
  dhash64: string;
  /** Recording start (ms since epoch) from a phone-style filename, else file mtime */
  capturedAtMs?: number;
  /** Quality of each sampled instant, used to start cuts on steady, sharp footage (video only) */
  moments?: Moment[];
  /** Coarse picture of the best moment, to avoid putting look-alike shots next to each other */
  signature?: number[];
  /** Per-stretch pictures, for comparing the footage a cut really shows */
  looks?: ClipMoments["looks"];
}

function captureTimeMs(filePath: string): number | undefined {
  const m = path.basename(filePath).match(/(20\d{2})(\d{2})(\d{2})[_-]?(\d{2})(\d{2})(\d{2})/);
  if (m) return new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]).getTime();
  try {
    return statSync(filePath).mtimeMs;
  } catch {
    return undefined;
  }
}

interface RawProbeResult {
  durationSec: number | null;
  width: number;
  height: number;
  fps: number;
  isHdr: boolean;
  hasAudio: boolean;
}

async function ffprobeMedia(filePath: string): Promise<RawProbeResult> {
  const ffprobeBin = process.env.FFPROBE_PATH || "ffprobe";
  return new Promise((resolve) => {
    const child = spawn(ffprobeBin, [
      "-v",
      "error",
      "-print_format",
      "json",
      "-show_format",
      "-show_streams",
      filePath,
    ]);
    let stdout = "";
    child.stdout.on("data", (d: Buffer) => {
      stdout += d.toString();
    });
    child.on("error", () =>
      resolve({
        durationSec: null,
        width: 1080,
        height: 1920,
        fps: 30,
        isHdr: false,
        hasAudio: false,
      })
    );
    child.on("close", () => {
      try {
        const parsed = JSON.parse(stdout) as {
          format?: { duration?: string };
          streams?: Array<{
            codec_type?: string;
            width?: number;
            height?: number;
            avg_frame_rate?: string;
            r_frame_rate?: string;
            color_transfer?: string;
          }>;
        };
        const v = parsed.streams?.find((s) => s.codec_type === "video");
        const hasAudio = Boolean(
          parsed.streams?.some((s) => s.codec_type === "audio")
        );
        const dur = parsed.format?.duration ? Number(parsed.format.duration) : null;
        const rate = v?.avg_frame_rate || v?.r_frame_rate || "30/1";
        let fps = 30;
        if (rate.includes("/")) {
          const [n, d] = rate.split("/").map(Number);
          if (n > 0 && d > 0) fps = n / d;
        } else if (Number(rate) > 0) {
          fps = Number(rate);
        }
        const isHdr =
          v?.color_transfer === "smpte2084" ||
          v?.color_transfer === "arib-std-b67";

        resolve({
          durationSec: dur && Number.isFinite(dur) ? dur : null,
          width: v?.width ?? 1080,
          height: v?.height ?? 1920,
          fps: Number.isFinite(fps) ? fps : 30,
          isHdr,
          hasAudio,
        });
      } catch {
        resolve({
          durationSec: null,
          width: 1080,
          height: 1920,
          fps: 30,
          isHdr: false,
          hasAudio: false,
        });
      }
    });
  });
}

/**
 * Samples up to 4 small 64x64 grayscale frames via ffmpeg to compute:
 * - Laplacian sharpness
 * - Frame-to-frame motion energy
 * - Edge-weighted subject crop center (cropFocusX, cropFocusY)
 * - 64-bit perceptual dHash for duplicate detection
 */
async function sampleGrayFrames(
  filePath: string,
  isImage: boolean
): Promise<Uint8Array[]> {
  const ffmpegBin = process.env.FFMPEG_PATH || "ffmpeg";
  const w = 64;
  const h = 64;
  const frameBytes = w * h;

  const args = isImage
    ? [
        "-v",
        "error",
        "-i",
        filePath,
        "-vf",
        `scale=${w}:${h}:flags=bilinear,format=gray`,
        "-frames:v",
        "1",
        "-f",
        "rawvideo",
        "-",
      ]
    : [
        "-v",
        "error",
        "-t",
        "8",
        "-i",
        filePath,
        "-vf",
        `fps=1,scale=${w}:${h}:flags=bilinear,format=gray`,
        "-frames:v",
        "4",
        "-f",
        "rawvideo",
        "-",
      ];

  const raw = await new Promise<Buffer>((resolve) => {
    const child = spawn(ffmpegBin, args);
    const chunks: Buffer[] = [];
    child.stdout.on("data", (c: Buffer) => chunks.push(c));
    child.on("error", () => resolve(Buffer.alloc(0)));
    child.on("close", () => resolve(Buffer.concat(chunks)));
  });

  const frames: Uint8Array[] = [];
  const count = Math.floor(raw.length / frameBytes);
  for (let i = 0; i < count; i++) {
    frames.push(new Uint8Array(raw.subarray(i * frameBytes, (i + 1) * frameBytes)));
  }
  return frames;
}

function analyzeFrame64(frame: Uint8Array): {
  sharpness: number;
  exposure: number;
  focusX: number;
  focusY: number;
  dhash64: string;
} {
  const size = 64;
  let lapSum = 0;
  let lumaSum = 0;
  let edgeWeightSum = 0;
  let weightedX = 0;
  let weightedY = 0;

  for (let y = 1; y < size - 1; y++) {
    for (let x = 1; x < size - 1; x++) {
      const idx = y * size + x;
      const center = frame[idx];
      lumaSum += center;

      const lap = Math.abs(
        4 * center -
          frame[idx - 1] -
          frame[idx + 1] -
          frame[idx - size] -
          frame[idx + size]
      );
      lapSum += lap;

      if (lap > 18) {
        edgeWeightSum += lap;
        weightedX += (x / size) * lap;
        weightedY += (y / size) * lap;
      }
    }
  }

  const innerCount = (size - 2) * (size - 2);
  const avgLap = lapSum / innerCount;
  const exposure = Math.min(1, lumaSum / innerCount / 255);
  const sharpness = Math.min(1, avgLap / 36);

  const focusX =
    edgeWeightSum > 0
      ? Math.min(0.85, Math.max(0.15, weightedX / edgeWeightSum))
      : 0.5;
  const focusY =
    edgeWeightSum > 0
      ? Math.min(0.85, Math.max(0.15, weightedY / edgeWeightSum))
      : 0.5;

  // 9x8 downsample for 64-bit dHash
  let hashBits = BigInt(0);
  let bitIdx = BigInt(0);
  for (let row = 0; row < 8; row++) {
    const sy = Math.floor((row / 8) * size);
    for (let col = 0; col < 8; col++) {
      const sx1 = Math.floor((col / 9) * size);
      const sx2 = Math.floor(((col + 1) / 9) * size);
      const p1 = frame[sy * size + sx1];
      const p2 = frame[sy * size + sx2];
      if (p1 > p2) {
        hashBits |= BigInt(1) << bitIdx;
      }
      bitIdx += BigInt(1);
    }
  }
  const dhash64 = hashBits.toString(16).padStart(16, "0");

  return { sharpness, exposure, focusX, focusY, dhash64 };
}

export function hammingDistanceHex64(a: string, b: string): number {
  if (!a || !b || a.length !== 16 || b.length !== 16) return 64;
  let xor = BigInt(`0x${a}`) ^ BigInt(`0x${b}`);
  let dist = 0;
  const zero = BigInt(0);
  const one = BigInt(1);
  while (xor > zero) {
    dist += Number(xor & one);
    xor >>= one;
  }
  return dist;
}

export async function scoreMediaAssets(
  filePaths: string[]
): Promise<ScoredMediaAsset[]> {
  const results = new Array<ScoredMediaAsset>(filePaths.length);

  const scoreOne = async (i: number) => {
    const filePath = filePaths[i];
    const probe = await ffprobeMedia(filePath);
    const isImage =
      /\.(jpe?g|png|webp|avif|bmp)$/i.test(filePath) ||
      (!probe.durationSec && probe.width > 0);
    const durationSec = isImage ? 4.5 : Math.max(0.6, probe.durationSec ?? 4.0);

    const orientation: MediaOrientation =
      probe.height > probe.width * 1.05
        ? "vertical"
        : probe.width > probe.height * 1.05
          ? "horizontal"
          : "square";

    const frames = await sampleGrayFrames(filePath, isImage);

    let sharpness = 0.55;
    let exposure = 0.5;
    let focusX = 0.5;
    let focusY = 0.5;
    let motion = isImage ? 0.32 : 0.5;
    let bestStartSec = 0;
    let dhash64 = i.toString(16).padStart(16, "0");

    if (frames.length > 0) {
      const stats = frames.map(analyzeFrame64);
      sharpness =
        stats.reduce((sum, s) => sum + s.sharpness, 0) / stats.length;
      exposure = stats.reduce((sum, s) => sum + s.exposure, 0) / stats.length;
      focusX = stats[0].focusX;
      focusY = stats[0].focusY;
      dhash64 = stats[0].dhash64;

      if (frames.length > 1) {
        let maxDiff = 0;
        let maxIdx = 0;
        let diffSum = 0;
        for (let f = 1; f < frames.length; f++) {
          let frameDiff = 0;
          for (let p = 0; p < frames[f].length; p++) {
            frameDiff += Math.abs(frames[f][p] - frames[f - 1][p]);
          }
          const avgDiff = frameDiff / frames[f].length / 40;
          diffSum += avgDiff;
          if (avgDiff > maxDiff) {
            maxDiff = avgDiff;
            maxIdx = f - 1;
          }
        }
        motion = Math.min(1, diffSum / (frames.length - 1));
        bestStartSec = Math.min(
          Math.max(0, durationSec - 1.6),
          maxIdx * 1.0
        );
      }
    }

    // Penalize very dark (<0.12) or blown-out (>0.92) exposure
    const exposureScore =
      exposure < 0.12
        ? exposure / 0.12
        : exposure > 0.92
          ? Math.max(0.2, (1 - exposure) / 0.08)
          : 1.0;

    // Slight orientation bonus for native vertical clips
    const orientationBonus = orientation === "vertical" ? 0.1 : 0.0;

    const qualityScore = Math.round(
      Math.min(
        100,
        (sharpness * 0.42 +
          motion * 0.33 +
          exposureScore * 0.15 +
          orientationBonus) *
          100
      )
    );

    const clip = isImage ? null : await analyzeMoments(filePath, durationSec);

    results[i] = {
      index: i,
      filePath,
      filename: path.basename(filePath),
      isImage,
      durationSec,
      width: probe.width,
      height: probe.height,
      fps: probe.fps,
      isHdr: probe.isHdr,
      hasAudio: probe.hasAudio,
      orientation,
      sharpness: Number(sharpness.toFixed(3)),
      motion: Number(motion.toFixed(3)),
      exposure: Number(exposure.toFixed(3)),
      qualityScore,
      bestStartSec: Number(bestStartSec.toFixed(2)),
      cropFocusX: Number(focusX.toFixed(3)),
      cropFocusY: Number(focusY.toFixed(3)),
      dhash64,
      capturedAtMs: captureTimeMs(filePath),
      ...(clip && clip.moments.length > 0 ? clip : {}),
    };
  };

  // ponytail: 3 clips at a time (each ffmpeg decodes on 3 threads); raise for bigger machines
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(3, filePaths.length) }, async () => {
      while (next < filePaths.length) await scoreOne(next++);
    })
  );

  return results;
}

const SAMPLE_RATIOS = [0.12, 0.37, 0.62, 0.87];

/** Times worth showing the tagger: the middle of each of the clip's best separate stretches, in time order. */
export function candidateTimes(a: ScoredMediaAsset, count = 4): number[] {
  if (a.isImage) return [0];
  const len = Math.min(1.5, a.durationSec * 0.6);
  // Keep the stretches apart, or a long take shows the tagger the same few seconds four times
  const gap = a.durationSec / (count * 3);
  const used: Array<[number, number]> = [];
  while (used.length < count) {
    const w = bestWindow(a.moments, len, a.durationSec, used);
    if (!w) break;
    used.push([w.startSec - gap, w.startSec + len + gap]);
  }
  const times = used.length > 0 ? used.map(([s, e]) => (s + e) / 2) : SAMPLE_RATIOS.slice(0, count).map((r) => r * a.durationSec);
  return times.sort((x, y) => x - y).map((t) => Number(t.toFixed(2)));
}
