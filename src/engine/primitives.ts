import type { Recipe } from "./recipe-schema";

export interface PrimitiveContext {
  width: number;
  height: number;
  fps: number;
  durationSec: number;
  focusX?: number;
  focusY?: number;
}

export type FilterPrimitiveFn = (
  params: Record<string, number | string | boolean>,
  ctx: PrimitiveContext
) => string;

/**
 * Punch-in zoom using scale(eval=frame) + crop (no jittery zoompan on video).
 */
export const punchZoomPrimitive: FilterPrimitiveFn = (params, ctx) => {
  const startScale = Number(params.start_scale ?? 1.0);
  const endScale = Number(params.end_scale ?? 1.18);
  const dur = Math.max(0.2, ctx.durationSec);
  const delta = (endScale - startScale).toFixed(4);
  const fx = (ctx.focusX ?? 0.5).toFixed(3);
  const fy = (ctx.focusY ?? 0.5).toFixed(3);
  // Ease-out velocity curve: fast snap at the beat start, smooth settle
  const progress = `min(1,t/${dur.toFixed(3)})`;
  const eased = `(1-pow(1-${progress},2))`;

  return `scale=w='trunc(iw*(${startScale.toFixed(3)}+${delta}*${eased})/2)*2':h='trunc(ih*(${startScale.toFixed(3)}+${delta}*${eased})/2)*2':eval=frame:flags=bilinear,crop=${ctx.width}:${ctx.height}:(iw-${ctx.width})*${fx}:(ih-${ctx.height})*${fy}`;
};

/**
 * Punch-out pull using scale(eval=frame) + crop (alternates with punch_zoom).
 */
export const punchPullPrimitive: FilterPrimitiveFn = (params, ctx) => {
  const startScale = Number(params.start_scale ?? 1.18);
  const endScale = Number(params.end_scale ?? 1.0);
  const dur = Math.max(0.2, ctx.durationSec);
  const delta = (endScale - startScale).toFixed(4);
  const fx = (ctx.focusX ?? 0.5).toFixed(3);
  const fy = (ctx.focusY ?? 0.5).toFixed(3);
  const progress = `min(1,t/${dur.toFixed(3)})`;
  const eased = `(1-pow(1-${progress},2))`;

  return `scale=w='trunc(iw*(${startScale.toFixed(3)}+${delta}*${eased})/2)*2':h='trunc(ih*(${startScale.toFixed(3)}+${delta}*${eased})/2)*2':eval=frame:flags=bilinear,crop=${ctx.width}:${ctx.height}:(iw-${ctx.width})*${fx}:(ih-${ctx.height})*${fy}`;
};

/**
 * Directional camera pan (left/right/up/down) over upscaled frame.
 */
export const driftPanPrimitive: FilterPrimitiveFn = (params, ctx) => {
  const dir = String(params.direction ?? "left");
  const dur = Math.max(0.2, ctx.durationSec);
  const sw = Math.round(ctx.width * 1.12);
  const sh = Math.round(ctx.height * 1.12);
  const dx = sw - ctx.width;
  const dy = sh - ctx.height;
  const p = `min(1,t/${dur.toFixed(3)})`;

  let xExpr = `${Math.round(dx / 2)}`;
  let yExpr = `${Math.round(dy / 2)}`;
  if (dir === "left") xExpr = `${dx}*(1-${p})`;
  else if (dir === "right") xExpr = `${dx}*${p}`;
  else if (dir === "up") yExpr = `${dy}*(1-${p})`;
  else if (dir === "down") yExpr = `${dy}*${p}`;

  return `scale=${sw}:${sh}:flags=bilinear,crop=${ctx.width}:${ctx.height}:'${xExpr}':'${yExpr}'`;
};

/**
 * Smooth fade-in (and optional fade-out) for atmospheric transitions.
 */
export const softFadePrimitive: FilterPrimitiveFn = (params, ctx) => {
  const fadeIn = Math.min(ctx.durationSec * 0.45, Math.max(0.06, Number(params.fade_in_sec ?? 0.14)));
  const fadeOut = Number(params.fade_out_sec ?? 0);
  const base = `fade=t=in:st=0:d=${fadeIn.toFixed(3)}`;
  if (fadeOut > 0.05 && ctx.durationSec > fadeOut + fadeIn + 0.1) {
    const outSt = (ctx.durationSec - fadeOut).toFixed(3);
    return `${base},fade=t=out:st=${outSt}:d=${fadeOut.toFixed(3)}`;
  }
  return base;
};

/**
 * Camera shake / whip impact using scale(eval=frame) + time-oscillating crop.
 */
