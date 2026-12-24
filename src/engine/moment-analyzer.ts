import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

/**
 * Finds the usable moments inside a clip without any AI: how steady the camera is, whether the
 * frame is motion-blurred, how it is exposed, and whether something is happening in it.
 */
export interface Moment {
  t: number;
  /** 0..1 how good this instant looks as B-roll */
  q: number;
  /** 0..1 subject movement left over after camera movement is removed */
  activity: number;
  /** Camera jitter: how abruptly the framing changes speed, in frame-widths per second. A smooth pan is 0. */
  shake: number;
  /** 0..1 mean luma, and mean chroma in 8-bit units (128 = neutral) */
  luma: number;
  u: number;
  v: number;
}

export interface ClipMoments {
  moments: Moment[];
  /** Coarse zero-mean, unit-norm luma picture of the best moment, for "do these two shots look alike" */
  signature: number[];
  /** The same kind of picture for each stretch of the clip: a long take can hold several framings */
  looks?: Array<{ t: number; signature: number[] }>;
}

const W = 180;
const H = 320;
const FRAME_BYTES = (W * H * 3) / 2;
const SAMPLE_FPS = 8;
const STEP = 1 / SAMPLE_FPS;
/** Widest gap between two samples that still counts as continuous footage */
export const MAX_SAMPLE_GAP = STEP * 1.6;
/** Clips up to this long are read in full; longer ones are skimmed first, then probed where they look best. */
const FULL_READ_SEC = 30;
const PROBE_SEC = 3.6;
/** One probe per this many seconds of clip, within MIN_PROBES..MAX_PROBES */
const SEC_PER_PROBE = 12;
const MIN_PROBES = 4;
// ponytail: 10 probes bounds analysis time and the metadata the desktop app uploads; raise it for hour-long takes
const MAX_PROBES = 10;
/** Skimming reads keyframes only, at about 30x real time. Longer recordings are skimmed in parts. */
const SKIM_MAX_SEC = 900;
// Temp folder, not the working directory: the installed desktop app may not write to the latter
const CACHE_DIR = path.join(os.tmpdir(), "reel-moments");
const CACHE_VERSION = 3;

interface FrameStats {
  t: number;
  blur: number;
  luma: number;
  u: number;
  v: number;
  cols: Float64Array;
  rows: Float64Array;
  y: Uint8Array;
}

function readFrames(filePath: string, startSec: number, lenSec: number, skim = false): Promise<Buffer> {
  return new Promise((resolve) => {
    const child = spawn(process.env.FFMPEG_PATH || "ffmpeg", [
      "-v", "error", "-threads", "3", "-skip_loop_filter", "all", ...(skim ? ["-skip_frame", "nokey", "-discard:v", "nokey"] : []),
      "-ss", startSec.toFixed(3), "-t", lenSec.toFixed(3), "-i", filePath,
      "-an",
      "-vf", `fps=${skim ? 1 : SAMPLE_FPS},scale=${W}:${H}:force_original_aspect_ratio=increase:flags=area,crop=${W}:${H},format=yuv420p`,
      "-f", "rawvideo", "-",
    ]);
    const chunks: Buffer[] = [];
    child.stdout.on("data", (c: Buffer) => chunks.push(c));
    child.stderr.resume();
    child.on("error", () => resolve(Buffer.alloc(0)));
    child.on("close", () => resolve(Buffer.concat(chunks)));
  });
}

function mean(buf: Uint8Array): number {
  let s = 0;
  for (let i = 0; i < buf.length; i++) s += buf[i];
  return s / buf.length;
}

function frameStats(frame: Uint8Array, t: number): FrameStats {
  const y = frame.subarray(0, W * H);
  const cols = new Float64Array(W);
  const rows = new Float64Array(H);
  let lap = 0;
  let sq = 0;
  for (let r = 0; r < H; r++) {
    for (let c = 0; c < W; c++) {
      const i = r * W + c;
      const p = y[i];
      cols[c] += p / H;
      rows[r] += p / W;
      sq += p * p;
      if (r > 0 && c > 0 && r < H - 1 && c < W - 1) {
        lap += Math.abs(4 * p - y[i - 1] - y[i + 1] - y[i - W] - y[i + W]);
      }
    }
  }
  const m = mean(y);
  const std = Math.sqrt(Math.max(0, sq / (W * H) - m * m));
  const quarter = (W * H) / 4;
  return {
    t,
    blur: lap / (W * H) / (std + 8),
    luma: m / 255,
    u: mean(frame.subarray(W * H, W * H + quarter)),
    v: mean(frame.subarray(W * H + quarter, W * H + 2 * quarter)),
    cols,
    rows,
    y,
  };
}

