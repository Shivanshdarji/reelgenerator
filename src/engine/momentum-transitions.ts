/**
 * Momentum-carrying transitions that transfer kinetic energy across cuts.
 * Unlike xfade (which blends two static streams), these apply matched motion
 * to the outgoing clip's tail and incoming clip's head so the edit feels
 * like one continuous camera move.
 *
 * Each function returns FFmpeg filter fragments for the outgoing and incoming
 * segments, plus the overlap duration needed.
 */

export interface MomentumTransition {
  id: string;
  overlapFrames: number;
  /** Filter applied to last N frames of outgoing segment */
  outgoingTailFilter: string;
  /** Filter applied to first N frames of incoming segment */
  incomingHeadFilter: string;
  /** Blend/crossfade expression for the overlap region */
  blendExpr: string;
}

const FPS = 30;

/**
 * Whip blur — horizontal motion blur accelerates on outgoing, decelerates on incoming.
 * Mimics a fast camera whip-pan between shots.
 */
export function whipBlurTransition(
  durationSec = 0.2,
  direction: "left" | "right" = "right"
): MomentumTransition {
  const frames = Math.max(4, Math.round(durationSec * FPS));
  const halfFrames = Math.floor(frames / 2);
  const sign = direction === "right" ? 1 : -1;
  const maxBlur = 32;
  const maxShift = 60;

  // Outgoing: blur ramps up, position shifts in direction
  const outTail = [
    `avgblur=sizeX='min(${maxBlur},${maxBlur}*(t/${durationSec.toFixed(3)}))':sizeY=2:enable='gte(t,0)'`,
    `crop=iw:ih:${sign > 0 ? "" : "-"}min(${maxShift},${maxShift}*(t/${durationSec.toFixed(3)})):0`,
  ].join(",");

  // Incoming: blur ramps down, position slides in from offset
  const inHead = [
    `avgblur=sizeX='max(1,${maxBlur}*(1-t/${durationSec.toFixed(3)}))':sizeY=2:enable='lt(t,${durationSec.toFixed(3)})'`,
  ].join(",");

  return {
    id: "whip_blur",
    overlapFrames: frames,
    outgoingTailFilter: outTail,
    incomingHeadFilter: inHead,
    blendExpr: `blend=all_expr='if(lt(T,${(durationSec / 2).toFixed(3)}),A*(1-T/${durationSec.toFixed(3)})+B*(T/${durationSec.toFixed(3)}),B)'`,
  };
}

/**
 * Zoom through — outgoing zooms in rapidly (into white/blur), incoming emerges from zoom.
 * Classic "fly through" transition.
 */
export function zoomThroughTransition(durationSec = 0.24): MomentumTransition {
  const frames = Math.max(4, Math.round(durationSec * FPS));
  const half = (durationSec / 2).toFixed(3);

  const outTail = [
    `scale=w='trunc(iw*(1+2.5*pow(t/${durationSec.toFixed(3)},2))/2)*2':h='trunc(ih*(1+2.5*pow(t/${durationSec.toFixed(3)},2))/2)*2':eval=frame:flags=bilinear`,
    `crop=1080:1920:(iw-1080)/2:(ih-1920)/2`,
    `eq=brightness='0.6*pow(t/${durationSec.toFixed(3)},2)':eval=frame`,
  ].join(",");

  const inHead = [
    `scale=w='trunc(iw*(3.5-2.5*min(1,t/${durationSec.toFixed(3)}))/2)*2':h='trunc(ih*(3.5-2.5*min(1,t/${durationSec.toFixed(3)}))/2)*2':eval=frame:flags=bilinear`,
    `crop=1080:1920:(iw-1080)/2:(ih-1920)/2`,
    `eq=brightness='0.6*pow(1-t/${durationSec.toFixed(3)},2)':eval=frame`,
  ].join(",");

  return {
    id: "zoom_through",
    overlapFrames: frames,
    outgoingTailFilter: outTail,
    incomingHeadFilter: inHead,
    blendExpr: `blend=all_expr='if(lt(T,${half}),A,B)'`,
  };
}

/**
 * Luma wipe — high-contrast edge wipe driven by brightness.
 * Clean editorial look used in magazine/fashion edits.
 */
export function lumaWipeTransition(
  durationSec = 0.3,
  direction: "up" | "down" = "up"
): MomentumTransition {
  const frames = Math.max(4, Math.round(durationSec * FPS));
  const isUp = direction === "up";

  // The outgoing and incoming don't need special motion —
  // the blend expression handles the geometric wipe
  const wipeExpr = isUp
    ? `blend=all_expr='if(lt(Y/H,T/${durationSec.toFixed(3)}),B,A)'`
    : `blend=all_expr='if(gt(Y/H,1-T/${durationSec.toFixed(3)}),B,A)'`;

  return {
    id: "luma_wipe",
    overlapFrames: frames,
    outgoingTailFilter: "",
    incomingHeadFilter: "",
    blendExpr: wipeExpr,
  };
}