export const whipShakePrimitive: FilterPrimitiveFn = (params, ctx) => {
  const amp = Math.min(36, Math.max(4, Number(params.amplitude_px ?? 14)));
  const dur = Math.min(ctx.durationSec, Math.max(0.1, Number(params.duration_sec ?? 0.28)));
  const pad = Math.ceil(amp * 2.5);
  const sw = ctx.width + pad * 2;
  const sh = ctx.height + pad * 2;

  return `scale=${sw}:${sh}:flags=bilinear,crop=${ctx.width}:${ctx.height}:'${pad}+if(lt(t,${dur.toFixed(3)}),${amp}*sin(t*58)*(1-t/${dur.toFixed(3)}),0)':'${pad}+if(lt(t,${dur.toFixed(3)}),${Math.round(amp * 0.7)}*cos(t*46)*(1-t/${dur.toFixed(3)}),0)'`;
};

/**
 * White flash impact via eq brightness envelope.
 */
export const flashCutPrimitive: FilterPrimitiveFn = (params, ctx) => {
  const dur = Math.min(ctx.durationSec, Math.max(0.08, Number(params.duration_sec ?? 0.15)));
  const intensity = Math.min(0.95, Math.max(0.25, Number(params.intensity ?? 0.8)));
  return `eq=brightness='if(lt(t,${dur.toFixed(3)}),${intensity.toFixed(2)}*pow(1-t/${dur.toFixed(3)},2),0)':eval=frame`;
};

/**
 * Chromatic aberration / RGB glitch burst.
 */
export const glitchRgbPrimitive: FilterPrimitiveFn = (params, ctx) => {
  const dur = Math.min(ctx.durationSec, Math.max(0.08, Number(params.duration_sec ?? 0.22)));
  const shift = Math.min(18, Math.max(3, Math.round(Number(params.shift_px ?? 7))));
  return `rgbashift=rh=-${shift}:bh=${shift}:enable='between(t,0,${dur.toFixed(3)})'`;
};

/**
 * Ken Burns zoom for upscaled STILL PHOTOS only (never jittery video zoompan).
 */
export const kenBurnsPhotoPrimitive: FilterPrimitiveFn = (params, ctx) => {
  const zoomEnd = Math.min(1.25, Math.max(1.04, Number(params.zoom_end ?? 1.12)));
  const frames = Math.max(15, Math.round(ctx.durationSec * ctx.fps));
  const step = ((zoomEnd - 1.0) / frames).toFixed(5);
  const fx = (ctx.focusX ?? 0.5).toFixed(3);
  const fy = (ctx.focusY ?? 0.5).toFixed(3);
  const sw = Math.round(ctx.width * 1.5);
  const sh = Math.round(ctx.height * 1.5);

  return `scale=${sw}:${sh}:flags=lanczos,zoompan=z='min(${zoomEnd.toFixed(3)},1+${step}*in)':x='(iw-iw/zoom)*${fx}':y='(ih-ih/zoom)*${fy}':d=${frames}:s=${ctx.width}x${ctx.height}:fps=${ctx.fps}`;
};

export const vignettePrimitive: FilterPrimitiveFn = () => {
  return "vignette=PI/5";
};

export const filmGrainPrimitive: FilterPrimitiveFn = (params) => {
  const strength = Math.min(18, Math.max(1, Math.round(Number(params.strength ?? 4))));
  return `noise=alls=${strength}:allf=t`;
};

/**
 * Cropped Picture-in-Picture inset over blurred/darkened background that snaps to full 1080x1920.
 */
export const pipExpandPrimitive: FilterPrimitiveFn = (_params, ctx) => {
  const dur = Math.max(0.3, ctx.durationSec);
  const expandAt = Math.min(dur * 0.55, 0.42).toFixed(3);
  const insetW = Math.round(ctx.width * 0.68 / 2) * 2;
  const insetH = Math.round(ctx.height * 0.58 / 2) * 2;
  const xPos = Math.round((ctx.width - insetW) / 2);
  const yPos = Math.round((ctx.height - insetH) / 2);

  return `split=2[pip_bg][pip_fg];[pip_bg]boxblur=16:2,eq=brightness=-0.22:saturation=0.7[bg_blur];[pip_fg]scale=${insetW}:${insetH}:force_original_aspect_ratio=increase,crop=${insetW}:${insetH},drawbox=x=0:y=0:w=iw:h=ih:color=white@0.85:t=4[fg_card];[bg_blur][fg_card]overlay=${xPos}:${yPos}:enable='lt(t,${expandAt})'[pip_step];[pip_step]null`;
};

/**
 * Cinematic letterbox bars on entry that snap open to full 9:16 on the beat.
 */
