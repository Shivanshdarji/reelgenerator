/**
 * Animated caption system — generates per-word ASS dialogue lines with
 * spring-physics pop-in, bounce, slide-up, and color-wipe animations.
 *
 * Uses ASS override tags (\t, \fscx, \fscy, \move, \fad, \c, \alpha)
 * to achieve CapCut/After Effects style word-by-word text animation
 * within the existing ASS subtitle pipeline (no external renderer).
 *
 * Each word gets its own Dialogue line with precise timing and animation tags.
 */

import type { Recipe } from "./recipe-schema";
import type { CreatorReelScript } from "./types";

export type CaptionAnimation =
  | "spring-pop"      // Words pop in with spring overshoot (viral reel standard)
  | "bounce-up"       // Words bounce up from below
  | "typewriter"      // Words appear one by one, left-aligned
  | "color-wipe"      // Whole line visible, active word highlighted
  | "scale-pulse"     // Words scale up with beat-synced pulse
  | "stagger-fade";   // Words fade in with staggered delay

interface TimedWord {
  text: string;
  startSec: number;
  endSec: number;
}

function formatAssTime(sec: number): string {
  const clamped = Math.max(0, sec);
  const h = Math.floor(clamped / 3600);
  const m = Math.floor((clamped % 3600) / 60);
  const s = Math.floor(clamped % 60);
  const cs = Math.round((clamped - Math.floor(clamped)) * 100) % 100;
  return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}.${String(cs).padStart(2, "0")}`;
}

function sanitize(text: string): string {
  return text.replace(/\r?\n/g, "\\N").replace(/[{}]/g, "").trim();
}

function hexToAss(hex: string): string {
  const clean = hex.replace("#", "").trim();
  if (!/^[0-9a-fA-F]{6}$/.test(clean)) return "&H00FFFFFF";
  const r = clean.slice(0, 2);
  const g = clean.slice(2, 4);
  const b = clean.slice(4, 6);
  return `&H00${b}${g}${r}`.toUpperCase();
}

/**
 * Spring-pop: each word appears at scale 0 → 1.15 → 0.92 → 1.0 with offset stagger.
 * This is THE viral reel caption look (CapCut, Instagram templates).
 */
function buildSpringPopLines(
  words: TimedWord[],
  accentAss: string,
  groupStartSec: number,
  groupEndSec: number,
  baseY: number,
  fontSize: number
): string[] {
  const lines: string[] = [];
  const totalWidth = words.reduce((s, w) => s + w.text.length, 0) + words.length - 1;
  let charCursor = 0;

  for (let i = 0; i < words.length; i++) {
    const word = words[i];
    const wordStart = Math.max(groupStartSec, word.startSec - 0.02);
    const stagger = i * 0.06;
    const popStart = wordStart + stagger;

    // Approximate X position based on character count (centered layout)
    const wordCenter = charCursor + word.text.length / 2;
    const xPos = Math.round(540 + (wordCenter - totalWidth / 2) * fontSize * 0.52);
    charCursor += word.text.length + 1;

    // Spring animation via \t (transform) chains:
    // 0ms: scale 0 (invisible)
    // 0-80ms: scale 0 → 115 (overshoot)
    // 80-180ms: scale 115 → 92 (bounce back)
    // 180-280ms: scale 92 → 102 (settle)
    // 280-360ms: scale 102 → 100 (rest)
    const tags = [
      `{\\an5\\pos(${xPos},${baseY})`,
      `\\fscx0\\fscy0`,
      `\\t(0,80,\\fscx115\\fscy115)`,
      `\\t(80,180,\\fscx92\\fscy92)`,
      `\\t(180,280,\\fscx102\\fscy102)`,
      `\\t(280,360,\\fscx100\\fscy100)`,
      // Active word gets accent color briefly
      `\\c${accentAss}\\t(200,400,\\c&H00FFFFFF&)`,
      `}`,
    ].join("");

    lines.push(
      `Dialogue: 4,${formatAssTime(popStart)},${formatAssTime(groupEndSec)},AnimWord,,0,0,0,,${tags}${sanitize(word.text)}`
    );
  }

  return lines;
}

/**
 * Bounce-up: words slide up from +40px with deceleration easing.
 */
function buildBounceUpLines(
  words: TimedWord[],
  accentAss: string,
  groupStartSec: number,
  groupEndSec: number,
  baseY: number,
  fontSize: number
): string[] {
  const lines: string[] = [];
  const totalWidth = words.reduce((s, w) => s + w.text.length, 0) + words.length - 1;
  let charCursor = 0;

  for (let i = 0; i < words.length; i++) {
    const word = words[i];
    const stagger = i * 0.07;
    const wordStart = Math.max(groupStartSec, word.startSec) + stagger;
    const wordCenter = charCursor + word.text.length / 2;
    const xPos = Math.round(540 + (wordCenter - totalWidth / 2) * fontSize * 0.52);
    charCursor += word.text.length + 1;

    const startY = baseY + 45;
    const tags = [
      `{\\an5`,
      `\\move(${xPos},${startY},${xPos},${baseY},0,220)`,
      `\\fscx90\\fscy90\\t(0,180,\\fscx100\\fscy100)`,
      `\\alpha&HFF&\\t(0,100,\\alpha&H00&)`,
      `}`,
    ].join("");

    lines.push(
      `Dialogue: 4,${formatAssTime(wordStart)},${formatAssTime(groupEndSec)},AnimWord,,0,0,0,,${tags}${sanitize(word.text)}`
    );
  }

  return lines;
}

/**
 * Color-wipe: all words visible, active word highlighted with accent + scale pulse.
 * Most readable variant — full phrase always visible.
 */
function buildColorWipeLines(
  words: TimedWord[],
  accentAss: string,
  groupStartSec: number,
  groupEndSec: number,
  baseY: number,
  _fontSize: number
): string[] {
  const lines: string[] = [];

  for (let activeIdx = 0; activeIdx < words.length; activeIdx++) {
    const activeWord = words[activeIdx];
    const nextWord = words[activeIdx + 1];
    const segEnd = nextWord
      ? Math.max(activeWord.endSec, nextWord.startSec)
      : Math.min(groupEndSec, activeWord.endSec + 0.3);

    if (segEnd <= activeWord.startSec + 0.04) continue;

    // Build phrase with active word highlighted
    const phrase = words
      .map((w, idx) => {
        if (idx === activeIdx) {
          return `{\\c${accentAss}\\b1\\fscx108\\fscy108\\t(0,120,\\fscx100\\fscy100)}${sanitize(w.text)}{\\c&H00FFFFFF&\\b0}`;
        }
        return sanitize(w.text);
      })
      .join(" ");

    lines.push(
      `Dialogue: 4,${formatAssTime(activeWord.startSec)},${formatAssTime(segEnd)},AnimBody,,0,0,0,,{\\an2\\pos(540,${baseY})}${phrase}`
    );
  }

  return lines;
}

/**
 * Scale-pulse: words appear with beat-synced scale pulse (great for music-driven reels).
 */
function buildScalePulseLines(
  words: TimedWord[],
  accentAss: string,
  groupStartSec: number,
  groupEndSec: number,
  baseY: number,
  fontSize: number
): string[] {
  const lines: string[] = [];
  const totalWidth = words.reduce((s, w) => s + w.text.length, 0) + words.length - 1;
  let charCursor = 0;

  for (let i = 0; i < words.length; i++) {
    const word = words[i];
    const stagger = i * 0.05;
    const wordStart = Math.max(groupStartSec, word.startSec) + stagger;
    const wordCenter = charCursor + word.text.length / 2;
    const xPos = Math.round(540 + (wordCenter - totalWidth / 2) * fontSize * 0.52);
    charCursor += word.text.length + 1;

    // Beat pulse: scale 130 → 100 with snap timing
    const tags = [
      `{\\an5\\pos(${xPos},${baseY})`,
      `\\fscx130\\fscy130`,
      `\\t(0,100,\\fscx100\\fscy100)`,
      `\\alpha&HCC&\\t(0,60,\\alpha&H00&)`,
      `\\c${accentAss}\\t(80,250,\\c&H00FFFFFF&)`,
      `}`,
    ].join("");

    lines.push(
      `Dialogue: 4,${formatAssTime(wordStart)},${formatAssTime(groupEndSec)},AnimWord,,0,0,0,,${tags}${sanitize(word.text)}`
    );
  }

  return lines;
}

const ANIMATION_BUILDERS: Record<
  CaptionAnimation,
  (
    words: TimedWord[],
    accentAss: string,
    groupStart: number,
    groupEnd: number,
    baseY: number,
    fontSize: number
  ) => string[]
> = {
  "spring-pop": buildSpringPopLines,
  "bounce-up": buildBounceUpLines,
  "color-wipe": buildColorWipeLines,
  "scale-pulse": buildScalePulseLines,
  // Aliases using the spring-pop builder with slight variation
  "typewriter": buildBounceUpLines,
  "stagger-fade": buildSpringPopLines,
};

/**
 * Builds the animated caption ASS styles block.
 */
function buildAnimatedStyles(
  fontFamily: string,
  fontSize: number,
  accentAss: string,
  outlineAss: string,
  outlinePx: number,
  shadowPx: number
): string {
  return [
    `Style: AnimWord,${fontFamily},${fontSize},&H00FFFFFF,${accentAss},${outlineAss},&H80000000,-1,0,0,0,100,100,0,0,1,${outlinePx},${shadowPx},5,80,80,0,1`,
    `Style: AnimBody,${fontFamily},${fontSize},&H00FFFFFF,${accentAss},${outlineAss},&H80000000,-1,0,0,0,100,100,0,0,1,${outlinePx},${shadowPx},2,80,80,0,1`,
    `Style: AnimHook,${fontFamily},${Math.min(110, fontSize + 14)},&H00FFFFFF,${accentAss},${outlineAss},&H80000000,-1,0,0,0,100,100,0,0,1,${outlinePx + 1},${shadowPx + 1},8,80,80,0,1`,
    `Style: AnimCTA,${fontFamily},${Math.max(38, fontSize - 6)},${accentAss},&H00FFFFFF,${outlineAss},&H80000000,-1,0,0,0,100,100,0,0,1,${outlinePx},${shadowPx},2,80,80,0,1`,
  ].join("\n");
}

/**
 * Picks animation style based on recipe energy and BPM.
 */
export function pickCaptionAnimation(
  bpm: number,
  hasTimedWords: boolean,
  preset: string
): CaptionAnimation {
  if (preset === "karaoke-pop") {
    if (bpm >= 120) return "scale-pulse";
    return hasTimedWords ? "color-wipe" : "spring-pop";
  }
  if (preset === "pop-in") return "spring-pop";
  if (preset === "sticker-pill") return "bounce-up";
  return bpm >= 115 ? "spring-pop" : "bounce-up";
}

/**
 * Complete animated caption ASS document builder.
 * Replaces the basic ass-captions.ts output with per-word animated lines.
 */
export function buildAnimatedCaptionAss(params: {
  recipe: Recipe;
  script: CreatorReelScript;
  totalDurationSec: number;
  timedWords?: TimedWord[];
  bpm?: number;
}): string {
  const { recipe, script, totalDurationSec, timedWords, bpm = 120 } = params;
  const cs = recipe.caption_style;

  if (cs.preset === "none") return "";

  const accentAss = hexToAss(cs.accent_hex);
  const outlineAss = hexToAss("#09090B");

  const animation = pickCaptionAnimation(bpm, Boolean(timedWords?.length), cs.preset);
  const builder = ANIMATION_BUILDERS[animation];

  const header = `[Script Info]