/** Camera shift between two frames along one axis, from brightness profiles, with sub-pixel precision. */
function profileShift(a: Float64Array, b: Float64Array, maxShift: number): number {
  const cost: number[] = [];
  for (let s = -maxShift; s <= maxShift; s++) {
    let sum = 0;
    let n = 0;
    for (let i = Math.max(0, -s); i < Math.min(a.length, a.length - s); i++) {
      sum += Math.abs(a[i] - b[i + s]);
      n++;
    }
    cost.push(sum / n);
  }
  let k = 0;
  for (let i = 1; i < cost.length; i++) if (cost[i] < cost[k]) k = i;
  let sub = 0;
  if (k > 0 && k < cost.length - 1) {
    const den = cost[k - 1] - 2 * cost[k] + cost[k + 1];
    if (den > 1e-6) sub = (0.5 * (cost[k - 1] - cost[k + 1])) / den;
  }
  return k - maxShift + sub;
}

/** Mean brightness change left after undoing the camera shift: people and hands moving, not the camera. */
function residualMotion(a: Uint8Array, b: Uint8Array, dx: number, dy: number): number {
  const sx = Math.round(dx);
  const sy = Math.round(dy);
  let sum = 0;
  let n = 0;
  for (let r = Math.max(0, -sy); r < Math.min(H, H - sy); r += 2) {
    for (let c = Math.max(0, -sx); c < Math.min(W, W - sx); c += 2) {
      sum += Math.abs(a[r * W + c] - b[(r + sy) * W + c + sx]);
      n++;
    }
  }
  return n > 0 ? sum / n : 0;
}

function signatureOf(y: Uint8Array): number[] {
  const gw = 9;
  const gh = 16;
  const cell = W / gw;
  const out = new Array<number>(gw * gh).fill(0);
  for (let r = 0; r < H; r++) {
    for (let c = 0; c < W; c++) out[Math.floor(r / cell) * gw + Math.floor(c / cell)] += y[r * W + c];
  }
  const m = out.reduce((s, x) => s + x, 0) / out.length;
  const norm = Math.sqrt(out.reduce((s, x) => s + (x - m) ** 2, 0)) || 1;
  return out.map((x) => Number(((x - m) / norm).toFixed(3)));
}

/** -1..1: 1 means two shots are framed and lit almost identically. */
export function signatureSimilarity(a?: number[], b?: number[]): number {
  if (!a || !b || a.length !== b.length) return 0;
  return a.reduce((s, x, i) => s + x * b[i], 0);
}

/** Analysis cached per file (path, size, mtime), so re-rendering the same folder is instant. */
export async function analyzeMoments(filePath: string, durationSec: number): Promise<ClipMoments> {
  const st = await fs.stat(filePath);
  const key = crypto
    .createHash("sha1")
    .update(`moments${CACHE_VERSION}|${filePath}|${st.size}|${st.mtimeMs}`)
    .digest("hex");
  const cachePath = path.join(CACHE_DIR, `m-${key}.json`);
  try {
    return JSON.parse(await fs.readFile(cachePath, "utf8")) as ClipMoments;
  } catch {
    // not analyzed yet
  }
  const result = await measureMoments(filePath, durationSec);
  if (result.moments.length > 0) {
    await fs.mkdir(CACHE_DIR, { recursive: true });
    await fs.writeFile(cachePath, JSON.stringify(result), "utf8");
  }
  return result;
}

export interface SkimFrame {
  t: number;
  /** 0..1 how promising this second looks: framing held, sharp, well exposed */
  promise: number;
}

