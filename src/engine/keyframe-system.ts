/**
 * Multi-property keyframe animation system for FFmpeg filter expressions.
 * Supports simultaneous scale, position, rotation, opacity on independent easing curves.
 * Compiles to eval=frame filter expressions — no external renderer needed.
 */

export type EasingFn =
  | "linear"
  | "ease-in"
  | "ease-out"
  | "ease-in-out"
  | "bounce"
  | "spring"
  | "snap"
  | "overshoot";

export interface Keyframe {
  timeSec: number;
  value: number;
  easing?: EasingFn;
}

export interface AnimatedProperty {
  name: string;
  keyframes: Keyframe[];
}

export interface AnimationTrack {
  durationSec: number;
  properties: AnimatedProperty[];
}

/**
 * Easing function implementations as FFmpeg-compatible expressions.
 * `p` is normalized progress [0..1] within a keyframe segment.
 */
function easingExpr(easing: EasingFn, progressExpr: string): string {
  switch (easing) {
    case "linear":
      return progressExpr;
    case "ease-in":
      return `pow(${progressExpr},2.4)`;
    case "ease-out":
      return `(1-pow(1-${progressExpr},2.4))`;
    case "ease-in-out":
      return `if(lt(${progressExpr},0.5),2*pow(${progressExpr},2.4),1-pow((-2*${progressExpr}+2),2.4)/2)`;
    case "bounce": {
      const p = progressExpr;
      return `if(lt(${p},0.3636),7.5625*pow(${p},2),if(lt(${p},0.7272),7.5625*pow(${p}-0.5454,2)+0.75,if(lt(${p},0.9090),7.5625*pow(${p}-0.8181,2)+0.9375,7.5625*pow(${p}-0.9545,2)+0.984375)))`;
    }
    case "spring":
      return `(1-pow(2.718,-6*${progressExpr})*cos(12*${progressExpr}))`;
    case "snap":
      return `if(lt(${progressExpr},0.5),0,1)`;
    case "overshoot":
      return `(1+2.70158*pow(${progressExpr}-1,3)+1.70158*pow(${progressExpr}-1,2))`;
  }
}

/**
 * Compiles a keyframed property into a single FFmpeg eval=frame expression.
 * Uses nested if() chains for segment selection.
 */
export function compilePropertyExpr(
  prop: AnimatedProperty,
  fps: number
): string {
  const kfs = [...prop.keyframes].sort((a, b) => a.timeSec - b.timeSec);
  if (kfs.length === 0) return "0";
  if (kfs.length === 1) return String(kfs[0].value);

  // Build nested if(lt(t,segEnd), lerp, next) chain
  let expr = String(kfs[kfs.length - 1].value);

  for (let i = kfs.length - 2; i >= 0; i--) {
    const from = kfs[i];
    const to = kfs[i + 1];
    const segDur = Math.max(0.001, to.timeSec - from.timeSec);
    const easing = to.easing ?? "ease-out";

    const rawP = `((t-${from.timeSec.toFixed(3)})/${segDur.toFixed(3)})`;
    const clampedP = `min(1,max(0,${rawP}))`;
    const easedP = easingExpr(easing, clampedP);

    const delta = to.value - from.value;
    const segExpr = `(${from.value.toFixed(4)}+${delta.toFixed(4)}*${easedP})`;

    expr = `if(lt(t,${to.timeSec.toFixed(3)}),${segExpr},${expr})`;
  }

  return expr;
}

/**
 * Preset animation tracks for common editorial motions.
 */
export function presetPunchZoomTrack(durationSec: number): AnimationTrack {
  return {
    durationSec,
    properties: [
      {
        name: "scale",
        keyframes: [
          { timeSec: 0, value: 1.0 },
          { timeSec: 0.08, value: 1.22, easing: "snap" },
          { timeSec: durationSec * 0.6, value: 1.06, easing: "spring" },
          { timeSec: durationSec, value: 1.02, easing: "ease-out" },
        ],
      },
    ],
  };
}

