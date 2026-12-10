import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import type { CreatorReelScript as ReelScript } from "./types";
import {
  analyzeAudioSpikes,
  extractTimedWordsViaApi,
  type TimedWord,
} from "./audio-analyzer";
import {
  COLOR_LOOK_FILTERS,
  FPS,
  planMotionReel,
  type ColorLook,
  type MotionStyle,
  type PlannedCut,
  type SourceClipInfo,
} from "./motion-planner";

export interface ProbeMetadata {
  durationSec: number | null;
  width: number | null;
  height: number | null;
  fps: number;
  isHdr: boolean;
  hasAudio: boolean;
}

export interface TriptychLabel {
  category: string;
  subtitle: string;
}

/**
 * Convert #RRGGBB hex into ASS BGR format (&H00BBGGRR).
 */
export function hexToAssColor(hex: string, alphaHex = "00"): string {
  const clean = hex.replace("#", "").trim();
  if (!/^[0-9a-fA-F]{6}$/.test(clean)) {
    return `&H${alphaHex}FFFFFF`;
  }
  const r = clean.slice(0, 2);
  const g = clean.slice(2, 4);
  const b = clean.slice(4, 6);
  return `&H${alphaHex}${b}${g}${r}`.toUpperCase();
}

export function formatAssTimestamp(seconds: number): string {
  const clamped = Math.max(0, seconds);
  const hours = Math.floor(clamped / 3600);
  const mins = Math.floor((clamped % 3600) / 60);
  const secs = Math.floor(clamped % 60);
  const centis = Math.round((clamped - Math.floor(clamped)) * 100) % 100;
  return `${hours}:${String(mins).padStart(2, "0")}:${String(secs).padStart(
    2,
    "0"
  )}.${String(centis).padStart(2, "0")}`;
}

export function sanitizeAssText(text: string): string {
  return text.replace(/\r?\n/g, "\\N").replace(/[{}]/g, "").trim();
}

export interface CaptionSegment {
  startSec: number;
  endSec: number;
  text: string;
  style: "Hook" | "Body" | "CTA";
}

export function buildCaptionTimeline(
  script: ReelScript,
  totalDurationSec: number
): CaptionSegment[] {
  const safeTotal = Math.max(3, totalDurationSec);
  const segments: CaptionSegment[] = [];

  const hookEnd = Math.min(2.5, safeTotal * 0.3);
  segments.push({
    startSec: 0.12,
    endSec: hookEnd,
    text: script.hook,
    style: "Hook",
  });

  const ctaDuration = Math.min(2.3, safeTotal * 0.25);
  const bodyWindowStart = hookEnd + 0.15;
  const bodyWindowEnd = Math.max(
    bodyWindowStart + 0.8,
    safeTotal - ctaDuration - 0.2
  );
  const scenes = script.scenes.length > 0 ? script.scenes : [];

  if (scenes.length > 0 && bodyWindowEnd > bodyWindowStart) {
    const sliceLen = (bodyWindowEnd - bodyWindowStart) / scenes.length;
    scenes.forEach((scene, index) => {
      const sStart = bodyWindowStart + index * sliceLen;
      const sEnd = Math.min(bodyWindowEnd, sStart + sliceLen - 0.12);
      if (sEnd > sStart + 0.25) {
        segments.push({
          startSec: sStart,
          endSec: sEnd,
          text: scene.onScreenText,
          style: "Body",
        });
      }
    });
  }

  segments.push({
    startSec: Math.max(hookEnd + 0.3, safeTotal - ctaDuration),
    endSec: Math.max(hookEnd + 0.6, safeTotal - 0.15),
    text: script.cta,
    style: "CTA",
  });

  return segments;
}

/**
 * Group speech/lyric words into crisp 2-4 word aesthetic subtitle lines,
 * highlighting the active spoken/sung word in brand accent color.
 */
export function buildSyncedWordAssLines(
  words: TimedWord[],
  accentAss: string,
  maxDurationSec: number
): string[] {
  const filtered = words
    .map((w) => ({
      text: sanitizeAssText(w.text),
      startSec: Math.max(0, w.startSec),
      endSec: Math.min(maxDurationSec, Math.max(w.startSec + 0.08, w.endSec)),
    }))
    .filter((w) => w.text.length > 0 && w.startSec < maxDurationSec - 0.1);

  if (filtered.length === 0) return [];

  const chunks: TimedWord[][] = [];
  let current: TimedWord[] = [];
  let charCount = 0;

  for (const word of filtered) {
    const gap =
      current.length > 0
        ? word.startSec - current[current.length - 1].endSec
        : 0;
    if (
      current.length >= 3 ||
      (current.length > 0 && (charCount + word.text.length > 22 || gap > 0.65))
    ) {
      chunks.push(current);
      current = [];
      charCount = 0;
    }
    current.push(word);
    charCount += word.text.length + 1;
  }
  if (current.length > 0) chunks.push(current);

  const lines: string[] = [];

  for (const chunk of chunks) {
    chunk.forEach((activeWord, activeIdx) => {
      const nextWord = chunk[activeIdx + 1];
      const segEnd = nextWord
        ? Math.max(activeWord.endSec, nextWord.startSec)
        : Math.min(maxDurationSec - 0.05, activeWord.endSec + 0.25);
      if (segEnd <= activeWord.startSec + 0.04) return;

      const renderedPhrase = chunk
        .map((w, idx) =>
          idx === activeIdx
            ? `{\\c${accentAss}\\b1}${w.text}{\\c&H00FFFFFF&\\b0}`
            : w.text
        )
        .join(" ");

      lines.push(
        `Dialogue: 3,${formatAssTimestamp(activeWord.startSec)},${formatAssTimestamp(
          segEnd
        )},SyncedWord,,0,0,0,,${renderedPhrase}`
      );
    });
  }

  return lines;
}

const STOP_WORDS = new Set([
  "a",
  "an",
  "the",
  "is",
  "are",
  "was",
  "were",
  "your",
  "our",
  "my",
  "this",
  "that",
  "for",
  "and",
  "with",
  "in",
  "on",
  "to",
  "of",
  "at",
  "by",
]);