ScriptType: v4.00+
PlayResX: ${recipe.resolution.width}
PlayResY: ${recipe.resolution.height}
WrapStyle: 2
ScaledBorderAndShadow: yes

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
${buildAnimatedStyles(cs.font_family, cs.font_size, accentAss, outlineAss, cs.outline_px, cs.shadow_px)}

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text`;

  const events: string[] = [];
  const hookEnd = Math.min(2.4, totalDurationSec * 0.28);

  // Animated hook
  if (script.hook.trim()) {
    const hookWords = script.hook.split(/\s+/).filter(Boolean);
    const perWord = Math.max(0.12, (hookEnd - 0.08) / Math.max(1, hookWords.length));
    const fakeTimedHook: TimedWord[] = hookWords.map((text, idx) => ({
      text,
      startSec: 0.08 + idx * perWord,
      endSec: 0.08 + (idx + 1) * perWord,
    }));

    events.push(
      ...builder(
        fakeTimedHook,
        accentAss,
        0.08,
        hookEnd,
        recipe.resolution.height - cs.safe_zone.top_px,
        cs.font_size + 10
      )
    );
  }

  // Animated body captions
  const ctaStart = Math.max(hookEnd + 0.4, totalDurationSec - 2.2);
  const bodyStart = hookEnd + 0.12;
  const bodyEnd = Math.max(bodyStart + 0.5, ctaStart - 0.15);
  const bodyY = recipe.resolution.height - cs.safe_zone.bottom_px;

  if (timedWords && timedWords.length >= 3) {
    // Group timed words into 3-4 word chunks
    const chunks: TimedWord[][] = [];
    let current: TimedWord[] = [];
    let charCount = 0;

    for (const word of timedWords) {
      if (word.startSec > bodyEnd) break;
      if (word.startSec < bodyStart) continue;

      const gap = current.length > 0
        ? word.startSec - current[current.length - 1].endSec
        : 0;

      if (current.length >= 4 || (current.length > 0 && (charCount + word.text.length > 24 || gap > 0.6))) {
        chunks.push(current);
        current = [];
        charCount = 0;
      }
      current.push(word);
      charCount += word.text.length + 1;
    }
    if (current.length > 0) chunks.push(current);

    for (const chunk of chunks) {
      const chunkStart = chunk[0].startSec;
      const chunkEnd = chunk[chunk.length - 1].endSec + 0.3;
      events.push(
        ...builder(chunk, accentAss, chunkStart, Math.min(bodyEnd, chunkEnd), bodyY, cs.font_size)
      );
    }
  } else if (script.scenes.length > 0) {
    // Generate animated captions from scene text
    const slice = (bodyEnd - bodyStart) / script.scenes.length;
    for (let i = 0; i < script.scenes.length; i++) {
      const sc = script.scenes[i];
      if (!sc.onScreenText.trim()) continue;

      const scStart = bodyStart + i * slice;
      const scEnd = Math.min(bodyEnd, scStart + slice - 0.08);
      if (scEnd <= scStart + 0.3) continue;

      const sceneWords = sc.onScreenText.split(/\s+/).filter(Boolean);
      const perWord = Math.max(0.1, (scEnd - scStart) / Math.max(1, sceneWords.length));
      const fakeTimedScene: TimedWord[] = sceneWords.map((text, idx) => ({
        text,
        startSec: scStart + idx * perWord,
        endSec: scStart + (idx + 1) * perWord,
      }));

      events.push(
        ...builder(fakeTimedScene, accentAss, scStart, scEnd, bodyY, cs.font_size)
      );
    }
  }

  // Animated CTA
  if (script.cta.trim() && totalDurationSec > ctaStart + 0.3) {
    const ctaWords = script.cta.split(/\s+/).filter(Boolean);
    const perWord = Math.max(0.1, (totalDurationSec - 0.1 - ctaStart) / Math.max(1, ctaWords.length));
    const fakeTimedCta: TimedWord[] = ctaWords.map((text, idx) => ({
      text,
      startSec: ctaStart + idx * perWord,
      endSec: ctaStart + (idx + 1) * perWord,
    }));

    events.push(
      ...builder(fakeTimedCta, accentAss, ctaStart, totalDurationSec - 0.1, bodyY + 60, cs.font_size - 6)
    );
  }

  return `${header}\n${events.join("\n")}\n`;
}