/**
 * Glitch cut — RGB split + horizontal slice displacement.
 * Aggressive digital transition for high-energy edits.
 */
export function glitchCutTransition(durationSec = 0.14): MomentumTransition {
  const frames = Math.max(3, Math.round(durationSec * FPS));
  const dur = durationSec.toFixed(3);

  const outTail = [
    `rgbashift=rh='min(18,18*t/${dur})':bh='-min(18,18*t/${dur})':enable='gte(t,0)'`,
  ].join(",");

  const inHead = [
    `rgbashift=rh='-max(0,16*(1-t/${dur}))':bh='max(0,16*(1-t/${dur}))':enable='lt(t,${dur})'`,
  ].join(",");

  return {
    id: "glitch_cut",
    overlapFrames: frames,
    outgoingTailFilter: outTail,
    incomingHeadFilter: inHead,
    blendExpr: `blend=all_expr='if(lt(T,${(durationSec * 0.45).toFixed(3)}),A,B)'`,
  };
}

/**
 * Smooth slide — incoming clip slides over outgoing with parallax depth.
 * Subtle 3D feel without actual 3D transforms.
 */
export function parallaxSlideTransition(
  durationSec = 0.32,
  direction: "left" | "right" = "left"
): MomentumTransition {
  const frames = Math.max(5, Math.round(durationSec * FPS));
  const dur = durationSec.toFixed(3);
  const sign = direction === "left" ? -1 : 1;

  // Outgoing moves slightly in the same direction (parallax background)
  const bgShift = Math.round(1080 * 0.08);
  const outTail = `crop=1080:1920:'${sign > 0 ? "" : "-"}min(${bgShift},${bgShift}*t/${dur})':0,eq=brightness='-0.12*t/${dur}':eval=frame`;

  // Incoming slides in from the opposite side
  const inHead = "";

  // Blend handles the geometric slide
  const slideExpr =
    direction === "left"
      ? `blend=all_expr='if(lt(X/W,1-T/${dur}),A*(1-0.15*T/${dur}),B)'`
      : `blend=all_expr='if(gt(X/W,T/${dur}),A*(1-0.15*T/${dur}),B)'`;

  return {
    id: "parallax_slide",
    overlapFrames: frames,
    outgoingTailFilter: outTail,
    incomingHeadFilter: inHead,
    blendExpr: slideExpr,
  };
}

export type MomentumTransitionType =
  | "whip_blur"
  | "zoom_through"
  | "luma_wipe"
  | "glitch_cut"
  | "parallax_slide";

const TRANSITION_BUILDERS: Record<
  MomentumTransitionType,
  (dur: number) => MomentumTransition
> = {
  whip_blur: (d) => whipBlurTransition(d),
  zoom_through: (d) => zoomThroughTransition(d),
  luma_wipe: (d) => lumaWipeTransition(d),
  glitch_cut: (d) => glitchCutTransition(d),
  parallax_slide: (d) => parallaxSlideTransition(d),
};

export function buildMomentumTransition(
  type: MomentumTransitionType,
  durationSec = 0.24
): MomentumTransition {
  return TRANSITION_BUILDERS[type](durationSec);
}

/**
 * Picks contextually appropriate transitions based on recipe energy and position in reel.
 */
export function pickTransitionsForReel(params: {
  cutCount: number;
  bpm: number;
  hasDropBeat: boolean;
  seed: number;
}): MomentumTransitionType[] {
  const { cutCount, bpm, hasDropBeat, seed } = params;
  const isHighEnergy = bpm >= 118;

  // Seeded selection for determinism
  let state = seed >>> 0;
  const rng = (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };

  const pool: MomentumTransitionType[] = isHighEnergy
    ? ["whip_blur", "zoom_through", "glitch_cut", "whip_blur", "parallax_slide"]
    : ["parallax_slide", "luma_wipe", "whip_blur", "zoom_through"];

  const result: MomentumTransitionType[] = [];
  let prev: MomentumTransitionType | null = null;

  for (let i = 0; i < cutCount - 1; i++) {
    // Avoid same transition twice in a row
    let pick = pool[Math.floor(rng() * pool.length)];
    if (pick === prev) {
      pick = pool[Math.floor(rng() * pool.length)];
    }

    // Force high-impact on drop beat boundary
    if (hasDropBeat && i === Math.floor(cutCount * 0.45)) {
      pick = isHighEnergy ? "zoom_through" : "whip_blur";
    }

    result.push(pick);
    prev = pick;
  }

  return result;
}