function splitKineticHook(hook: string): {
  intro: string;
  hero: string;
  outro: string;
} {
  const words = hook.trim().split(/\s+/).filter(Boolean);
  if (words.length <= 1) {
    return { intro: "", hero: (words[0] || "CAFÉ").toUpperCase(), outro: "" };
  }
  if (words.length === 2) {
    return {
      intro: words[0],
      hero: words[1].toUpperCase(),
      outro: "",
    };
  }

  // Pick the strongest non-stop-word near the middle/end as the giant condensed hero
  let bestIdx = Math.floor(words.length / 2);
  let bestScore = -1;
  words.forEach((raw, idx) => {
    const clean = raw.replace(/[^a-zA-Z0-9']/g, "").toLowerCase();
    const isStop = STOP_WORDS.has(clean);
    const centerBias = idx > 0 && idx < words.length - 1 ? 2 : 0;
    const score = (isStop ? 0 : 10) + clean.length + centerBias;
    if (score > bestScore) {
      bestScore = score;
      bestIdx = idx;
    }
  });

  return {
    intro: words.slice(0, bestIdx).join(" "),
    hero: words[bestIdx].toUpperCase(),
    outro: words.slice(bestIdx + 1).join(" "),
  };
}

export function resolveTriptychLabels(script: ReelScript): TriptychLabel[] {
  const provided = script.triptychLabels?.filter(
    (l) => l.category.trim() && l.subtitle.trim()
  );
  if (provided && provided.length >= 3) {
    return provided.slice(0, 3).map((l) => ({
      category: l.category.trim().toUpperCase(),
      subtitle: l.subtitle.trim().toUpperCase(),
    }));
  }

  const defaults: TriptychLabel[] = [
    { category: "DRINK", subtitle: "SPECIALTY COFFEE" },
    { category: "VIBE", subtitle: "FRIENDLY & COZY" },
    { category: "FOOD", subtitle: "IDEAL COMBINATIONS" },
  ];

  const merged: TriptychLabel[] = [0, 1, 2].map((idx) => {
    const fromProvided = provided?.[idx];
    if (fromProvided) {
      return {
        category: fromProvided.category.trim().toUpperCase(),
        subtitle: fromProvided.subtitle.trim().toUpperCase(),
      };
    }
    const scene = script.scenes[idx];
    if (scene?.onScreenText) {
      return {
        category: defaults[idx].category,
        subtitle: scene.onScreenText.trim().toUpperCase().slice(0, 28),
      };
    }
    return defaults[idx];
  });

  return merged;
}

/**
 * Editorial 3-row split-screen ASS overlay matching the DRINK / VIBE / FOOD reference:
 * left-aligned category headline + crisp white divider bar + clean subtitle per panel.
 */
export function buildTriptychAssContent(params: {
  script: ReelScript;
  totalDurationSec: number;
  businessName: string;
  accentColor: string;
  timedWords?: TimedWord[];
}): string {
  const accentAss = hexToAssColor(params.accentColor, "00");
  const softShadow = "&H90000000";
  const labels = resolveTriptychLabels(params.script);

  const header = `[Script Info]
ScriptType: v4.00+
PlayResX: 1080
PlayResY: 1920
WrapStyle: 0
ScaledBorderAndShadow: yes

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: TriTitle,DejaVu Sans,52,&H00FFFFFF,${accentAss},${softShadow},&H00000000,-1,0,0,0,100,100,2,0,1,0,3,4,90,60,0,1
Style: TriSub,DejaVu Sans,34,&H00F5F5F5,${accentAss},${softShadow},&H00000000,0,0,0,0,100,100,1.5,0,1,0,3,4,90,60,0,1
Style: TriRule,DejaVu Sans,20,&H00FFFFFF,&H00FFFFFF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,0,1,7,0,0,0,1
Style: SyncedWord,DejaVu Sans,50,&H00FFFFFF,${accentAss},${softShadow},&H75000000,-1,0,0,0,100,100,0,0,1,3,3,2,70,70,95,1
Style: BrandStamp,DejaVu Sans,32,&H00EBEBEB,${accentAss},${softShadow},&H00000000,-1,0,0,0,100,100,3,0,1,0,2,6,40,48,40,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text`;

  const panelCentersY = [320, 960, 1600];
  const endTs = formatAssTimestamp(Math.max(1, params.totalDurationSec - 0.05));
  const events: string[] = [];

  labels.forEach((label, idx) => {
    const centerY = panelCentersY[idx] ?? 320 + idx * 640;
    const appear = idx * 0.35;
    const startTs = formatAssTimestamp(appear);
    const titleY = centerY - 56;
    const ruleY = centerY - 8;
    const subY = centerY + 38;

    events.push(
      `Dialogue: 2,${startTs},${endTs},TriTitle,,0,0,0,,{\\an4\\pos(108,${titleY})\\fad(240,150)}${sanitizeAssText(
        label.category
      )}`
    );
    events.push(
      `Dialogue: 2,${startTs},${endTs},TriRule,,0,0,0,,{\\an7\\pos(108,${ruleY})\\fad(260,150)\\p1}m 0 0 l 175 0 l 175 4 l 0 4{\\p0}`
    );
    events.push(
      `Dialogue: 2,${startTs},${endTs},TriSub,,0,0,0,,{\\an4\\pos(108,${subY})\\fad(300,150)}${sanitizeAssText(
        label.subtitle
      )}`
    );
  });

  if (params.businessName.trim()) {
    events.push(
      `Dialogue: 2,${formatAssTimestamp(0.4)},${endTs},BrandStamp,,0,0,0,,{\\an9\\pos(1028,44)\\fad(250,200)}${sanitizeAssText(
        params.businessName.toUpperCase()
      )}`
    );
  }

  if (params.timedWords && params.timedWords.length > 0) {
    events.push(
      ...buildSyncedWordAssLines(
        params.timedWords,
        accentAss,
        params.totalDurationSec
      )
    );
  }

  return [header, ...events].join("\n") + "\n";
}

/**
 * Editorial 2-panel Top/Bottom split ASS overlay for `split-duo`:
 * sleek centered glass brand bar across the center seam + lower-third captions.
 */
export function buildDuoAssContent(params: {
  script: ReelScript;
  totalDurationSec: number;
  businessName: string;
  accentColor: string;
  timedWords?: TimedWord[];
}): string {
  const accentAss = hexToAssColor(params.accentColor, "00");
  const softShadow = "&HA8000000";

  const header = `[Script Info]
ScriptType: v4.00+
PlayResX: 1080
PlayResY: 1920
WrapStyle: 0
ScaledBorderAndShadow: yes

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: DuoScrim,Arial,20,&H00000000,&H00000000,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,0,0,7,0,0,0,1
Style: DuoBrand,Arial,36,&H00FFFFFF,${accentAss},${softShadow},&H00000000,-1,0,0,0,100,100,6,0,1,0,2,5,60,60,0,1
Style: DuoHook,Georgia,46,&H00F5F5F5,${accentAss},${softShadow},&H00000000,0,-1,0,0,100,100,1,0,1,1.5,3,5,60,60,0,1
Style: Body,Arial,44,&H00FFFFFF,${accentAss},${softShadow},&H70000000,-1,0,0,0,100,100,0.5,0,1,2.2,3,2,70,70,130,1
Style: SyncedWord,Arial,52,&H00FFFFFF,${accentAss},${softShadow},&H70000000,-1,0,0,0,100,100,0,0,1,2.5,3,2,70,70,130,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text`;

  const endTs = formatAssTimestamp(Math.max(1, params.totalDurationSec - 0.05));
  const events: string[] = [];

  // Subtle center ribbon across the split seam (y=885..1035)
  events.push(
    `Dialogue: 0,0:00:00.00,${endTs},DuoScrim,,0,0,0,,{\\an7\\pos(140,895)\\1a&H55&\\3a&HFF&\\fad(220,180)\\p1}m 0 0 l 800 0 l 800 130 l 0 130{\\p0}`
  );
  events.push(
    `Dialogue: 2,0:00:00.10,${endTs},DuoBrand,,0,0,0,,{\\an5\\pos(540,938)\\fad(220,180)}${sanitizeAssText(
      params.businessName.toUpperCase()
    )}`
  );
  events.push(
    `Dialogue: 2,0:00:00.25,${endTs},DuoHook,,0,0,0,,{\\an5\\pos(540,992)\\fad(240,180)}${sanitizeAssText(
      params.script.hook
    )}`
  );

  if (params.timedWords && params.timedWords.length >= 2) {
    events.push(
      ...buildSyncedWordAssLines(
        params.timedWords,
        accentAss,
        params.totalDurationSec
      )
    );
  } else {
    const ctaText = params.script.cta;
    events.push(
      `Dialogue: 2,${formatAssTimestamp(Math.max(1.2, params.totalDurationSec - 2.6))},${endTs},Body,,0,0,0,,{\\fscx94\\fscy94\\t(0,150,\\fscx102\\fscy102)\\fad(120,120)}${sanitizeAssText(
        ctaText
      )}`
    );
  }

  return [header, ...events].join("\n") + "\n";
}

export function buildAssSubtitleContent(params: {
  script: ReelScript;
  totalDurationSec: number;
  businessName: string;
  primaryColor: string;
  secondaryColor: string;
  accentColor: string;
  style?: MotionStyle;
  timedWords?: TimedWord[];
  cutTimingsSec?: number[];
}): string {
  if (params.style === "split-triptych") {
    return buildTriptychAssContent({
      script: params.script,
      totalDurationSec: params.totalDurationSec,
      businessName: params.businessName,
      accentColor: params.accentColor,
      timedWords: params.timedWords,
    });
  }

  if (params.style === "split-duo") {
    return buildDuoAssContent({
      script: params.script,
      totalDurationSec: params.totalDurationSec,
      businessName: params.businessName,
      accentColor: params.accentColor,
      timedWords: params.timedWords,
    });
  }

  const segments = buildCaptionTimeline(params.script, params.totalDurationSec);
  const primaryAss = hexToAssColor(params.primaryColor, "00");
  const accentAss = hexToAssColor(params.accentColor, "00");
  const secondaryAss = hexToAssColor(params.secondaryColor, "00");
  const softOutline = "&HB8000000";

  const header = `[Script Info]
ScriptType: v4.00+
PlayResX: 1080
PlayResY: 1920
WrapStyle: 0
ScaledBorderAndShadow: yes

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Scrim,Arial,20,&H00000000,&H00000000,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,0,0,7,0,0,0,1
Style: Hook,Georgia,56,&H00FFFFFF,${accentAss},${softOutline},&H60000000,-1,-1,0,0,100,100,0.5,0,1,2.2,3.5,8,80,80,235,1
Style: KineticIntro,Georgia,54,&H00F5F5F5,${accentAss},${softOutline},&H00000000,0,-1,0,0,100,100,1,0,1,1.5,3,5,80,80,80,1
Style: KineticHero,Arial Narrow,152,&H00FFFFFF,${accentAss},${softOutline},&H00000000,-1,0,0,0,100,100,-2,0,1,0,4,5,50,50,80,1
Style: Body,Arial,48,&H00FFFFFF,${secondaryAss},${softOutline},&H70000000,-1,0,0,0,100,100,0.5,0,1,2.4,3.5,2,80,80,255,1
Style: SyncedWord,Arial,56,&H00FFFFFF,${accentAss},${softOutline},&H70000000,-1,0,0,0,100,100,0,0,1,2.5,3.5,2,80,80,245,1
Style: CTA,Arial,46,&H00FFFFFF,${primaryAss},${softOutline},&H70000000,-1,0,0,0,100,100,1.5,0,1,2.4,3.5,2,80,80,210,1
Style: BrandEnd,Arial,62,&H00FFFFFF,${accentAss},${softOutline},&H00000000,-1,0,0,0,100,100,5,0,1,2,4,5,60,60,80,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text`;

  const fullEndTs = formatAssTimestamp(Math.max(0.5, params.totalDurationSec - 0.05));
  // Subtle translucent bottom scrim so borderless typography pops over bright coffee/food footage
  const bottomScrimLine = `Dialogue: 0,0:00:00.00,${fullEndTs},Scrim,,0,0,0,,{\\an7\\pos(0,1480)\\1a&HA8&\\3a&HFF&\\p1}m 0 0 l 1080 0 l 1080 440 l 0 440{\\p0}`;

  const endStart = Math.max(0.5, params.totalDurationSec - 1.8);
  const brandEndLine = `Dialogue: 2,${formatAssTimestamp(endStart)},${fullEndTs},BrandEnd,,0,0,0,,{\\fscx95\\fscy95\\t(0,220,\\fscx103\\fscy103)\\fad(220,220)}${sanitizeAssText(
    params.businessName.toUpperCase()
  )}`;

  const hasSyncedSpeechOrLyrics = Boolean(
    params.timedWords && params.timedWords.length >= 2
  );

  const dialogueLines: string[] = [bottomScrimLine];
  const bodySegments = segments.filter((s) => s.style === "Body");

  for (const seg of segments) {
    if (seg.style === "Hook" && params.style === "kinetic-hook") {
      // Mixed-weight editorial typography matching "What's your / FAVORITE / place"
      const { intro, hero, outro } = splitKineticHook(seg.text);
      const hStart = formatAssTimestamp(seg.startSec);
      const hEnd = formatAssTimestamp(seg.endSec);

      if (intro) {
        dialogueLines.push(
          `Dialogue: 2,${hStart},${hEnd},KineticIntro,,0,0,0,,{\\an5\\pos(540,775)\\fad(140,140)}${sanitizeAssText(
            intro
          )}`
        );
      }
      dialogueLines.push(
        `Dialogue: 2,${hStart},${hEnd},KineticHero,,0,0,0,,{\\an5\\pos(540,915)\\fscx88\\fscy88\\t(0,200,\\fscx104\\fscy104)\\fad(100,160)}${sanitizeAssText(
          hero
        )}`
      );
      if (outro) {
        dialogueLines.push(
          `Dialogue: 2,${hStart},${hEnd},KineticIntro,,0,0,0,,{\\an5\\pos(685,1035)\\fad(180,140)}${sanitizeAssText(
            outro
          )}`
        );
      }
      continue;
    }

    // If we have genuine speech/lyric word timestamps, replace generic Body lines with synced word captions
    if (seg.style === "Body" && hasSyncedSpeechOrLyrics) {
      continue;
    }

    // Snap Body captions to beat-synced cut boundaries when available for crisp motion feel
    if (
      seg.style === "Body" &&
      params.cutTimingsSec &&
      params.cutTimingsSec.length > 2
    ) {
      const bIdx = bodySegments.indexOf(seg);
      const totalBodies = Math.max(1, bodySegments.length);
      const usableCuts = params.cutTimingsSec.slice(1, -1);
      const mappedStart =
        usableCuts.length >= totalBodies
          ? usableCuts[
          Math.min(
            usableCuts.length - 1,
            Math.floor((bIdx / totalBodies) * usableCuts.length)
          )
          ]
          : seg.startSec;
      const mappedEnd =
        usableCuts.length >= totalBodies &&
          bIdx + 1 < totalBodies &&
          usableCuts[
          Math.min(
            usableCuts.length - 1,
            Math.floor(((bIdx + 1) / totalBodies) * usableCuts.length)
          )
          ] > mappedStart + 0.4
          ? usableCuts[
          Math.min(
            usableCuts.length - 1,
            Math.floor(((bIdx + 1) / totalBodies) * usableCuts.length)
          )
          ] - 0.08
          : Math.max(mappedStart + 0.6, seg.endSec);

      dialogueLines.push(
        `Dialogue: 1,${formatAssTimestamp(mappedStart)},${formatAssTimestamp(
          mappedEnd
        )},Body,,0,0,0,,{\\fscx92\\fscy92\\t(0,140,\\fscx103\\fscy103)\\fad(70,80)}${sanitizeAssText(
          seg.text
        )}`
      );
      continue;
    }

    dialogueLines.push(
      `Dialogue: 1,${formatAssTimestamp(seg.startSec)},${formatAssTimestamp(
        seg.endSec
      )},${seg.style},,0,0,0,,{\\fscx94\\fscy94\\t(0,150,\\fscx102\\fscy102)\\fad(100,100)}${sanitizeAssText(
        seg.text
      )}`
    );
  }

  if (hasSyncedSpeechOrLyrics && params.timedWords) {
    dialogueLines.push(
      ...buildSyncedWordAssLines(
        params.timedWords,
        accentAss,
        params.totalDurationSec
      )
    );
  }

  return [header, brandEndLine, ...dialogueLines].join("\n") + "\n";
}

/**
 * Legacy/simple single-command builder kept exported for unit tests.
 */
export function buildFfmpegRenderArgs(params: {
  clipFiles: string[];
  audioFile?: string | null;
  assFilename: string;
  outputFile: string;
  primaryColor: string;
  accentColor: string;
  targetDurationSec: number;
}): string[] {
  if (params.clipFiles.length === 0) {
    throw new Error("At least one input video clip is required to render a reel.");
  }

  const clipCount = params.clipFiles.length;
  const perClipDur = Math.max(2, params.targetDurationSec / clipCount);

  const args: string[] = ["-y"];

  for (const clip of params.clipFiles) {
    args.push("-t", perClipDur.toFixed(2), "-i", clip);
  }

  if (params.audioFile) {
    args.push("-stream_loop", "-1", "-i", params.audioFile);
  }

  const filterParts: string[] = [];
  const concatInputs: string[] = [];

  for (let i = 0; i < clipCount; i += 1) {
    filterParts.push(
      `[${i}:v]trim=duration=${perClipDur.toFixed(
        2
      )},setpts=PTS-STARTPTS,scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920,setsar=1,fps=30,format=yuv420p[v${i}]`
    );
    concatInputs.push(`[v${i}]`);
  }

  if (clipCount > 1) {
    filterParts.push(
      `${concatInputs.join("")}concat=n=${clipCount}:v=1:a=0[vconcat]`
    );
  } else {
    filterParts.push(`[v0]copy[vconcat]`);
  }

  filterParts.push(`[vconcat]ass=${params.assFilename}[vout]`);

  args.push("-filter_complex", filterParts.join(";"));
  args.push("-map", "[vout]");

  if (params.audioFile) {
    const audioInputIdx = clipCount;
    args.push("-map", `${audioInputIdx}:a:0`);
    args.push("-c:a", "aac", "-b:a", "128k", "-shortest");
  } else {
    args.push("-an");
  }

  args.push(
    "-c:v",
    "libx264",
    "-preset",
    "veryfast",
    "-crf",
    "23",
    "-movflags",
    "+faststart",
    "-t",
    params.targetDurationSec.toFixed(2),
    "-progress",
    "pipe:1",
    "-nostats",
    params.outputFile
  );

  return args;
}

/**
 * Builds a lightweight CPU-friendly FFmpeg filter chain for one motion cut:
 * - Scales & crops to 9:16 with slight headroom (864x1536)
 * - Runs zoompan at 720x1280 (2.25x faster than 1080x1920) then scales to 1080x1920
 * - Applies push / pull / drift / punch motion + flash / rgb / fade entry FX + color look
 */
export function buildCutFilterChain(
  cut: PlannedCut,
  look: ColorLook,
  style?: MotionStyle
): string {
  const N = cut.frames;
  const PW = 864;
  const PH = 1536;
  const ZW = 720;
  const ZH = 1280;

  let zExpr = `${cut.baseZoom}`;
  if (cut.motion === "push") {
    zExpr += `+0.09*on/${N}`;
  } else if (cut.motion === "pull") {
    zExpr += `+0.09*(1-on/${N})`;
  } else if (cut.motion === "drift_left" || cut.motion === "drift_right") {
    zExpr += `+0.07`;
  } else if (cut.motion === "punch") {
    zExpr += `+0.16*max(0,1-on/7)`;
  }

  if (cut.entryFx === "punch") {
    zExpr += `+0.18*max(0,1-on/6)`;
  }

  let xExpr = `(iw-iw/zoom)*0.5`;
  const yExpr = `(ih-ih/zoom)*0.5`;

  if (cut.motion === "drift_left") {
    xExpr = `(iw-iw/zoom)*min(max(0.7-0.4*(on/${N}),0),1)`;
  } else if (cut.motion === "drift_right") {
    xExpr = `(iw-iw/zoom)*min(max(0.3+0.4*(on/${N}),0),1)`;
  }

  const vf: string[] = [];

  if (cut.isHdr) {
    vf.push(
      "zscale=t=linear:npl=203,format=gbrpf32le,zscale=p=bt709,tonemap=mobius:desat=0,zscale=t=bt709:m=bt709:r=tv,format=yuv420p"
    );
  }

  if (cut.isImage) {
    vf.push(`fps=${FPS}`);
  } else {
    vf.push(`setpts=(PTS-STARTPTS)/${cut.speed}`);
    vf.push(
      cut.speed < 0.95 && cut.srcFps < 48 ? `framerate=fps=${FPS}` : `fps=${FPS}`
    );
    vf.push(`tpad=stop_mode=clone:stop=${N}`);
  }
  vf.push(`scale=${PW}:${PH}:force_original_aspect_ratio=increase:flags=bilinear`);
  vf.push(`crop=${PW}:${PH}`);
  vf.push(
    `zoompan=z='${zExpr}':x='${xExpr}':y='${yExpr}':d=1:s=${ZW}x${ZH}:fps=${FPS}`
  );
  vf.push(`scale=1080:1920:flags=bilinear`);

  if (cut.entryFx === "flash") {
    vf.push("fade=t=in:st=0:d=0.11:color=white");
  } else if (cut.entryFx === "fade") {
    vf.push("fade=t=in:st=0:d=0.25");
  } else if (cut.entryFx === "rgb") {
    vf.push("rgbashift=rh=-12:bh=12:rv=3:bv=-3:enable='lt(t,0.12)'");
  }

  if (cut.exitFade) {
    const fadeStart = Math.max(0, cut.durationSec - 0.45);
    vf.push(`fade=t=out:st=${fadeStart.toFixed(3)}:d=0.45`);
  }

  if (style === "kinetic-hook" && cut.index === 0) {
    // Cinematic blur-reveal behind opening mixed-weight editorial hook
    vf.push("gblur=sigma=7:enable='lt(t,0.45)'");
    vf.push("eq=brightness=-0.08:enable='lt(t,1.55)'");
  }

  vf.push(COLOR_LOOK_FILTERS[look]);
  vf.push("format=yuv420p", "setsar=1");

  return vf.join(",");
}

/**
 * Editorial Polaroid / Lookbook Collage filter chain:
 * blurred ambient backdrop + crisp cream-framed vertical card zooming on every beat.
 */
export function buildPolaroidCutFilterChain(
  cut: PlannedCut,
  look: ColorLook
): string {
  const N = cut.frames;
  const PW = 640;
  const PH = 960;
  const ZW = 560;
  const ZH = 840;

  let zExpr = `${cut.baseZoom}`;
  if (cut.motion === "push" || cut.motion === "punch") {
    zExpr += `+0.10*on/${N}`;
  } else {
    zExpr += `+0.09*(1-on/${N})`;
  }

  const prep: string[] = [];
  if (cut.isHdr) {
    prep.push(
      "zscale=t=linear:npl=203,format=gbrpf32le,zscale=p=bt709,tonemap=mobius:desat=0,zscale=t=bt709:m=bt709:r=tv,format=yuv420p"
    );
  }
  if (cut.isImage) {
    prep.push(`fps=${FPS}`);
  } else {
    prep.push(`setpts=(PTS-STARTPTS)/${cut.speed}`);
    prep.push(`fps=${FPS}`);
    prep.push(`tpad=stop_mode=clone:stop=${N}`);
  }

  const entryFx =
    cut.entryFx === "flash"
      ? ",fade=t=in:st=0:d=0.10:color=white"
      : cut.entryFx === "rgb"
        ? ",rgbashift=rh=-10:bh=10:enable='lt(t,0.12)'"
        : "";
  const exitFx = cut.exitFade
    ? `,fade=t=out:st=${Math.max(0, cut.durationSec - 0.4).toFixed(3)}:d=0.4`
    : "";

  return [
    `${prep.join(",")},split=2[s1][s2]`,
    `[s1]scale=135:240:force_original_aspect_ratio=increase:flags=bilinear,crop=135:240,gblur=sigma=8,scale=1080:1920:flags=bilinear,eq=brightness=-0.22:saturation=0.85[bg]`,
    `[s2]scale=${PW}:${PH}:force_original_aspect_ratio=increase:flags=bilinear,crop=${PW}:${PH},zoompan=z='${zExpr}':x='(iw-iw/zoom)*0.5':y='(ih-ih/zoom)*0.5':d=1:s=${ZW}x${ZH}:fps=${FPS},scale=840:1260:flags=bilinear,${COLOR_LOOK_FILTERS[look]},pad=864:1284:12:12:#F5F3EE${entryFx}[card]`,
    `[bg][card]overlay=108:230${exitFx},format=yuv420p,setsar=1`,
  ].join(";");
}

/**
 * Builds one panel for split-triptych (1080x636) or split-duo (1080x957).
 */
export function buildPanelFilterChain(
  cut: PlannedCut,
  look: ColorLook,
  panelHeight: number,
  addBottomDivider: boolean
): string {
  const N = cut.frames;
  const safeHeight = Math.max(2, Math.round(panelHeight) & ~1);
  const PW = 864;
  const PH = Math.max(2, Math.round((safeHeight / 1080) * PW) & ~1);
  const ZW = 720;
  const ZH = Math.max(2, Math.round((safeHeight / 1080) * ZW) & ~1);

  let zExpr = `${cut.baseZoom}`;
  if (cut.motion === "push") {
    zExpr += `+0.08*on/${N}`;
  } else if (cut.motion === "pull") {
    zExpr += `+0.08*(1-on/${N})`;
  } else {
    zExpr += `+0.06`;
  }

  let xExpr = `(iw-iw/zoom)*0.5`;
  const yExpr = `(ih-ih/zoom)*0.5`;
  if (cut.motion === "drift_left") {
    xExpr = `(iw-iw/zoom)*min(max(0.7-0.4*(on/${N}),0),1)`;
  } else if (cut.motion === "drift_right") {
    xExpr = `(iw-iw/zoom)*min(max(0.3+0.4*(on/${N}),0),1)`;
  }

  const vf: string[] = [];
  if (cut.isHdr) {
    vf.push(
      "zscale=t=linear:npl=203,format=gbrpf32le,zscale=p=bt709,tonemap=mobius:desat=0,zscale=t=bt709:m=bt709:r=tv,format=yuv420p"
    );
  }
  if (cut.isImage) {
    vf.push(`fps=${FPS}`);
  } else {
    vf.push(`setpts=(PTS-STARTPTS)/${cut.speed}`);
    vf.push(`fps=${FPS}`);
    vf.push(`tpad=stop_mode=clone:stop=${N}`);
  }
  vf.push(`scale=${PW}:${PH}:force_original_aspect_ratio=increase:flags=bilinear`);
  vf.push(`crop=${PW}:${PH}`);
  vf.push(
    `zoompan=z='${zExpr}':x='${xExpr}':y='${yExpr}':d=1:s=${ZW}x${ZH}:fps=${FPS}`
  );
  vf.push(`scale=1080:${panelHeight}:flags=bilinear`);
  vf.push(COLOR_LOOK_FILTERS[look]);

  if (addBottomDivider) {
    vf.push(`pad=1080:${panelHeight + 6}:0:0:black`);
  }

  vf.push("format=yuv420p", "setsar=1");
  return vf.join(",");
}

export function buildTriptychPanelFilterChain(
  cut: PlannedCut,
  look: ColorLook,
  addBottomDivider: boolean
): string {
  return buildPanelFilterChain(cut, look, 636, addBottomDivider);
}

async function runFfmpegCmd(args: string[], cwd: string): Promise<void> {
  const ffmpegBin = process.env.FFMPEG_PATH || "ffmpeg";
  await new Promise<void>((resolve, reject) => {
    const child = spawn(ffmpegBin, args, { cwd });
    let stderrBuf = "";

    child.stderr.on("data", (chunk) => {
      stderrBuf += chunk.toString();
      if (stderrBuf.length > 3500) {
        stderrBuf = stderrBuf.slice(-3500);
      }
    });

    child.on("error", (err) => {
      reject(new Error(`Failed to spawn ffmpeg: ${err.message}`));
    });

    child.on("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`ffmpeg exited with code ${code}: ${stderrBuf.trim()}`));
    });
  });
}

export async function probeMediaFile(filePath: string): Promise<ProbeMetadata> {
  const ffprobeBin = process.env.FFPROBE_PATH || "ffprobe";

  return new Promise((resolve) => {
    const child = spawn(ffprobeBin, [
      "-v",
      "quiet",
      "-print_format",
      "json",
      "-show_format",
      "-show_streams",
      filePath,
    ]);

    let stdout = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString();
    });

    child.on("error", () => {
      resolve({
        durationSec: null,
        width: null,
        height: null,
        fps: 30,
        isHdr: false,
        hasAudio: false,
      });
    });

    child.on("close", (code) => {
      if (code !== 0 || !stdout) {
        resolve({
          durationSec: null,
          width: null,
          height: null,
          fps: 30,
          isHdr: false,
          hasAudio: false,
        });
        return;
      }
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
        const videoStream = parsed.streams?.find((s) => s.codec_type === "video");
        const hasAudio = Boolean(
          parsed.streams?.some((s) => s.codec_type === "audio")
        );
        const dur = parsed.format?.duration ? Number(parsed.format.duration) : null;
        const rateStr =
          videoStream?.avg_frame_rate || videoStream?.r_frame_rate || "30/1";
        let fps = 30;
        if (rateStr.includes("/")) {
          const [n, d] = rateStr.split("/").map(Number);
          if (n > 0 && d > 0) fps = n / d;
        } else if (Number(rateStr) > 0) {
          fps = Number(rateStr);
        }

        const isHdr =
          videoStream?.color_transfer === "smpte2084" ||
          videoStream?.color_transfer === "arib-std-b67";

        resolve({
          durationSec: dur && Number.isFinite(dur) ? dur : null,
          width: videoStream?.width ?? null,
          height: videoStream?.height ?? null,
          fps: Number.isFinite(fps) ? fps : 30,
          isHdr,
          hasAudio,
        });
      } catch {
        resolve({
          durationSec: null,
          width: null,
          height: null,
          fps: 30,
          isHdr: false,
          hasAudio: false,
        });
      }
    });
  });
}