/** One look per second across a long clip. Empty when the file has too few keyframes to tell. */
async function skimClip(filePath: string, durationSec: number): Promise<SkimFrame[]> {
  const parts: Array<[number, number]> =
    durationSec <= SKIM_MAX_SEC
      ? [[0, durationSec]]
      : Array.from({ length: MAX_PROBES }, (_, k): [number, number] => {
          const len = SKIM_MAX_SEC / MAX_PROBES;
          return [((durationSec - len) * k) / (MAX_PROBES - 1), len];
        });
  const seen: Array<{ t: number; blur: number; luma: number; held: number }> = [];
  let repeats = 0;
  for (const [start, len] of parts) {
    const raw = await readFrames(filePath, start, len, true);
    let prev: { y: Uint8Array; sig: number[] } | null = null;
    for (let i = 0; (i + 1) * FRAME_BYTES <= raw.length; i++) {
      const f = frameStats(new Uint8Array(raw.subarray(i * FRAME_BYTES, (i + 1) * FRAME_BYTES)), start + i);
      const sig = signatureOf(f.y);
      if (prev && Buffer.compare(prev.y, f.y) === 0) repeats++;
      seen.push({ t: f.t, blur: f.blur, luma: f.luma, held: prev ? Math.max(0, signatureSimilarity(prev.sig, sig)) : 0.5 });
      prev = { y: f.y, sig };
    }
  }
  if (seen.length < 8 || repeats > seen.length / 2) return [];
  const sharpRef = seen.map((f) => f.blur).sort((a, b) => a - b)[Math.floor(seen.length * 0.8)] || 1;
  return seen.map((f) => ({
    t: f.t,
    promise: f.held * 0.45 + sharpness(f.blur, sharpRef) * 0.3 + exposureOk(f.luma) * 0.25,
  }));
}

/** Split the clip into equal sections and probe the most promising stretch of each, so no part goes unseen. */
export function probeStarts(durationSec: number, skim: SkimFrame[]): number[] {
  const count = Math.min(MAX_PROBES, Math.max(MIN_PROBES, Math.round(durationSec / SEC_PER_PROBE)));
  const lo = 1;
  const lastStart = durationSec - 1 - PROBE_SEC;
  const span = (durationSec - 1 - lo) / count;
  const starts: number[] = [];
  for (let k = 0; k < count; k++) {
    // A stretch may run on into the next section, which then starts looking after it
    const from = Math.max(lo + span * k, k > 0 ? starts[k - 1] + PROBE_SEC : 0);
    const to = Math.max(from, Math.min(lo + span * (k + 1), lastStart));
    let start = (from + to) / 2;
    let best = -Infinity;
    for (const f of skim) {
      if (f.t < from || f.t > to) continue;
      const inside = skim.filter((g) => g.t >= f.t && g.t <= f.t + PROBE_SEC);
      const score = inside.reduce((s, g) => s + g.promise, 0) / inside.length;
      if (score > best) {
        best = score;
        start = f.t;
      }
    }
    starts.push(Number(start.toFixed(3)));
  }
  return starts;
}

const sharpness = (blur: number, ref: number) => Math.min(1, Math.max(0, (blur / ref - 0.45) / 0.5));
const exposureOk = (luma: number) => Math.min(1, Math.max(0, (luma - 0.06) / 0.2), Math.max(0, (0.95 - luma) / 0.2));

