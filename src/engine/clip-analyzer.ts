/**
 * Extended clip analysis: motion curves, candidate sub-clip windows,
 * color palette extraction, scene boundary detection, and motion archetype
 * classification.
 *
 * Layered on top of media-scorer. All analysis uses FFmpeg-extracted
 * thumbnails/frames — no ML models, no API keys.
 */

import { spawn } from "node:child_process";
import type { ScoredMediaAsset } from "./media-scorer";

// ---------------------------------------------------------------------------
// Motion curve: temporal motion energy at ~4fps
// ---------------------------------------------------------------------------

export type MotionArchetype =
  | "static"          // flat low energy (tripod wide, still life)
  | "steady_move"     // consistent medium energy (smooth pan/dolly)
  | "ramp_up"         // energy builds (action starting, pour beginning)
  | "ramp_down"       // energy settles (crowd calming, ending)
  | "spike"           // sudden burst (impact, reaction, pop)
  | "oscillating"     // rhythmic variation (dancing, barista workflow)
  | "chaotic";        // high variance, no pattern (shaky handheld)

export interface MotionCurvePoint {
  timeSec: number;
  energy: number; // 0..1
}

export interface CandidateWindow {
  startSec: number;
  endSec: number;
  score: number;
  peakEnergy: number;
  avgSharpness: number;
  hasSceneCut: boolean;
}

export interface ColorPalette {
  /** Dominant colors as [r, g, b] arrays, sorted by frequency */
  dominant: [number, number, number][];
  /** Average warmth: >0.5 = warm, <0.5 = cool */
  warmth: number;
  /** Average saturation 0..1 */
  avgSaturation: number;
  /** Average brightness 0..1 */
  avgBrightness: number;
}

export interface ClipCard extends ScoredMediaAsset {
  /** Temporal motion energy curve at ~4fps */
  motionCurve: MotionCurvePoint[];
  /** Classified motion pattern */
  archetype: MotionArchetype;
  /** Top candidate sub-clip windows ranked by quality */
  candidateWindows: CandidateWindow[];
  /** Extracted color palette */
  palette: ColorPalette;
  /** Scene boundary timestamps within this clip */
  sceneBoundaries: number[];
  /** Estimated shot scale: 0=wide, 0.5=medium, 1=closeup */
  shotScale: number;
  /** Rule-of-thirds compliance score 0..1 */
  compositionScore: number;
}

// ---------------------------------------------------------------------------
// Frame extraction at ~4fps for motion curve
// ---------------------------------------------------------------------------

