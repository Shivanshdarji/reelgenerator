import type { Recipe } from "./recipe-schema";
import type { CreatorReelScript } from "./types";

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

export function sanitizeAssText(text: string): string {
  return text
    .replace(/\r?\n/g, "\\N")
    .replace(/[{}]/g, "")
    .trim();
}

export function formatAssTime(sec: number): string {
  const clamped = Math.max(0, sec);
  const h = Math.floor(clamped / 3600);
  const m = Math.floor((clamped % 3600) / 60);
  const s = Math.floor(clamped % 60);
  const cs = Math.round((clamped - Math.floor(clamped)) * 100) % 100;
  return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}.${String(cs).padStart(2, "0")}`;
}

function relativeLuminance(hex: string): number {
  const clean = hex.replace("#", "");
  const [r, g, b] = [0, 2, 4].map((offset) => {
    const c = parseInt(clean.slice(offset, offset + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export function computeContrastRatio(hexA: string, hexB: string): number {
  const l1 = relativeLuminance(hexA);
  const l2 = relativeLuminance(hexB);
  const bright = Math.max(l1, l2);
  const dark = Math.min(l1, l2);
  return Number(((bright + 0.05) / (dark + 0.05)).toFixed(2));
}

export function buildRecipeAssSubtitles(params: {
  recipe: Recipe;
  script: CreatorReelScript;
  totalDurationSec: number;
  timedWords?: Array<{ text: string; startSec: number; endSec: number }>;
}): string {
  const { recipe, script, totalDurationSec, timedWords } = params;
  const cs = recipe.caption_style;

  if (cs.preset === "none") {
    return "";
  }

  // Enforce text contrast against dark outline/backdrop
  const primaryHex =
    computeContrastRatio(cs.primary_hex, "#000000") >= cs.min_contrast_ratio
      ? cs.primary_hex
      : "#FFFFFF";
  const primaryAss = hexToAssColor(primaryHex, "00");
  const accentAss = hexToAssColor(cs.accent_hex, "00");
  const outlineAss = hexToAssColor("#09090B", "00");
  const pillBackAss = hexToAssColor("#09090B", "55");

  const header = `[Script Info]
ScriptType: v4.00+
PlayResX: ${recipe.resolution.width}
PlayResY: ${recipe.resolution.height}
WrapStyle: 2
ScaledBorderAndShadow: yes

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Hook,${cs.font_family},${Math.min(110, cs.font_size + 10)},${primaryAss},${accentAss},${outlineAss},${pillBackAss},-1,0,0,0,100,100,0,0,3,${cs.outline_px},${cs.shadow_px},8,${cs.safe_zone.left_px},${cs.safe_zone.right_px},${cs.safe_zone.top_px},1
Style: Body,${cs.font_family},${cs.font_size},${primaryAss},${accentAss},${outlineAss},${pillBackAss},-1,0,0,0,100,100,0,0,1,${cs.outline_px},${cs.shadow_px},2,${cs.safe_zone.left_px},${cs.safe_zone.right_px},${cs.safe_zone.bottom_px},1
Style: CTA,${cs.font_family},${Math.max(38, cs.font_size - 8)},${accentAss},${primaryAss},${outlineAss},${pillBackAss},-1,0,0,0,100,100,0,0,3,${cs.outline_px},${cs.shadow_px},2,${cs.safe_zone.left_px},${cs.safe_zone.right_px},${cs.safe_zone.bottom_px},1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text`;

  const events: string[] = [];
  const hookEnd = Math.min(2.4, totalDurationSec * 0.28);

  if (script.hook.trim()) {
    const popTag = cs.preset === "pop-in" || cs.preset === "karaoke-pop"
      ? "{\\fscx85\\fscy85\\t(0,140,\\fscx100\\fscy100)}"
      : "";
    events.push(
      `Dialogue: 2,${formatAssTime(0.08)},${formatAssTime(hookEnd)},Hook,,0,0,0,,${popTag}${sanitizeAssText(script.hook)}`
    );
  }

  const ctaStart = Math.max(hookEnd + 0.4, totalDurationSec - 2.2);
  const bodyStart = hookEnd + 0.12;
  const bodyEnd = Math.max(bodyStart + 0.5, ctaStart - 0.15);

  if (timedWords && timedWords.length > 0 && cs.preset === "karaoke-pop") {
    const chunkSize = 3;
    for (let i = 0; i < timedWords.length; i += chunkSize) {
      const group = timedWords.slice(i, i + chunkSize);
      const start = Math.max(bodyStart, group[0].startSec);
      const end = Math.min(bodyEnd, group[group.length - 1].endSec);
      if (end <= start + 0.1) continue;

      const text = group
        .map((w) => {
          const centis = Math.max(5, Math.round((w.endSec - w.startSec) * 100));
          return `{\\k${centis}}${sanitizeAssText(w.text)}`;
        })
        .join(" ");
      events.push(
        `Dialogue: 1,${formatAssTime(start)},${formatAssTime(end)},Body,,0,0,0,,${text}`
      );
    }
  } else if (script.scenes.length > 0) {
    const slice = (bodyEnd - bodyStart) / script.scenes.length;
    script.scenes.forEach((sc, idx) => {
      const s = bodyStart + idx * slice;
      const e = Math.min(bodyEnd, s + slice - 0.08);
      if (e > s + 0.25 && sc.onScreenText.trim()) {
        events.push(
          `Dialogue: 1,${formatAssTime(s)},${formatAssTime(e)},Body,,0,0,0,,${sanitizeAssText(sc.onScreenText)}`
        );
      }
    });
  }

  if (script.cta.trim() && totalDurationSec > ctaStart + 0.3) {
    events.push(
      `Dialogue: 2,${formatAssTime(ctaStart)},${formatAssTime(totalDurationSec - 0.1)},CTA,,0,0,0,,${sanitizeAssText(script.cta)}`
    );
  }

  return `${header}\n${events.join("\n")}\n`;
}
