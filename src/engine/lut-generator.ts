/**
 * Procedural .cube LUT generator for cinematic color grading.
 * Generates 17x17x17 3D LUTs (industry-standard Resolve/Premiere/FFmpeg compatible).
 *
 * Each LUT implements a complete grade: lift/gamma/gain, hue shifts,
 * saturation curves, highlight/shadow split toning — matching the look
 * of professional colorist-made LUTs without shipping binary files.
 */

import fs from "node:fs/promises";
import path from "node:path";

const LUT_SIZE = 17;

interface RGB {
  r: number;
  g: number;
  b: number;
}

function clamp01(v: number): number {
  return Math.max(0, Math.min(1, v));
}

function luminance(c: RGB): number {
  return 0.2126 * c.r + 0.7152 * c.g + 0.0722 * c.b;
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function lerpRGB(a: RGB, b: RGB, t: number): RGB {
  return {
    r: lerp(a.r, b.r, t),
    g: lerp(a.g, b.g, t),
    b: lerp(a.b, b.b, t),
  };
}

// S-curve contrast (keeps 0 and 1 anchored)
function sCurve(x: number, strength: number): number {
  if (strength === 0) return x;
  const mid = 0.5;
  const s = 1 + strength;
  if (x < mid) {
    return mid * Math.pow(x / mid, s);
  }
  return 1 - (1 - mid) * Math.pow((1 - x) / (1 - mid), s);
}

// Split tone: blend a color into shadows or highlights
function splitTone(
  c: RGB,
  shadowTint: RGB,
  highlightTint: RGB,
  shadowStrength: number,
  highlightStrength: number
): RGB {
  const lum = luminance(c);

  // Shadow toning (affects dark areas)
  const shadowMask = Math.pow(1 - lum, 2);
  const withShadow = lerpRGB(c, shadowTint, shadowMask * shadowStrength);

  // Highlight toning (affects bright areas)
  const highlightMask = Math.pow(lum, 2);
  return lerpRGB(withShadow, highlightTint, highlightMask * highlightStrength);
}

// Temperature shift (warm/cool)
function tempShift(c: RGB, warmth: number): RGB {
  return {
    r: clamp01(c.r + warmth * 0.06),
    g: c.g,
    b: clamp01(c.b - warmth * 0.06),
  };
}

// Saturation adjustment preserving luminance
function adjustSaturation(c: RGB, factor: number): RGB {
  const lum = luminance(c);
  return {
    r: clamp01(lum + (c.r - lum) * factor),
    g: clamp01(lum + (c.g - lum) * factor),
    b: clamp01(lum + (c.b - lum) * factor),
  };
}

// Lift/Gamma/Gain (standard colorist controls)
function liftGammaGain(
  c: RGB,
  lift: RGB,
  gamma: RGB,
  gain: RGB
): RGB {
  const applyChannel = (v: number, l: number, g: number, ga: number): number => {
    const lifted = v + l * (1 - v);
    const gained = lifted * ga;
    const gammaed = Math.pow(Math.max(0, gained), 1 / Math.max(0.1, g));
    return clamp01(gammaed);
  };

  return {
    r: applyChannel(c.r, lift.r, gamma.r, gain.r),
    g: applyChannel(c.g, lift.g, gamma.g, gain.g),
    b: applyChannel(c.b, lift.b, gamma.b, gain.b),
  };
}

export type LutPreset =
  | "cinematic-warm"
  | "cinematic-cool"
  | "film-emulsion"
  | "teal-orange-pro"
  | "moody-desaturated"
  | "golden-hour"
  | "clean-commercial";

interface LutGradeParams {
  contrast: number;
  saturation: number;
  warmth: number;
  lift: RGB;
  gamma: RGB;
  gain: RGB;
  shadowTint: RGB;
  highlightTint: RGB;
  shadowStrength: number;
  highlightStrength: number;
  fadeBlack: number; // 0..0.08 — lifts pure black for filmic fade
  fadeWhite: number; // 0..0.08 — pulls down pure white
}

const LUT_PARAMS: Record<LutPreset, LutGradeParams> = {
  "cinematic-warm": {
    contrast: 0.2,
    saturation: 1.04,
    warmth: 0.6,
    lift: { r: 0.01, g: 0.005, b: -0.005 },
    gamma: { r: 1.01, g: 1.0, b: 0.98 },
    gain: { r: 1.02, g: 1.0, b: 0.97 },
    shadowTint: { r: 0.12, g: 0.08, b: 0.06 },
    highlightTint: { r: 1.0, g: 0.97, b: 0.9 },
    shadowStrength: 0.1,
    highlightStrength: 0.05,
    fadeBlack: 0.02,
    fadeWhite: 0.01,
  },
  "cinematic-cool": {
    contrast: 0.22,
    saturation: 0.94,
    warmth: -0.4,
    lift: { r: -0.005, g: 0.003, b: 0.01 },
    gamma: { r: 0.98, g: 1.0, b: 1.02 },
    gain: { r: 0.98, g: 1.0, b: 1.02 },
    shadowTint: { r: 0.06, g: 0.08, b: 0.14 },
    highlightTint: { r: 0.92, g: 0.95, b: 1.0 },
    shadowStrength: 0.12,
    highlightStrength: 0.06,
    fadeBlack: 0.03,
    fadeWhite: 0.015,
  },
  "film-emulsion": {
    contrast: 0.18,
    saturation: 0.88,
    warmth: 0.25,
    lift: { r: 0.012, g: 0.01, b: 0.015 },
    gamma: { r: 1.01, g: 1.0, b: 0.99 },
    gain: { r: 1.0, g: 0.99, b: 0.97 },
    shadowTint: { r: 0.1, g: 0.09, b: 0.12 },
    highlightTint: { r: 1.0, g: 0.98, b: 0.94 },
    shadowStrength: 0.12,
    highlightStrength: 0.04,
    fadeBlack: 0.04,
    fadeWhite: 0.02,
  },
  "teal-orange-pro": {
    contrast: 0.22,
    saturation: 1.08,
    warmth: 0.2,
    lift: { r: -0.008, g: 0.005, b: 0.012 },
    gamma: { r: 1.02, g: 0.99, b: 0.97 },
    gain: { r: 1.03, g: 1.0, b: 0.96 },
    shadowTint: { r: 0.05, g: 0.12, b: 0.16 },
    highlightTint: { r: 1.0, g: 0.92, b: 0.82 },
    shadowStrength: 0.15,
    highlightStrength: 0.08,
    fadeBlack: 0.015,
    fadeWhite: 0.008,
  },
  "moody-desaturated": {
    contrast: 0.28,
    saturation: 0.78,
    warmth: -0.15,
    lift: { r: 0.008, g: 0.008, b: 0.01 },
    gamma: { r: 0.99, g: 0.99, b: 1.0 },
    gain: { r: 0.98, g: 0.98, b: 0.99 },
    shadowTint: { r: 0.08, g: 0.08, b: 0.1 },
    highlightTint: { r: 0.94, g: 0.94, b: 0.96 },
    shadowStrength: 0.1,
    highlightStrength: 0.04,
    fadeBlack: 0.035,
    fadeWhite: 0.025,
  },
  "golden-hour": {
    contrast: 0.15,
    saturation: 1.1,
    warmth: 1.0,
    lift: { r: 0.015, g: 0.008, b: -0.01 },
    gamma: { r: 1.03, g: 1.01, b: 0.96 },
    gain: { r: 1.04, g: 1.01, b: 0.94 },
    shadowTint: { r: 0.14, g: 0.08, b: 0.04 },
    highlightTint: { r: 1.0, g: 0.95, b: 0.82 },
    shadowStrength: 0.1,
    highlightStrength: 0.07,
    fadeBlack: 0.015,
    fadeWhite: 0.008,
  },
  "clean-commercial": {
    contrast: 0.18,
    saturation: 1.06,
    warmth: 0.1,
    lift: { r: 0.005, g: 0.005, b: 0.005 },
    gamma: { r: 1.0, g: 1.0, b: 1.0 },
    gain: { r: 1.02, g: 1.02, b: 1.02 },
    shadowTint: { r: 0.08, g: 0.08, b: 0.1 },
    highlightTint: { r: 1.0, g: 1.0, b: 0.98 },
    shadowStrength: 0.05,
    highlightStrength: 0.03,
    fadeBlack: 0.01,
    fadeWhite: 0.005,
  },
};

function applyGrade(input: RGB, params: LutGradeParams): RGB {
  let c = { ...input };

  // 1. Lift / Gamma / Gain
  c = liftGammaGain(c, params.lift, params.gamma, params.gain);

  // 2. S-curve contrast
  c = { r: sCurve(c.r, params.contrast), g: sCurve(c.g, params.contrast), b: sCurve(c.b, params.contrast) };

  // 3. Temperature shift
  c = tempShift(c, params.warmth);

  // 4. Saturation
  c = adjustSaturation(c, params.saturation);

  // 5. Split toning
  c = splitTone(c, params.shadowTint, params.highlightTint, params.shadowStrength, params.highlightStrength);

  // 6. Film fade (lifted blacks, pulled whites)
  c = {
    r: clamp01(lerp(params.fadeBlack, 1 - params.fadeWhite, c.r)),
    g: clamp01(lerp(params.fadeBlack, 1 - params.fadeWhite, c.g)),
    b: clamp01(lerp(params.fadeBlack, 1 - params.fadeWhite, c.b)),
  };

  return c;
}

/**
 * Generates a .cube LUT file content string.
 */
export function generateCubeLut(preset: LutPreset): string {
  const params = LUT_PARAMS[preset];
  const lines: string[] = [
    `# Generated LUT: ${preset}`,
    `TITLE "${preset}"`,
    `LUT_3D_SIZE ${LUT_SIZE}`,
    "",
  ];

  for (let bIdx = 0; bIdx < LUT_SIZE; bIdx++) {
    for (let gIdx = 0; gIdx < LUT_SIZE; gIdx++) {
      for (let rIdx = 0; rIdx < LUT_SIZE; rIdx++) {
        const input: RGB = {
          r: rIdx / (LUT_SIZE - 1),
          g: gIdx / (LUT_SIZE - 1),
          b: bIdx / (LUT_SIZE - 1),
        };
        const output = applyGrade(input, params);
        lines.push(
          `${output.r.toFixed(6)} ${output.g.toFixed(6)} ${output.b.toFixed(6)}`
        );
      }
    }
  }

  return lines.join("\n") + "\n";
}

/**
 * Writes a .cube LUT file to disk and returns the path.
 */
export async function writeCubeLut(
  preset: LutPreset,
  workDir: string
): Promise<string> {
  const filename = `grade-${preset}.cube`;
  const filePath = path.join(workDir, filename);
  const content = generateCubeLut(preset);
  await fs.writeFile(filePath, content, "utf8");
  return filename;
}

/**
 * Maps old ColorLook presets to new LUT presets for backwards compatibility.
 */
export function colorLookToLutPreset(
  look: string
): LutPreset {
  switch (look) {
    case "warm-cafe":
      return "cinematic-warm";
    case "punchy":
      return "teal-orange-pro";
    case "teal-orange":
      return "teal-orange-pro";
    case "film":
      return "film-emulsion";
    case "clean":
      return "clean-commercial";
    case "cinematic-warm":
    case "cinematic-cool":
    case "moody-desaturated":
    case "golden-hour":
      return look as LutPreset;
    default:
      return "cinematic-warm";
  }
}

export const ALL_LUT_PRESETS: LutPreset[] = Object.keys(LUT_PARAMS) as LutPreset[];