export function presetBounceInTrack(durationSec: number): AnimationTrack {
  return {
    durationSec,
    properties: [
      {
        name: "scale",
        keyframes: [
          { timeSec: 0, value: 0.0 },
          { timeSec: 0.15, value: 1.12, easing: "ease-out" },
          { timeSec: 0.28, value: 0.95, easing: "ease-in-out" },
          { timeSec: 0.4, value: 1.0, easing: "ease-out" },
        ],
      },
      {
        name: "opacity",
        keyframes: [
          { timeSec: 0, value: 0 },
          { timeSec: 0.08, value: 1, easing: "ease-out" },
        ],
      },
    ],
  };
}

export function presetSlideUpTrack(durationSec: number): AnimationTrack {
  return {
    durationSec,
    properties: [
      {
        name: "y_offset",
        keyframes: [
          { timeSec: 0, value: 80 },
          { timeSec: 0.3, value: 0, easing: "overshoot" },
        ],
      },
      {
        name: "opacity",
        keyframes: [
          { timeSec: 0, value: 0 },
          { timeSec: 0.12, value: 1, easing: "ease-out" },
        ],
      },
    ],
  };
}

export function presetSpringPopTrack(durationSec: number): AnimationTrack {
  return {
    durationSec,
    properties: [
      {
        name: "scale",
        keyframes: [
          { timeSec: 0, value: 0.3 },
          { timeSec: 0.18, value: 1.15, easing: "ease-out" },
          { timeSec: 0.32, value: 0.92, easing: "ease-in-out" },
          { timeSec: 0.44, value: 1.04, easing: "ease-out" },
          { timeSec: 0.52, value: 1.0, easing: "ease-in-out" },
        ],
      },
      {
        name: "opacity",
        keyframes: [
          { timeSec: 0, value: 0 },
          { timeSec: 0.06, value: 1, easing: "linear" },
        ],
      },
    ],
  };
}

export function presetWhipExitTrack(durationSec: number): AnimationTrack {
  return {
    durationSec,
    properties: [
      {
        name: "x_offset",
        keyframes: [
          { timeSec: Math.max(0, durationSec - 0.18), value: 0 },
          { timeSec: durationSec, value: -1200, easing: "ease-in" },
        ],
      },
      {
        name: "blur",
        keyframes: [
          { timeSec: Math.max(0, durationSec - 0.14), value: 0 },
          { timeSec: durationSec, value: 28, easing: "ease-in" },
        ],
      },
    ],
  };
}

/**
 * Compiles an AnimationTrack into an FFmpeg scale(eval=frame) + crop expression
 * for the `scale` property (most common use case).
 */
export function compileScaleMotionFilter(
  track: AnimationTrack,
  width: number,
  height: number,
  focusX = 0.5,
  focusY = 0.5
): string {
  const scaleProp = track.properties.find((p) => p.name === "scale");
  if (!scaleProp) return "";

  const scaleExpr = compilePropertyExpr(scaleProp, 30);
  const fx = focusX.toFixed(3);
  const fy = focusY.toFixed(3);

  return `scale=w='trunc(iw*(${scaleExpr})/2)*2':h='trunc(ih*(${scaleExpr})/2)*2':eval=frame:flags=bilinear,crop=${width}:${height}:(iw-${width})*${fx}:(ih-${height})*${fy}`;
}

/**
 * Compiles a blur animation property into avgblur with eval=frame enable.
 */
export function compileBlurFilter(track: AnimationTrack): string {
  const blurProp = track.properties.find((p) => p.name === "blur");
  if (!blurProp || blurProp.keyframes.length < 2) return "";

  const start = blurProp.keyframes[0].timeSec;
  const end = blurProp.keyframes[blurProp.keyframes.length - 1].timeSec;
  const maxBlur = Math.max(...blurProp.keyframes.map((k) => k.value));

  if (maxBlur < 1) return "";

  const blurExpr = compilePropertyExpr(blurProp, 30);
  return `avgblur=sizeX='max(1,${blurExpr})':sizeY='max(1,${blurExpr}*0.3)':enable='between(t,${start.toFixed(3)},${end.toFixed(3)})'`;
}