export const letterboxSnapPrimitive: FilterPrimitiveFn = (_params, ctx) => {
  const openAt = Math.min(ctx.durationSec * 0.5, 0.38).toFixed(3);
  const barH = Math.round(ctx.height * 0.14);
  return `drawbox=x=0:y=0:w=iw:h=${barH}:color=black@0.95:t=fill:enable='lt(t,${openAt})',drawbox=x=0:y=ih-${barH}:w=iw:h=${barH}:color=black@0.95:t=fill:enable='lt(t,${openAt})'`;
};

/**
 * Directional horizontal whip-blur burst on cut entry (0.12-0.16s).
 */
export const motionBlurHitPrimitive: FilterPrimitiveFn = (params, ctx) => {
  const dur = Math.min(ctx.durationSec, Math.max(0.08, Number(params.duration_sec ?? 0.14)));
  const radius = Math.min(32, Math.max(6, Math.round(Number(params.radius ?? 18))));
  return `avgblur=sizeX=${radius}:sizeY=2:enable='between(t,0,${dur.toFixed(3)})'`;
};

/**
 * Ghost / afterimage motion trail (like CapCut / After Effects echo).
 */
export const echoTrailPrimitive: FilterPrimitiveFn = (params, ctx) => {
  const dur = Math.min(ctx.durationSec, Math.max(0.15, Number(params.duration_sec ?? 0.45)));
  const decay = Math.min(0.94, Math.max(0.65, Number(params.decay ?? 0.85)));
  return `lagfun=decay=${decay.toFixed(2)}:planes=7:enable='between(t,0,${dur.toFixed(3)})'`;
};

/**
 * Rhythmic beat contrast & saturation pulse on cut entry.
 */
export const beatPumpPrimitive: FilterPrimitiveFn = (params, ctx) => {
  const dur = Math.min(ctx.durationSec, Math.max(0.1, Number(params.duration_sec ?? 0.2)));
  const satBoost = Math.min(0.6, Math.max(0.15, Number(params.sat_boost ?? 0.42)));
  const conBoost = Math.min(0.25, Math.max(0.05, Number(params.contrast_boost ?? 0.14)));
  return `eq=saturation='1+${satBoost.toFixed(2)}*if(lt(t,${dur.toFixed(3)}),1-t/${dur.toFixed(3)},0)':contrast='1+${conBoost.toFixed(2)}*if(lt(t,${dur.toFixed(3)}),1-t/${dur.toFixed(3)},0)':eval=frame`;
};

export const PRIMITIVE_REGISTRY: Record<string, FilterPrimitiveFn> = {
  punch_zoom: punchZoomPrimitive,
  punch_pull: punchPullPrimitive,
  drift_pan: driftPanPrimitive,
  soft_fade: softFadePrimitive,
  pip_expand: pipExpandPrimitive,
  letterbox_snap: letterboxSnapPrimitive,
  motion_blur_hit: motionBlurHitPrimitive,
  echo_trail: echoTrailPrimitive,
  beat_pump: beatPumpPrimitive,
  whip_shake: whipShakePrimitive,
  flash_cut: flashCutPrimitive,
  glitch_rgb: glitchRgbPrimitive,
  ken_burns: kenBurnsPhotoPrimitive,
  vignette: vignettePrimitive,
  film_grain: filmGrainPrimitive,
  none: () => "",
};

/**
 * Speed ramp builder: splits a clip into normalized time segments with distinct setpts factors.
 */
export function buildSpeedRampFilterChain(params: {
  inputLabel: string;
  outputLabel: string;
  clipDurationSec: number;
  segments: Array<{ ratio: number; speed: number }>;
  fps: number;
}): string {
  if (params.segments.length <= 1) {
    const spd = params.segments[0]?.speed ?? 1.0;
    return `[${params.inputLabel}]setpts=PTS/${spd.toFixed(3)},fps=${params.fps}[${params.outputLabel}]`;
  }

  // A filter label can be consumed once, so give every ramp piece its own copy of the input
  const copies = params.segments.map((_, i) => `[${params.inputLabel}_c${i}]`);
  const lines: string[] = [`[${params.inputLabel}]split=${copies.length}${copies.join("")}`];
  const segLabels: string[] = [];
  let cursor = 0;

  for (let i = 0; i < params.segments.length; i++) {
    const seg = params.segments[i];
    const start = cursor;
    const end =
      i === params.segments.length - 1
        ? params.clipDurationSec
        : Math.min(params.clipDurationSec, cursor + params.clipDurationSec * seg.ratio);
    cursor = end;

    const lbl = `${params.inputLabel}_sr${i}`;
    segLabels.push(`[${lbl}]`);
    lines.push(
      `${copies[i]}trim=start=${start.toFixed(3)}:end=${end.toFixed(3)},setpts=(PTS-STARTPTS)/${seg.speed.toFixed(3)},fps=${params.fps}[${lbl}]`
    );
  }

  lines.push(
    `${segLabels.join("")}concat=n=${segLabels.length}:v=1:a=0[${params.outputLabel}]`
  );
  return lines.join(";");
}

