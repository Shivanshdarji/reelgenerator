import { spawnSync } from "node:child_process";

export interface FfmpegCapabilityReport {
  ffmpegBin: string;
  versionLine: string;
  requiredFilters: Record<string, boolean>;
  requiredEncoders: Record<string, boolean>;
  missing: string[];
}

const REQUIRED_FILTERS = [
  "ass",
  "drawtext",
  "xfade",
  "lut3d",
  "zscale",
  "tonemap",
  "rgbashift",
  "loudnorm",
  "sidechaincompress",
] as const;

const REQUIRED_ENCODERS = ["libx264", "aac"] as const;

const filterPresence = new Map<string, boolean>();

/** For optional filters: lets a feature switch itself off instead of failing the render. */
export function hasFfmpegFilter(name: string): boolean {
  const bin = process.env.FFMPEG_PATH || "ffmpeg";
  const key = `${bin}|${name}`;
  let present = filterPresence.get(key);
  if (present === undefined) {
    const res = spawnSync(bin, ["-hide_banner", "-filters"], { encoding: "utf8" });
    present = new RegExp(`\\s${name}\\s`).test(res.stdout || "");
    filterPresence.set(key, present);
  }
  return present;
}

let cachedReport: FfmpegCapabilityReport | null = null;

export function inspectFfmpegCapabilities(
  ffmpegBin = process.env.FFMPEG_PATH || "ffmpeg"
): FfmpegCapabilityReport {
  const verRes = spawnSync(ffmpegBin, ["-version"], { encoding: "utf8" });
  if (verRes.status !== 0) {
    throw new Error(
      `FFmpeg binary "${ffmpegBin}" could not be executed: ${
        verRes.error?.message || verRes.stderr || `exit ${verRes.status}`
      }`
    );
  }

  const versionLine =
    (verRes.stdout || "")
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find(Boolean) || "unknown";

  const filterRes = spawnSync(ffmpegBin, ["-hide_banner", "-filters"], {
    encoding: "utf8",
  });
  const filterText = filterRes.stdout || "";

  const encoderRes = spawnSync(ffmpegBin, ["-hide_banner", "-encoders"], {
    encoding: "utf8",
  });
  const encoderText = encoderRes.stdout || "";

  const requiredFilters: Record<string, boolean> = {};
  const missing: string[] = [];

  for (const name of REQUIRED_FILTERS) {
    const present = new RegExp(`\\s${name}\\s`).test(filterText);
    requiredFilters[name] = present;
    if (!present) missing.push(`filter:${name}`);
  }

  const requiredEncoders: Record<string, boolean> = {};
  for (const enc of REQUIRED_ENCODERS) {
    const present = new RegExp(`\\s${enc}\\s`).test(encoderText);
    requiredEncoders[enc] = present;
    if (!present) missing.push(`encoder:${enc}`);
  }

  return {
    ffmpegBin,
    versionLine,
    requiredFilters,
    requiredEncoders,
    missing,
  };
}

export function verifyFfmpegCapabilities(
  ffmpegBin = process.env.FFMPEG_PATH || "ffmpeg",
  forceRefresh = false
): FfmpegCapabilityReport {
  if (cachedReport && !forceRefresh && cachedReport.ffmpegBin === ffmpegBin) {
    return cachedReport;
  }

  const report = inspectFfmpegCapabilities(ffmpegBin);
  console.info(`[FFmpeg Guard] ${report.versionLine}`);

  if (report.missing.length > 0) {
    throw new Error(
      `FFmpeg capability check failed on "${ffmpegBin}". Missing required components: ${report.missing.join(
        ", "
      )}. Ensure FFmpeg is built with libass, libfreetype, libx264, xfade, lut3d, and zscale.`
    );
  }

  cachedReport = report;
  return report;
}