async function measureMoments(filePath: string, durationSec: number): Promise<ClipMoments> {
  const windows: Array<[number, number]> =
    durationSec <= FULL_READ_SEC
      ? [[0, durationSec]]
      : probeStarts(durationSec, await skimClip(filePath, durationSec)).map((t): [number, number] => [t, PROBE_SEC]);

  const runs: FrameStats[][] = [];
  for (const [start, len] of windows) {
    const raw = await readFrames(filePath, start, len);
    const run: FrameStats[] = [];
    for (let i = 0; (i + 1) * FRAME_BYTES <= raw.length; i++) {
      run.push(frameStats(new Uint8Array(raw.subarray(i * FRAME_BYTES, (i + 1) * FRAME_BYTES)), start + i * STEP));
    }
    if (run.length >= 2) runs.push(run);
  }
  if (runs.length === 0) return { moments: [], signature: [] };

  const blurs = runs.flat().map((f) => f.blur).sort((a, b) => a - b);
  const sharpRef = blurs[Math.floor(blurs.length * 0.8)] || 1;

  let best: { q: number; frame: FrameStats } | null = null;
  const moments: Moment[] = [];
  const looks: NonNullable<ClipMoments["looks"]> = [];
  const lookEvery = Math.round(PROBE_SEC * SAMPLE_FPS);
  for (const run of runs) {
    for (let i = 0; i < run.length; i += lookEvery) {
      const mid = run[Math.min(run.length - 1, i + Math.floor(Math.min(lookEvery, run.length - i) / 2))];
      looks.push({ t: Number(mid.t.toFixed(3)), signature: signatureOf(mid.y) });
    }
    // Camera velocity between consecutive samples, in frame-widths per second
    const vel = run.map((f, i) =>
      i === 0
        ? null
        : {
            x: profileShift(run[i - 1].cols, f.cols, 30),
            y: profileShift(run[i - 1].rows, f.rows, 30),
          }
    );
    vel[0] = vel[1];
    run.forEach((f, i) => {
      const v = vel[i]!;
      const next = vel[Math.min(run.length - 1, i + 1)]!;
      const speed = (Math.hypot(v.x, v.y) / W) * SAMPLE_FPS;
      const jerk = (Math.hypot(next.x - v.x, next.y - v.y) / W) * SAMPLE_FPS;
      // A slow deliberate pan is fine; whips and jitter are not
      const steady = 1 / (1 + (speed / 0.45) ** 2 + (jerk / 0.22) ** 2);
      const sharp = sharpness(f.blur, sharpRef);
      const exposed = exposureOk(f.luma);
      const activity =
        i === 0 ? 0 : Math.min(1, residualMotion(run[i - 1].y, f.y, v.x, v.y) / 12);
      const q = steady * 0.45 + sharp * 0.25 + exposed * 0.2 + activity * 0.1;
      if (!best || q > best.q) best = { q, frame: f };
      moments.push({
        t: Number(f.t.toFixed(3)),
        q: Number(q.toFixed(3)),
        activity: Number(activity.toFixed(3)),
        shake: Number(jerk.toFixed(3)),
        luma: Number(f.luma.toFixed(3)),
        u: Number(f.u.toFixed(1)),
        v: Number(f.v.toFixed(1)),
      });
    });
  }
  return { moments, signature: signatureOf(best!.frame.y), looks };
}

export interface MomentWindow {
  startSec: number;
  /** 0..1 average quality, pulled down by the worst instant inside the window */
  score: number;
  activity: number;
  shake: number;
  luma: number;
  u: number;
  v: number;
}

/** Best stretch of `needSec` continuous footage, skipping ranges already on screen. */
export function bestWindow(
  moments: Moment[] | undefined,
  needSec: number,
  clipDurationSec: number,
  used: Array<[number, number]> = [],
  nearSec?: number
): MomentWindow | null {
  if (!moments || moments.length === 0) return null;
  // Phone clips start and end with a hand reaching for the button
  const edge = clipDurationSec > needSec + 1.2 ? 0.5 : 0;
  let best: MomentWindow | null = null;
  let bestRank = -Infinity;
  for (let i = 0; i < moments.length; i++) {
    const start = moments[i].t;
    const end = start + needSec;
    if (start < edge || end > clipDurationSec - edge + 0.02) continue;
    if (used.some(([a, b]) => start < b && end > a)) continue;
    let sum = 0;
    let worst = 1;
    let act = 0;
    let shake = 0;
    let luma = 0;
    let u = 0;
    let v = 0;
    let n = 0;
    let k = i;
    for (; k < moments.length && moments[k].t < end; k++) {
      if (k > i && moments[k].t - moments[k - 1].t > MAX_SAMPLE_GAP) break;
      const m = moments[k];
      sum += m.q;
      worst = Math.min(worst, m.q);
      act += m.activity;
      shake += m.shake ?? 0;
      luma += m.luma;
      u += m.u;
      v += m.v;
      n++;
    }
    if (moments[k - 1].t < end - MAX_SAMPLE_GAP) continue;
    const score = (sum / n) * 0.65 + worst * 0.35;
    const rank = score - (nearSec === undefined ? 0 : Math.min(0.3, Math.abs(start + needSec / 2 - nearSec) * 0.06));
    if (rank > bestRank) {
      bestRank = rank;
      best = { startSec: start, score, activity: act / n, shake: shake / n, luma: luma / n, u: u / n, v: v / n };
    }
  }
  return best;
}