/**
 * Builds chained atempo filters for speeds outside [0.5, 2.0].
 */
export function buildAtempoChain(speed: number): string {
  const parts: string[] = [];
  let rem = Math.max(0.25, Math.min(4.0, speed));
  while (rem > 2.0) {
    parts.push("atempo=2.0");
    rem /= 2.0;
  }
  while (rem < 0.5) {
    parts.push("atempo=0.5");
    rem /= 0.5;
  }
  parts.push(`atempo=${rem.toFixed(3)}`);
  return parts.join(",");
}

/**
 * Builds color grade filter fragment (optional .cube LUT + eq + vignette + grain).
 */
export function buildGradeFilterFragment(grade: Recipe["grade"]): string {
  const parts: string[] = [];

  if (grade.lut_cube) {
    // LUT handles full grade — skip per-preset colorbalance to avoid double-grading
    parts.push(`lut3d=${grade.lut_cube}`);
  } else if (grade.preset === "warm-cafe") {
    parts.push("colorbalance=rs=0.06:gs=0.02:bs=-0.07:rh=0.06:bh=-0.06");
  } else if (grade.preset === "teal-orange") {
    parts.push("colorbalance=rs=-0.07:gs=0.01:bs=0.09:rh=0.09:gh=0.02:bh=-0.07");
  } else if (grade.preset === "punchy") {
    parts.push("colorbalance=rs=0.03:bs=-0.03:rh=0.04:bh=-0.04");
  } else if (grade.preset === "film") {
    parts.push("colorbalance=rs=0.03:gs=0.01:bs=0.04:rm=-0.02:bm=0.03");
    parts.push("curves=m='0/0.04 0.5/0.52 1/0.96'");
  }

  // When LUT applied, contrast+saturation already baked in — only mild eq on top
  const eqContrast = grade.lut_cube ? 1.0 : grade.eq.contrast;
  const eqSat = grade.lut_cube ? Math.min(grade.eq.saturation, 1.05) : grade.eq.saturation;
  parts.push(
    `eq=contrast=${eqContrast.toFixed(2)}:saturation=${eqSat.toFixed(2)}:brightness=${grade.eq.brightness.toFixed(2)}`
  );

  if (grade.vignette) {
    parts.push(vignettePrimitive({}, { width: 1080, height: 1920, fps: 30, durationSec: 1 }));
  }

  if (grade.grain_strength > 0) {
    parts.push(
      filmGrainPrimitive(
        { strength: grade.grain_strength },
        { width: 1080, height: 1920, fps: 30, durationSec: 1 }
      )
    );
  }

  return parts.join(",");
}

/**
 * Builds EBU R128 loudnorm + fade in/out (+ optional voiceover ducking via sidechaincompress).
 */
export function buildAudioMixGraph(params: {
  musicInputIndex: number;
  voiceInputIndex?: number | null;
  /** Real sound from the footage, already levelled to sit under the music */
  ambienceInputIndex?: number | null;
  totalDurationSec: number;
  musicRules: Recipe["music_rules"];
}): string {
  const fadeOutStart = Math.max(
    0,
    params.totalDurationSec - params.musicRules.fade_out_sec
  ).toFixed(2);
  const baseMusic = `[${params.musicInputIndex}:a]loudnorm=I=${params.musicRules.loudnorm_lufs}:TP=-1.5:LRA=11,afade=t=in:st=0:d=${params.musicRules.fade_in_sec.toFixed(2)},afade=t=out:st=${fadeOutStart}:d=${params.musicRules.fade_out_sec.toFixed(2)}`;

  if (params.voiceInputIndex !== undefined && params.voiceInputIndex !== null) {
    return `${baseMusic}[music_norm];[${params.voiceInputIndex}:a]loudnorm=I=-14:TP=-1.5:LRA=9[voice_norm];[music_norm][voice_norm]sidechaincompress=threshold=0.03:ratio=6:attack=25:release=250[ducked];[ducked][voice_norm]amix=inputs=2:duration=longest:normalize=0[aout]`;
  }

  if (params.ambienceInputIndex !== undefined && params.ambienceInputIndex !== null) {
    return `${baseMusic},aresample=48000[music_norm];[music_norm][${params.ambienceInputIndex}:a]amix=inputs=2:duration=first:normalize=0,alimiter=limit=0.84:level=false[aout]`;
  }

  return `${baseMusic}[aout]`;
}

export function escapeDrawtextText(text: string): string {
  return text
    .replace(/\\/g, "\\\\")
    .replace(/:/g, "\\:")
    .replace(/'/g, "\\'")
    .replace(/%/g, "\\%");
}
