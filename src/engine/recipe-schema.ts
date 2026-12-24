import { z } from "zod";

export const KNOWN_XFADE_TRANSITIONS = [
  "fade",
  "fadeblack",
  "fadewhite",
  "fadegrays",
  "fadefast",
  "dissolve",
  "wipeleft",
  "wiperight",
  "wipeup",
  "wipedown",
  "slideleft",
  "slideright",
  "slideup",
  "slidedown",
  "circleopen",
  "circleclose",
  "circlecrop",
  "vertopen",
  "horzopen",
  "zoomin",
  "pixelize",
  "radial",
  "smoothleft",
  "smoothright",
  "smoothup",
  "smoothdown",
  "diagtl",
  "diagtr",
  "diagbl",
  "diagbr",
  "hblur",
  "squeezeh",
  "squeezev",
  "coverleft",
  "coverright",
  "revealleft",
  "revealright",
  "hlslice",
  "hrslice",
] as const;

export const KNOWN_EFFECT_PRIMITIVES = [
  "punch_zoom",
  "punch_pull",
  "drift_pan",
  "soft_fade",
  "pip_expand",
  "letterbox_snap",
  "motion_blur_hit",
  "echo_trail",
  "beat_pump",
  "whip_shake",
  "flash_cut",
  "glitch_rgb",
  "ken_burns",
  "speed_ramp",
  "slow_mo",
  "vignette",
  "film_grain",
  "light_leak",
  "none",
] as const;

export const KNOWN_TRANSITION_PRIMITIVES = [
  "flash_cut",
  "whip_blur",
  "glitch_cut",
  "zoom_through",
  "luma_wipe",
  "parallax_slide",
] as const;

export const RecipeSlotSchema = z
  .object({
    id: z
      .string()
      .min(2)
      .max(40)
      .regex(/^[a-z0-9_]+$/, "Slot id must be lowercase alphanumeric + underscores"),
    kind: z.enum(["video", "photo", "video_or_photo"]),
    min_duration_sec: z.number().min(0.25).max(15),
    max_duration_sec: z.number().min(0.3).max(25),
    selection_rule: z.enum([
      "highest_score_motion",
      "high_sharpness",
      "bright_establishing",
      "subject_closeup",
      "payoff_climax",
      "any_unique",
    ]),
    required: z.boolean().default(true),
  })
  .superRefine((slot, ctx) => {
    if (slot.min_duration_sec > slot.max_duration_sec) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["min_duration_sec"],
        message: `Slot "${slot.id}" min_duration_sec (${slot.min_duration_sec}) exceeds max_duration_sec (${slot.max_duration_sec})`,
      });
    }
  });

export const EffectRefSchema = z.object({
  primitive: z.enum(KNOWN_EFFECT_PRIMITIVES),
  params: z.record(z.union([z.number(), z.string(), z.boolean()])).default({}),
});

export const TransitionSpecSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("xfade"),
    name: z.enum(KNOWN_XFADE_TRANSITIONS),
    duration_sec: z.number().min(0.05).max(0.8),
  }),
  z.object({
    type: z.literal("primitive"),
    name: z.enum(KNOWN_TRANSITION_PRIMITIVES),
    params: z.record(z.union([z.number(), z.string(), z.boolean()])).default({}),
  }),
]);

export const SHOT_TYPES = ["wide", "medium", "close", "any"] as const;
export const SHOT_SUBJECTS = [
  "crowd", "speaker", "stage", "people", "group", "activity",
  "product", "venue", "detail", "any",
] as const;

export const TimelineEntrySchema = z.object({
  t: z.number().min(0),
  slot: z.string().optional(),
  shot: z.enum(SHOT_TYPES).default("any"),
  subject: z.enum(SHOT_SUBJECTS).default("any"),
  look: z.enum(["normal", "bw", "invert"]).default("normal"),
  fx: z.enum(["none", "whip", "flash", "zoom"]).default("none"),
});

