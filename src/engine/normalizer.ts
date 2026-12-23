import { spawn } from "node:child_process";
import path from "node:path";
import { getEncodeSettings } from "./encode-config";

export interface NormalizeInputParams {
  inputPath: string;
  outputPath: string;
  isImage: boolean;
  isHdr: boolean;
  cropFocusX?: number;
  cropFocusY?: number;
  durationSec?: number;
  /** Optional demux pre-seek start time in seconds for large (20GB+) local video files */
  seekStartSec?: number;
  /** Render a smaller resolution for fast unit tests if overridden */
  targetWidth?: number;
  targetHeight?: number;
}

export async function probeNormalizedDuration(filePath: string): Promise<number | null> {
  const ffprobeBin = process.env.FFPROBE_PATH || "ffprobe";
  return new Promise<number | null>((resolve) => {
    const child = spawn(ffprobeBin, [
      "-v",
      "error",
      "-show_entries",
      "format=duration",
      "-of",
      "default=noprint_wrappers=1:nokey=1",
      filePath,
    ]);
    let out = "";
    child.stdout.on("data", (d: Buffer) => {
      out += d.toString();
    });
    child.on("error", () => resolve(null));
    child.on("close", (code) => {
      if (code !== 0) return resolve(null);
      const val = parseFloat(out.trim());
      resolve(Number.isFinite(val) && val > 0 ? val : null);
    });
  });
}

export async function runFfmpegCommand(
  args: string[],
  cwd: string
): Promise<void> {
  const ffmpegBin = process.env.FFMPEG_PATH || "ffmpeg";
  await new Promise<void>((resolve, reject) => {
    const child = spawn(ffmpegBin, args, { cwd });
    let stderr = "";
    child.stderr.on("data", (d: Buffer) => {
      stderr += d.toString();
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`ffmpeg failed (${code}): ${stderr.slice(-900)}`));
    });
  });
}

/**
 * Step 1: Input normalization pre-pass.
 * - Auto-applies rotation metadata
 * - Scales + subject-aware crops to 1080x1920, setsar=1
 * - Converts VFR to constant 30fps
 * - Tonemaps HDR/HLG iPhone footage to SDR bt709
 * - Outputs yuv420p (+ 48kHz stereo audio if input has audio)
 */
export async function normalizeMediaInput(
  params: NormalizeInputParams
): Promise<void> {
  const cfg = getEncodeSettings();
  const w = params.targetWidth ?? cfg.width;
  const h = params.targetHeight ?? cfg.height;
  const fx = Math.min(0.85, Math.max(0.15, params.cropFocusX ?? 0.5));
  const fy = Math.min(0.85, Math.max(0.15, params.cropFocusY ?? 0.5));

  const hdrPrefix = params.isHdr
    ? "zscale=t=linear:npl=100,format=gbrpf32le,zscale=p=bt709,tonemap=hable:desat=0,zscale=t=bt709:m=bt709:r=tv,"
    : "";

  const scaleAndCrop = `${hdrPrefix}scale=${w}:${h}:force_original_aspect_ratio=increase:flags=lanczos,crop=${w}:${h}:(iw-${w})*${fx.toFixed(3)}:(ih-${h})*${fy.toFixed(3)},setsar=1`;

  if (params.isImage) {
    const dur = Math.max(1, params.durationSec ?? 4.5);
    const exactFrames = Math.max(1, Math.round(dur * cfg.fps));
    await runFfmpegCommand(
      [
        "-y",
        "-v",
        "error",
        "-threads",
        "2",
        "-loop",
        "1",
        "-framerate",
        String(cfg.fps),
        "-i",
        params.inputPath,
        "-vf",
        `${scaleAndCrop},format=yuv420p`,
        "-frames:v",
        String(exactFrames),
        "-an",
        "-c:v",
        cfg.videoCodec,
        "-preset",
        "veryfast",
        "-crf",
        "18",
        "-r",
        String(cfg.fps),
        params.outputPath,
      ],
      path.dirname(params.outputPath)
    );
    return;
  }

  const preSeekArgs: string[] = [];
  if (typeof params.seekStartSec === "number" && params.seekStartSec > 0) {
    preSeekArgs.push("-ss", params.seekStartSec.toFixed(3));
  }
  if (typeof params.durationSec === "number" && params.durationSec > 0) {
    preSeekArgs.push("-t", (params.durationSec + 0.5).toFixed(3));
  }

  await runFfmpegCommand(
    [
      "-y",
      "-v",
      "error",
      "-threads",
      "2",
      ...preSeekArgs,
      "-i",
      params.inputPath,
      "-vf",
      `${scaleAndCrop},fps=${cfg.fps},format=yuv420p`,
      "-af",
      `aresample=${cfg.audioSampleRate},aformat=sample_fmts=fltp:channel_layouts=stereo`,
      "-c:v",
      cfg.videoCodec,
      "-preset",
      "veryfast",
      "-crf",
      "18",
      "-r",
      String(cfg.fps),
      "-c:a",
      cfg.audioCodec,
      "-b:a",
      cfg.audioBitrate,
      "-ar",
      String(cfg.audioSampleRate),
      params.outputPath,
    ],
    path.dirname(params.outputPath)
  );
}