export async function renderReelWithFfmpeg(params: {
  workDir: string;
  clipPaths: string[];
  audioPath?: string | null;
  script: ReelScript;
  businessName: string;
  primaryColor: string;
  secondaryColor: string;
  accentColor: string;
  outputPath: string;
  style?: MotionStyle | "auto";
  seed?: number;
  onProgress?: (percent: number) => Promise<void> | void;
}): Promise<{
  durationSec: number;
  style: MotionStyle;
  look: ColorLook;
  seed: number;
  cutCount: number;
  spikeSynced: boolean;
}> {
  const probes = await Promise.all(params.clipPaths.map((p) => probeMediaFile(p)));

  const sourceClips: SourceClipInfo[] = params.clipPaths.map((filePath, idx) => {
    const isImage =
      /\.(jpe?g|png|webp|avif|bmp)$/i.test(filePath) ||
      (!probes[idx].durationSec && Boolean(probes[idx].width));
    return {
      filePath: path.basename(filePath),
      durationSec: isImage
        ? 5
        : probes[idx].durationSec && probes[idx].durationSec > 0
          ? probes[idx].durationSec
          : 4,
      width: probes[idx].width,
      height: probes[idx].height,
      fps: isImage ? FPS : probes[idx].fps,
      isHdr: isImage ? false : probes[idx].isHdr,
      isImage,
    };
  });

  const totalAvailableSec = sourceClips.reduce((s, c) => s + c.durationSec, 0);
  const scriptDur = params.script.scenes.reduce((s, sc) => s + sc.durationSec, 0);
  const targetDurationSec = Math.max(
    6,
    Math.min(20, Math.max(scriptDur + 3, Math.min(16, totalAvailableSec)))
  );

  // Step A: Analyze licensed music spikes, phase-locked beat grid & BPM (and lyrics/speech via Whisper API)
  let detectedBpm: number | undefined;
  let detectedSpikes: number[] | undefined;
  let detectedBeatGrid: number[] | undefined;
  let timedWords: TimedWord[] = [];

  if (params.audioPath) {
    const [audioAnalysis, words] = await Promise.all([
      analyzeAudioSpikes(params.audioPath, targetDurationSec),
      extractTimedWordsViaApi({
        mediaPath: params.audioPath,
        workDir: params.workDir,
        maxSeconds: targetDurationSec,
      }),
    ]);
    detectedBpm = audioAnalysis.bpm;
    detectedSpikes = audioAnalysis.spikesSec;
    detectedBeatGrid = audioAnalysis.beatGridSec;
    timedWords = words;
  }

  // Fallback to video clip speech detection if audio had no lyrics (or no music track)
  if (timedWords.length === 0) {
    const speechIdx = probes.findIndex((p) => p.hasAudio);
    if (speechIdx >= 0) {
      timedWords = await extractTimedWordsViaApi({
        mediaPath: params.clipPaths[speechIdx],
        workDir: params.workDir,
        maxSeconds: targetDurationSec,
      });
    }
  }

  const plan = planMotionReel({
    clips: sourceClips,
    targetDurationSec,
    seed: params.seed,
    style: params.style ?? "auto",
    bpm: detectedBpm,
    spikesSec: detectedSpikes,
    beatGridSec: detectedBeatGrid,
  });

  if (params.onProgress) {
    await params.onProgress(12);
  }

  const assFilename = "captions.ass";
  const assContent = buildAssSubtitleContent({
    script: params.script,
    totalDurationSec: plan.totalDurationSec,
    businessName: params.businessName,
    primaryColor: params.primaryColor,
    secondaryColor: params.secondaryColor,
    accentColor: params.accentColor,
    style: plan.style,
    timedWords,
    cutTimingsSec: plan.cutTimingsSec,
  });
  await fs.writeFile(path.join(params.workDir, assFilename), assContent, "utf8");

  const relativeAudio = params.audioPath ? path.basename(params.audioPath) : null;
  const relativeOutput = path.basename(params.outputPath);

  if (plan.style === "split-triptych" || plan.style === "split-duo") {
    const panelFiles: string[] = new Array(plan.cuts.length);
    let completedPanels = 0;
    let nextPanel = 0;
    const rawCutWorkers = Number.parseInt(
      process.env.FFMPEG_CUT_WORKERS || "1",
      10
    );
    const maxCutWorkers = Number.isFinite(rawCutWorkers)
      ? Math.max(1, Math.min(2, rawCutWorkers))
      : 1;
    const workers = Math.min(maxCutWorkers, plan.cuts.length);

    await Promise.all(
      Array.from({ length: workers }, async () => {
        while (nextPanel < plan.cuts.length) {
          const current = nextPanel;
          nextPanel += 1;
          const cut = plan.cuts[current];
          const panelFile = `panel-${current}.mp4`;
          const span = cut.durationSec * cut.speed + 0.35;
          const hasDivider = current < plan.cuts.length - 1;
          // Ensure every panel has even height for H.264 (triptych: 642+642+636=1920, duo: 962+958=1920)
          const panelHeight =
            plan.style === "split-triptych"
              ? 636
              : hasDivider
                ? 956
                : 958;
          const vf = buildPanelFilterChain(
            cut,
            plan.look,
            panelHeight,
            hasDivider
          );

          const inputArgs = cut.isImage
            ? ["-loop", "1", "-t", cut.durationSec.toFixed(3), "-i", cut.filePath]
            : ["-ss", cut.inSec.toFixed(3), "-t", span.toFixed(3), "-i", cut.filePath];

          await runFfmpegCmd(
            [
              "-y",
              "-v",
              "error",
              ...inputArgs,
              "-an",
              "-threads",
              "2",
              "-vf",
              vf,
              "-frames:v",
              String(cut.frames),
              "-c:v",
              "libx264",
              "-preset",
              "veryfast",
              "-crf",
              "21",
              "-pix_fmt",
              "yuv420p",
              "-r",
              String(FPS),
              panelFile,
            ],
            params.workDir
          );

          panelFiles[current] = panelFile;
          completedPanels += 1;
          if (params.onProgress) {
            await params.onProgress(
              Math.min(78, 12 + Math.round((completedPanels / plan.cuts.length) * 64))
            );
          }
        }
      })
    );

    const stackArgs = ["-y", "-v", "error"];
    for (const pFile of panelFiles) {
      stackArgs.push("-i", pFile);
    }
    if (relativeAudio) {
      stackArgs.push("-stream_loop", "-1", "-i", relativeAudio);
    }

    const inputsExpr = panelFiles.map((_, idx) => `[${idx}:v]`).join("");
    stackArgs.push(
      "-threads",
      "2",
      "-filter_complex",
      `${inputsExpr}vstack=inputs=${panelFiles.length}[vstacked];[vstacked]ass=${assFilename}[vout]`,
      "-map",
      "[vout]"
    );

    if (relativeAudio) {
      stackArgs.push(
        "-map",
        `${panelFiles.length}:a:0`,
        "-af",
        `afade=t=out:st=${Math.max(0, plan.totalDurationSec - 1.2).toFixed(2)}:d=1.2`,
        "-c:a",
        "aac",
        "-b:a",
        "160k",
        "-shortest"
      );
    } else {
      stackArgs.push("-an");
    }

    stackArgs.push(
      "-c:v",
      "libx264",
      "-preset",
      "veryfast",
      "-crf",
      "22",
      "-movflags",
      "+faststart",
      "-t",
      plan.totalDurationSec.toFixed(3),
      relativeOutput
    );

    await runFfmpegCmd(stackArgs, params.workDir);

    if (params.onProgress) {
      await params.onProgress(96);
    }

    return {
      durationSec: plan.totalDurationSec,
      style: plan.style,
      look: plan.look,
      seed: plan.seed,
      cutCount: plan.cuts.length,
      spikeSynced: plan.spikeSynced,
    };
  }

  // Standard sequential cut rendering with configurable FFmpeg cut concurrency (default 1 for low-RAM hosts)
  const segPaths: string[] = new Array(plan.cuts.length);
  let completedCuts = 0;
  let nextIdx = 0;

  const rawCutWorkers = Number.parseInt(
    process.env.FFMPEG_CUT_WORKERS || "1",
    10
  );
  const maxCutWorkers = Number.isFinite(rawCutWorkers)
    ? Math.max(1, Math.min(2, rawCutWorkers))
    : 1;
  const workerCount = Math.min(maxCutWorkers, plan.cuts.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIdx < plan.cuts.length) {
        const current = nextIdx;
        nextIdx += 1;
        const cut = plan.cuts[current];
        const segFile = `seg-${current}.mp4`;
        const span = cut.durationSec * cut.speed + 0.35;
        const vf =
          plan.style === "polaroid-collage"
            ? buildPolaroidCutFilterChain(cut, plan.look)
            : buildCutFilterChain(cut, plan.look, plan.style);

        const inputArgs = cut.isImage
          ? ["-loop", "1", "-t", cut.durationSec.toFixed(3), "-i", cut.filePath]
          : ["-ss", cut.inSec.toFixed(3), "-t", span.toFixed(3), "-i", cut.filePath];

        await runFfmpegCmd(
          [
            "-y",
            "-v",
            "error",
            ...inputArgs,
            "-an",
            "-threads",
            "2",
            ...(plan.style === "polaroid-collage"
              ? ["-filter_complex", vf]
              : ["-vf", vf]),
            "-frames:v",
            String(cut.frames),
            "-c:v",
            "libx264",
            "-preset",
            "veryfast",
            "-crf",
            "21",
            "-g",
            String(FPS),
            "-pix_fmt",
            "yuv420p",
            "-r",
            String(FPS),
            segFile,
          ],
          params.workDir
        );

        segPaths[current] = segFile;
        completedCuts += 1;
        if (params.onProgress) {
          const pct = Math.min(
            82,
            12 + Math.round((completedCuts / plan.cuts.length) * 70)
          );
          await params.onProgress(pct);
        }
      }
    })
  );

  const concatList = segPaths.map((f) => `file '${f}'`).join("\n") + "\n";
  await fs.writeFile(path.join(params.workDir, "concat.txt"), concatList, "utf8");

  const finalArgs = [
    "-y",
    "-v",
    "error",
    "-f",
    "concat",
    "-safe",
    "0",
    "-i",
    "concat.txt",
  ];

  if (relativeAudio) {
    finalArgs.push("-stream_loop", "-1", "-i", relativeAudio);
  }

  finalArgs.push("-threads", "2", "-vf", `ass=${assFilename}`);
  finalArgs.push("-map", "0:v:0");

  if (relativeAudio) {
    finalArgs.push(
      "-map",
      "1:a:0",
      "-af",
      `afade=t=out:st=${Math.max(0, plan.totalDurationSec - 1.2).toFixed(2)}:d=1.2`,
      "-c:a",
      "aac",
      "-b:a",
      "160k",
      "-shortest"
    );
  } else {
    finalArgs.push("-an");
  }

  finalArgs.push(
    "-c:v",
    "libx264",
    "-preset",
    "veryfast",
    "-crf",
    "22",
    "-movflags",
    "+faststart",
    "-t",
    plan.totalDurationSec.toFixed(3),
    relativeOutput
  );

  await runFfmpegCmd(finalArgs, params.workDir);

  if (params.onProgress) {
    await params.onProgress(96);
  }

  return {
    durationSec: plan.totalDurationSec,
    style: plan.style,
    look: plan.look,
    seed: plan.seed,
    cutCount: plan.cuts.length,
    spikeSynced: plan.spikeSynced,
  };
}