export const RecipeSchema = z
  .object({
    id: z
      .string()
      .min(3)
      .max(64)
      .regex(/^[a-z0-9-]+$/, "Recipe id must be lowercase kebab-case"),
    name: z.string().min(3).max(100),
    version: z
      .string()
      .regex(/^\d+\.\d+\.\d+$/, "Version must be semver (e.g. 1.0.0)"),
    lifespan: z.enum(["evergreen", "seasonal", "flash"]),
    last_verified: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/, "last_verified must be YYYY-MM-DD"),
    niche_fit: z.array(z.string().min(2).max(40)).min(1).max(12),
    aspect_ratio: z.literal("9:16"),
    resolution: z.object({
      width: z.literal(1080),
      height: z.literal(1920),
      fps: z.literal(30),
    }),
    duration: z
      .object({
        min_sec: z.number().min(4).max(60),
        max_sec: z.number().min(5).max(90),
        target_sec: z.number().min(4).max(90),
      })
      .superRefine((d, ctx) => {
        if (d.min_sec > d.target_sec || d.target_sec > d.max_sec) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["target_sec"],
            message: `duration must satisfy min_sec (${d.min_sec}) <= target_sec (${d.target_sec}) <= max_sec (${d.max_sec})`,
          });
        }
      }),
    allow_long_hold: z.boolean().default(false),
    /**
     * "clean" cuts B-roll the way a human editor would: shots in the order they happened, each clip
     * used once, hard cuts, real-time speed, no added camera moves or cut sounds, matched exposure.
     */
    edit_style: z.enum(["styled", "clean"]).default("styled"),
    max_clip_hold_sec: z.number().min(0.6).max(12),
    min_unique_clip_gap: z.number().int().min(1).max(10),
    render_budget_sec: z.number().min(10).max(180).default(45),
    slots: z.array(RecipeSlotSchema).min(2).max(16),
    cut_pattern: z
      .object({
        mode: z.enum(["beat-snapped", "fixed", "accelerating"]),
        snap_tolerance_ms: z.number().int().min(10).max(120).default(40),
        drop_timestamp_ratio: z.number().min(0.1).max(0.85).default(0.45),
        min_cut_sec: z.number().min(0.25).max(8),
        max_cut_sec: z.number().min(0.4).max(12),
        fixed_interval_sec: z.number().min(0.3).max(8).optional(),
      })
      .superRefine((cp, ctx) => {
        if (cp.min_cut_sec > cp.max_cut_sec) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["min_cut_sec"],
            message: `cut_pattern.min_cut_sec (${cp.min_cut_sec}) cannot exceed max_cut_sec (${cp.max_cut_sec})`,
          });
        }
        if (cp.mode === "fixed" && cp.fixed_interval_sec === undefined) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["fixed_interval_sec"],
            message: `cut_pattern.fixed_interval_sec is required when mode is "fixed"`,
          });
        }
      }),
    pacing: z
      .object({
        speed_ramps: z
          .array(
            z.object({
              slot_id: z.string().min(1),
              segments: z
                .array(
                  z.object({
                    ratio: z.number().gt(0).lte(1),
                    speed: z.number().min(0.4).max(3.0),
                  })
                )
                .min(1)
                .max(4),
            })
          )
          .default([]),
        slow_mo_allow_minterpolate: z.boolean().default(false),
      })
      .default({ speed_ramps: [], slow_mo_allow_minterpolate: false }),
    caption_style: z.object({
      engine: z.enum(["ass", "drawtext"]),
      preset: z.enum(["karaoke-pop", "pop-in", "clean", "sticker-pill", "none"]),
      font_family: z.string().min(2).max(60),
      font_size: z.number().int().min(28).max(120),
      primary_hex: z.string().regex(/^#[0-9a-fA-F]{6}$/),
      accent_hex: z.string().regex(/^#[0-9a-fA-F]{6}$/),
      outline_px: z.number().min(0).max(10),
      shadow_px: z.number().min(0).max(8),
      safe_zone: z.object({
        top_px: z.number().int().min(160).max(500),
        bottom_px: z.number().int().min(300).max(650),
        right_px: z.number().int().min(100).max(260),
        left_px: z.number().int().min(40).max(200),
      }),
      min_contrast_ratio: z.number().min(3.0).max(21.0).default(4.5),
    }),
    transition_set: z.array(TransitionSpecSchema).min(1).max(16),
    effects: z.object({
      hook: z.array(EffectRefSchema).default([]),
      drop: z.array(EffectRefSchema).default([]),
      body: z.array(EffectRefSchema).default([]),
      photo_default: z.array(EffectRefSchema).default([]),
    }),
    dual_layer_overlay: z
      .object({
        enabled: z.boolean().default(false),
        start_ratio: z.number().min(0).max(0.8).default(0.14),
        end_ratio: z.number().min(0.2).max(1.0).default(0.74),
        shape: z.enum(["circle", "card"]).default("circle"),
        fg_scale: z.number().min(0.35).max(0.85).default(0.64),
        border_px: z.number().int().min(0).max(12).default(6),
        border_color: z.string().default("white"),
      })
      .optional(),
    grade: z.object({
      preset: z.enum(["clean", "warm-cafe", "punchy", "teal-orange", "film", "cinematic-warm", "cinematic-cool", "moody-desaturated", "golden-hour"]),
      lut_cube: z.string().nullable().default(null),
      eq: z
        .object({
          contrast: z.number().min(0.7).max(1.5).default(1.06),
          saturation: z.number().min(0.5).max(1.6).default(1.1),
          brightness: z.number().min(-0.2).max(0.2).default(0),
        })
        .default({ contrast: 1.06, saturation: 1.1, brightness: 0 }),
      vignette: z.boolean().default(true),
      grain_strength: z.number().min(0).max(20).default(0),
    }),
    music_rules: z.object({
      allow_custom_audio: z.boolean().default(true),
      fallback_builtin_track: z
        .enum(["lofi-morning", "indie-groove", "evening-chill"])
        .nullable()
        .default("indie-groove"),
      loudnorm_lufs: z.number().min(-24).max(-9).default(-14),
      fade_in_sec: z.number().min(0).max(2).default(0.15),
      fade_out_sec: z.number().min(0.2).max(3).default(1.2),
      duck_under_voiceover_db: z.number().min(-24).max(-3).default(-10),
      /** Clean edits only: level of the footage's own sound relative to the music (default -12). null = music only. */
      natural_sound_db: z.number().min(-30).max(0).nullable().optional(),
      export_sound_marker_when_muted: z.boolean().default(true),
    }),
    text_templates: z.object({
      hook_pattern: z.string().min(2).max(120),
      body_caption_source: z.enum([
        "whisper_or_visual_beats",
        "visual_beats_only",
        "listicle_steps",
        "pov_narrative",
        "none",
      ]),
      cta_pattern: z.string().min(2).max(120),
    }),
    /** Cut-by-cut timeline copied from the reference reel; when present it drives cut timing and shot choice. */
    timeline: z.array(TimelineEntrySchema).max(400).optional(),
  })
  .superRefine((recipe, ctx) => {
    // Ensure unique slot IDs
    const seen = new Set<string>();
    for (let i = 0; i < recipe.slots.length; i++) {
      const id = recipe.slots[i].id;
      if (seen.has(id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["slots", i, "id"],
          message: `Duplicate slot id "${id}"`,
        });
      }
      seen.add(id);
    }

    // Enforce max_cut_sec <= max_clip_hold_sec unless recipe explicitly allows long holds
    if (!recipe.allow_long_hold && recipe.cut_pattern.max_cut_sec > recipe.max_clip_hold_sec) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["cut_pattern", "max_cut_sec"],
        message: `cut_pattern.max_cut_sec (${recipe.cut_pattern.max_cut_sec}s) exceeds max_clip_hold_sec (${recipe.max_clip_hold_sec}s)`,
      });
    }

    // Ensure speed_ramp slot_ids exist in slots
    for (let i = 0; i < recipe.pacing.speed_ramps.length; i++) {
      const ramp = recipe.pacing.speed_ramps[i];
      if (!seen.has(ramp.slot_id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["pacing", "speed_ramps", i, "slot_id"],
          message: `Speed ramp references unknown slot "${ramp.slot_id}"`,
        });
      }
      const ratioSum = ramp.segments.reduce((acc, s) => acc + s.ratio, 0);
      if (Math.abs(ratioSum - 1) > 0.05) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["pacing", "speed_ramps", i, "segments"],
          message: `Speed ramp ratios for "${ramp.slot_id}" must sum to 1.0 (got ${ratioSum.toFixed(2)})`,
        });
      }
    }
  });

export type Recipe = z.infer<typeof RecipeSchema>;
export type RecipeSlot = z.infer<typeof RecipeSlotSchema>;
export type EffectRef = z.infer<typeof EffectRefSchema>;
export type TransitionSpec = z.infer<typeof TransitionSpecSchema>;
export type TimelineEntry = z.infer<typeof TimelineEntrySchema>;
export type ShotType = (typeof SHOT_TYPES)[number];
export type ShotSubject = (typeof SHOT_SUBJECTS)[number];