async function extractGrayFrames4fps(
  filePath: string,
  maxSeconds: number
): Promise<{ frames: Uint8Array[]; width: number; height: number }> {
  const ffmpegBin = process.env.FFMPEG_PATH || "ffmpeg";
  const w = 80;
  const h = 80;
  const frameBytes = w * h;

  const raw = await new Promise<Buffer>((resolve) => {
    const child = spawn(ffmpegBin, [
      "-v", "error",
      "-t", String(Math.min(maxSeconds, 60)),
      "-i", filePath,
      "-vf", `fps=4,scale=${w}:${h}:flags=bilinear,format=gray`,
      "-f", "rawvideo",
      "-",
    ]);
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
  return { frames, width: w, height: h };
}

// ---------------------------------------------------------------------------
// Extract RGB thumbnails for color palette
// ---------------------------------------------------------------------------

async function extractRgbThumbnails(
  filePath: string,
  isImage: boolean,
  maxSeconds: number
): Promise<Uint8Array[]> {
  const ffmpegBin = process.env.FFMPEG_PATH || "ffmpeg";
  const w = 32;
  const h = 32;
  const frameBytes = w * h * 3;

  const args = isImage
    ? ["-v", "error", "-i", filePath, "-vf", `scale=${w}:${h}:flags=bilinear,format=rgb24`, "-frames:v", "1", "-f", "rawvideo", "-"]
    : ["-v", "error", "-t", String(Math.min(maxSeconds, 30)), "-i", filePath, "-vf", `fps=1,scale=${w}:${h}:flags=bilinear,format=rgb24`, "-frames:v", "6", "-f", "rawvideo", "-"];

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

// ---------------------------------------------------------------------------
// Motion curve computation
// ---------------------------------------------------------------------------

function computeMotionCurve(frames: Uint8Array[], pixelCount: number): MotionCurvePoint[] {
  if (frames.length < 2) return [];

  const curve: MotionCurvePoint[] = [];
  for (let i = 1; i < frames.length; i++) {
    let diff = 0;
    for (let p = 0; p < pixelCount; p++) {
      diff += Math.abs(frames[i][p] - frames[i - 1][p]);
    }
    const energy = Math.min(1, (diff / pixelCount) / 40);
    curve.push({ timeSec: i * 0.25, energy });
  }
  return curve;
}

// ---------------------------------------------------------------------------
// Motion archetype classification via curve shape
// ---------------------------------------------------------------------------

function classifyMotionArchetype(curve: MotionCurvePoint[]): MotionArchetype {
  if (curve.length < 3) return "static";

  const energies = curve.map(p => p.energy);
  const avg = energies.reduce((s, e) => s + e, 0) / energies.length;
  const max = Math.max(...energies);
  const min = Math.min(...energies);
  const range = max - min;

  // Variance
  const variance = energies.reduce((s, e) => s + (e - avg) ** 2, 0) / energies.length;
  const std = Math.sqrt(variance);

  // Trend: linear regression slope
  const n = energies.length;
  let sumXY = 0, sumX = 0, sumY = 0, sumX2 = 0;
  for (let i = 0; i < n; i++) {
    sumXY += i * energies[i];
    sumX += i;
    sumY += energies[i];
    sumX2 += i * i;
  }
  const slope = (n * sumXY - sumX * sumY) / (n * sumX2 - sumX * sumX);

  // Spike detection: any point > avg + 2*std
  const spikeCount = energies.filter(e => e > avg + 2 * std).length;

  // Zero-crossing rate of detrended signal (oscillation)
  let crossings = 0;
  for (let i = 1; i < n; i++) {
    if ((energies[i] - avg) * (energies[i - 1] - avg) < 0) crossings++;
  }
  const crossingRate = crossings / n;

  if (avg < 0.08 && range < 0.15) return "static";
  if (spikeCount >= 2 && spikeCount <= 4 && range > 0.3) return "spike";
  if (std > 0.18 && crossingRate > 0.35) return "oscillating";
  if (std > 0.2 && crossingRate < 0.2) return "chaotic";
  if (slope > 0.003) return "ramp_up";
  if (slope < -0.003) return "ramp_down";
  if (avg > 0.15 && std < 0.1) return "steady_move";
  return "static";
}

// ---------------------------------------------------------------------------
// Scene boundary detection via dHash hamming spikes
// ---------------------------------------------------------------------------

function computeFrameHash(frame: Uint8Array, w: number): bigint {
  let hash = BigInt(0);
  let bit = BigInt(0);
  for (let row = 0; row < 8; row++) {
    const sy = Math.floor((row / 8) * w);
    for (let col = 0; col < 8; col++) {
      const sx1 = Math.floor((col / 9) * w);
      const sx2 = Math.floor(((col + 1) / 9) * w);
      if (frame[sy * w + sx1] > frame[sy * w + sx2]) {
        hash |= BigInt(1) << bit;
      }
      bit += BigInt(1);
    }
  }
  return hash;
}

function hammingBigInt(a: bigint, b: bigint): number {
  let xor = a ^ b;
  let dist = 0;
  while (xor > BigInt(0)) {
    dist += Number(xor & BigInt(1));
    xor >>= BigInt(1);
  }
  return dist;
}

function detectSceneBoundaries(
  frames: Uint8Array[],
  w: number,
  threshold = 22
): number[] {
  if (frames.length < 3) return [];

  const hashes = frames.map(f => computeFrameHash(f, w));
  const boundaries: number[] = [];

  for (let i = 1; i < hashes.length; i++) {
    const dist = hammingBigInt(hashes[i], hashes[i - 1]);
    if (dist >= threshold) {
      const timeSec = i * 0.25; // 4fps
      // Min 1s gap between detected boundaries
      if (boundaries.length === 0 || timeSec - boundaries[boundaries.length - 1] >= 1.0) {
        boundaries.push(timeSec);
      }
    }
  }
  return boundaries;
}

// ---------------------------------------------------------------------------
// Candidate window extraction
// ---------------------------------------------------------------------------

function extractCandidateWindows(
  motionCurve: MotionCurvePoint[],
  sceneBoundaries: number[],
  totalDuration: number,
  maxWindows = 5
): CandidateWindow[] {
  if (motionCurve.length < 2) {
    return [{
      startSec: 0,
      endSec: Math.min(3, totalDuration),
      score: 0.5,
      peakEnergy: 0.5,
      avgSharpness: 0.5,
      hasSceneCut: false,
    }];
  }

  const boundarySet = new Set(sceneBoundaries.map(b => Math.round(b * 4)));

  // Find local energy peaks with >= 1s separation
  const peaks: { time: number; energy: number }[] = [];
  for (let i = 1; i < motionCurve.length - 1; i++) {
    const e = motionCurve[i].energy;
    if (e >= motionCurve[i - 1].energy && e >= motionCurve[i + 1].energy && e > 0.1) {
      const timeSec = motionCurve[i].timeSec;
      if (peaks.length === 0 || timeSec - peaks[peaks.length - 1].time >= 1.0) {
        peaks.push({ time: timeSec, energy: e });
      }
    }
  }

  // If no peaks found, use evenly spaced windows
  if (peaks.length === 0) {
    const step = totalDuration / Math.min(3, maxWindows);
    for (let t = 0; t < totalDuration - 0.5; t += step) {
      peaks.push({ time: t, energy: 0.3 });
    }
  }

  // Build windows around peaks
  const windows: CandidateWindow[] = [];
  for (const peak of peaks) {
    const startSec = Math.max(0, peak.time - 0.3);
    const endSec = Math.min(totalDuration, peak.time + 3.0);
    if (endSec - startSec < 0.5) continue;

    // Check for scene cuts within window
    const hasSceneCut = sceneBoundaries.some(b => b > startSec + 0.2 && b < endSec - 0.2);

    // Window score: peak energy, no scene cuts, good position
    const positionBonus = startSec > 0.5 && startSec < totalDuration * 0.7 ? 0.1 : 0;
    const scenePenalty = hasSceneCut ? -0.3 : 0;
    const score = Math.min(1, Math.max(0, peak.energy + positionBonus + scenePenalty));

    windows.push({
      startSec: Number(startSec.toFixed(2)),
      endSec: Number(endSec.toFixed(2)),
      score: Number(score.toFixed(3)),
      peakEnergy: peak.energy,
      avgSharpness: 0.5, // updated later if sharpness data available
      hasSceneCut,
    });
  }

  // Sort by score, return top N
  windows.sort((a, b) => b.score - a.score);
  return windows.slice(0, maxWindows);
}

// ---------------------------------------------------------------------------
// Color palette extraction via k-means on RGB thumbnails
// ---------------------------------------------------------------------------

function extractColorPalette(rgbFrames: Uint8Array[], k = 5): ColorPalette {
  if (rgbFrames.length === 0) {
    return {
      dominant: [[128, 128, 128]],
      warmth: 0.5,
      avgSaturation: 0.5,
      avgBrightness: 0.5,
    };
  }

  // Collect all pixels across frames (subsample for speed)
  const pixels: [number, number, number][] = [];
  for (const frame of rgbFrames) {
    const pixelCount = frame.length / 3;
    const step = Math.max(1, Math.floor(pixelCount / 200));
    for (let i = 0; i < pixelCount; i += step) {
      pixels.push([frame[i * 3], frame[i * 3 + 1], frame[i * 3 + 2]]);
    }
  }

  if (pixels.length === 0) {
    return { dominant: [[128, 128, 128]], warmth: 0.5, avgSaturation: 0.5, avgBrightness: 0.5 };
  }

  // Simple k-means (5 iterations, enough for palette extraction)
  let centroids: [number, number, number][] = [];
  const step = Math.max(1, Math.floor(pixels.length / k));
  for (let i = 0; i < k; i++) {
    centroids.push([...pixels[Math.min(i * step, pixels.length - 1)]]);
  }

  for (let iter = 0; iter < 5; iter++) {
    const clusters: [number, number, number][][] = Array.from({ length: k }, () => []);

    for (const px of pixels) {
      let bestDist = Infinity;
      let bestIdx = 0;
      for (let c = 0; c < centroids.length; c++) {
        const d = (px[0] - centroids[c][0]) ** 2 + (px[1] - centroids[c][1]) ** 2 + (px[2] - centroids[c][2]) ** 2;
        if (d < bestDist) { bestDist = d; bestIdx = c; }
      }
      clusters[bestIdx].push(px);
    }

    for (let c = 0; c < k; c++) {
      if (clusters[c].length === 0) continue;
      const sum = [0, 0, 0];
      for (const px of clusters[c]) {
        sum[0] += px[0]; sum[1] += px[1]; sum[2] += px[2];
      }
      const n = clusters[c].length;
      centroids[c] = [Math.round(sum[0] / n), Math.round(sum[1] / n), Math.round(sum[2] / n)];
    }
  }

  // Sort centroids by cluster size (frequency)
  const clusterSizes = centroids.map((_, i) => {
    let count = 0;
    for (const px of pixels) {
      let bestIdx = 0, bestDist = Infinity;
      for (let c = 0; c < centroids.length; c++) {
        const d = (px[0] - centroids[c][0]) ** 2 + (px[1] - centroids[c][1]) ** 2 + (px[2] - centroids[c][2]) ** 2;
        if (d < bestDist) { bestDist = d; bestIdx = c; }
      }
      if (bestIdx === i) count++;
    }
    return count;
  });

  const sorted = centroids
    .map((c, i) => ({ color: c, size: clusterSizes[i] }))
    .sort((a, b) => b.size - a.size);

  const dominant = sorted.map(s => s.color);

  // Compute warmth: ratio of red channel energy vs blue channel energy
  let totalR = 0, totalB = 0, totalBrightness = 0, totalSat = 0;
  for (const px of pixels) {
    totalR += px[0];
    totalB += px[2];
    const maxC = Math.max(px[0], px[1], px[2]);
    const minC = Math.min(px[0], px[1], px[2]);
    totalBrightness += maxC / 255;
    totalSat += maxC > 0 ? (maxC - minC) / maxC : 0;
  }

  const warmth = totalR + totalB > 0 ? totalR / (totalR + totalB) : 0.5;

  return {
    dominant,
    warmth: Number(warmth.toFixed(3)),
    avgSaturation: Number((totalSat / pixels.length).toFixed(3)),
    avgBrightness: Number((totalBrightness / pixels.length).toFixed(3)),
  };
}

// ---------------------------------------------------------------------------
// Shot scale estimation from edge density
// ---------------------------------------------------------------------------

function estimateShotScale(frame: Uint8Array, w: number, h: number): number {
  // Laplacian edge energy in center third vs full frame
  let centerEdge = 0, totalEdge = 0;
  const cx1 = Math.floor(w / 3), cx2 = Math.floor(2 * w / 3);
  const cy1 = Math.floor(h / 3), cy2 = Math.floor(2 * h / 3);

  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const idx = y * w + x;
      const lap = Math.abs(
        4 * frame[idx] - frame[idx - 1] - frame[idx + 1] - frame[idx - w] - frame[idx + w]
      );
      totalEdge += lap;
      if (x >= cx1 && x <= cx2 && y >= cy1 && y <= cy2) {
        centerEdge += lap;
      }
    }
  }

  if (totalEdge === 0) return 0.5;
  // High center concentration = closeup, dispersed = wide
  const centerRatio = centerEdge / totalEdge;
  // Map: 0.11 (uniform, 1/9 of area) → 0 (wide), 0.5+ → 1 (closeup)
  return Math.min(1, Math.max(0, (centerRatio - 0.11) / 0.39));
}

// ---------------------------------------------------------------------------
// Composition score (rule of thirds compliance)
// ---------------------------------------------------------------------------

function computeCompositionScore(focusX: number, focusY: number): number {
  // Distance from nearest rule-of-thirds intersection
  const thirds = [1 / 3, 2 / 3];
  let minDist = Infinity;
  for (const tx of thirds) {
    for (const ty of thirds) {
      const d = Math.sqrt((focusX - tx) ** 2 + (focusY - ty) ** 2);
      if (d < minDist) minDist = d;
    }
  }
  // Max possible distance from a thirds point is ~0.47
  // Score: 1 at intersection, 0 at max distance
  return Math.min(1, Math.max(0, 1 - minDist / 0.47));
}

// ---------------------------------------------------------------------------
// Main: analyze a scored asset into a full clip card
// ---------------------------------------------------------------------------

export async function analyzeClip(asset: ScoredMediaAsset): Promise<ClipCard> {
  const maxSec = Math.min(60, asset.durationSec);

  // Extract motion curve frames (video only)
  let motionCurve: MotionCurvePoint[] = [];
  let sceneBoundaries: number[] = [];
  let archetype: MotionArchetype = "static";
  let candidateWindows: CandidateWindow[] = [];
  let grayFrames: Uint8Array[] = [];
  let grayW = 80;

  if (!asset.isImage) {
    const result = await extractGrayFrames4fps(asset.filePath, maxSec);
    grayFrames = result.frames;
    grayW = result.width;

    motionCurve = computeMotionCurve(grayFrames, grayW * result.height);
    archetype = classifyMotionArchetype(motionCurve);
    sceneBoundaries = detectSceneBoundaries(grayFrames, grayW);
    candidateWindows = extractCandidateWindows(motionCurve, sceneBoundaries, asset.durationSec);
  } else {
    candidateWindows = [{
      startSec: 0,
      endSec: 5,
      score: asset.qualityScore / 100,
      peakEnergy: 0,
      avgSharpness: asset.sharpness,
      hasSceneCut: false,
    }];
  }

  // Extract color palette
  const rgbFrames = await extractRgbThumbnails(asset.filePath, asset.isImage, maxSec);
  const palette = extractColorPalette(rgbFrames);

  // Shot scale from first gray frame (or use sharpness as proxy)
  let shotScale = 0.5;
  if (grayFrames.length > 0) {
    shotScale = estimateShotScale(grayFrames[0], grayW, grayW);
  } else {
    shotScale = Math.min(1, asset.sharpness * 1.3);
  }

  const compositionScore = computeCompositionScore(asset.cropFocusX, asset.cropFocusY);

  return {
    ...asset,
    motionCurve,
    archetype,
    candidateWindows,
    palette,
    sceneBoundaries,
    shotScale,
    compositionScore,
  };
}

/** Batch analyze all scored assets into clip cards */
export async function analyzeAllClips(assets: ScoredMediaAsset[]): Promise<ClipCard[]> {
  const cards: ClipCard[] = [];
  for (const asset of assets) {
    cards.push(await analyzeClip(asset));
  }
  return cards;
}

/** Quick proxy-first scan: extract thumbnails at reduced resolution for fast scoring.
 *  Returns lightweight clip cards without full motion curves. */
export async function quickScanClips(assets: ScoredMediaAsset[]): Promise<ClipCard[]> {
  // For speed, skip motion curve extraction on clips where
  // the basic media-scorer signals are sufficient
  const cards: ClipCard[] = [];
  for (const asset of assets) {
    const rgbFrames = await extractRgbThumbnails(asset.filePath, asset.isImage, 10);
    const palette = extractColorPalette(rgbFrames);
    const compositionScore = computeCompositionScore(asset.cropFocusX, asset.cropFocusY);
    const shotScale = Math.min(1, asset.sharpness * 1.3);

    cards.push({
      ...asset,
      motionCurve: [],
      archetype: asset.motion > 0.6 ? "steady_move" : "static",
      candidateWindows: [{
        startSec: asset.bestStartSec,
        endSec: Math.min(asset.durationSec, asset.bestStartSec + 3),
        score: asset.qualityScore / 100,
        peakEnergy: asset.motion,
        avgSharpness: asset.sharpness,
        hasSceneCut: false,
      }],
      palette,
      sceneBoundaries: [],
      shotScale,
      compositionScore,
    });
  }
  return cards;
}
