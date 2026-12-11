/**
 * The audio modulation matrix: a declarative description of how audio channels
 * drive slice parameters, packed into the uniform read by sliceAudio.wgsl.
 *
 * Each target parameter is built as:
 *
 *   live = clamp(baseWeight * base + bias + Σ(weight[c] * channel[c]), min, max)
 *
 * `baseWeight: 1` with no weights is a pure pass-through (the base value, drifted
 * by offsetPerSecond, reaches the renderer untouched). `baseWeight: 0` hands the
 * parameter over to audio entirely.
 */

/** Channel order here must match AudioSample's a/b/c packing in the shaders. */
export const AUDIO_CHANNELS = [
    "momentary",
    "halfSecond",
    "second",
    "fiveSecond",
    "tenSecond",
    "thirtySecond",
    "flicker",
    "pulse",
    "vibe",
    "mood",
] as const;
export type AudioChannel = (typeof AUDIO_CHANNELS)[number];

/** 12 channel slots per sample (10 used, 2 spare for future inputs). */
export const CHANNEL_SLOTS = 12;

/**
 * Target order mirrors the slice's base field layout exactly:
 *   0..3  baseRingRadiusAndColor (hue, saturation, brightness, radius)
 *   4..7  baseCubeSize           (cubeFill, cubeHeight, sizeZ, spread)
 *   8..11 baseCubeSpin           (spinX, spinY, spinZ, radiusCrunch)
 */
export const MOD_TARGETS = [
    "hue",
    "saturation",
    "brightness",
    "radius",
    "cubeFill",
    "cubeHeight",
    "sizeZ",
    "spread",
    "spinX",
    "spinY",
    "spinZ",
    "radiusCrunch",
] as const;
export type ModTarget = (typeof MOD_TARGETS)[number];

export const TARGET_COUNT = MOD_TARGETS.length;

/** Floats per TargetMod row: wa(4) + wb(4) + wc(4) + control(4). */
const FLOATS_PER_TARGET = 16;
/** params vec4 + counts vec4. */
const HEADER_FLOATS = 8;
export const SLICE_AUDIO_UNIFORM_FLOATS = HEADER_FLOATS + TARGET_COUNT * FLOATS_PER_TARGET;
export const SLICE_AUDIO_UNIFORM_BYTES = SLICE_AUDIO_UNIFORM_FLOATS * 4;

/** Stand-in for "no clamp" — large enough to never bite, finite so it survives packing. */
const UNCLAMPED = 1e30;

export interface TargetModulation {
    /** How much of the pre-audio base value survives. Default 1. */
    baseWeight?: number;
    /** Constant added after the base. Default 0. */
    bias?: number;
    /** Per-channel weights; omitted channels contribute nothing. */
    weights?: Partial<Record<AudioChannel, number>>;
    min?: number;
    max?: number;
}

export type AudioModulationMap = Partial<Record<ModTarget, TargetModulation>>;

/**
 * Reproduces the mapping that used to live in GeomContainerEntity.update().
 *
 * Note that two of the three were never really modulations — hue and brightness
 * were assigned outright, ignoring whatever the pattern had animated, so they
 * carry `baseWeight: 0`. Only radius was a genuine offset on the config value.
 */
export const DEFAULT_AUDIO_MODULATION: AudioModulationMap = {
    // hue = pulse*0.3 + 0.45 + flicker*0.1 + mood   (+ the CPU-side hue offset)
    hue: {
        baseWeight: 0,
        bias: 0.45,
        weights: { pulse: 0.3, flicker: 0.1, mood: 1.0 },
    },
    // brightness = clamp((flicker - 0.1) / 0.9, 0, 1)
    brightness: {
        baseWeight: 0,
        bias: -0.1 / 0.9,
        weights: { flicker: 1 / 0.9 },
        min: 0,
        max: 1,
    },
    // radius = base + (pulse - 0.5) * 0.3
    radius: {
        bias: -0.15,
        weights: { pulse: 0.3 },
        min: 0,
    },
    // saturation and everything else fall through to pass-through defaults.
};

/**
 * The brightness a slice gets from a given flicker value under
 * DEFAULT_AUDIO_MODULATION — the flicker term of the brightness row, clamped the
 * same way. For CPU-side things that should pulse in step with the geometry
 * (e.g. the debug marker spheres) without sampling the GPU history.
 */
export function flickerToBrightness(flicker: number): number {
    const mod = DEFAULT_AUDIO_MODULATION.brightness;
    const value = (mod?.bias ?? 0) + (mod?.weights?.flicker ?? 0) * flicker;
    return Math.min(mod?.max ?? UNCLAMPED, Math.max(mod?.min ?? -UNCLAMPED, value));
}

/** Every target passes its base through untouched. Used while audio is inactive. */
export const PASSTHROUGH_MODULATION: AudioModulationMap = {};

export interface SliceAudioUniformInput {
    centerAge: number;
    timeScale: number;
    /** Seconds of extra lag applied to every slice on top of the age mapping. */
    scrollOffset: number;
    time: number;
    sliceCount: number;
    historyLength: number;
    sampleRate: number;
    modulation: AudioModulationMap;
    /**
     * Per-target constants added on top of the map's own bias, for values that
     * change every frame CPU-side (e.g. the silence-triggered hue shuffle).
     */
    biasOffsets?: Partial<Record<ModTarget, number>>;
}

/**
 * Pack a modulation map into the SliceAudioUniforms layout. Allocates; call once
 * per frame with a reused output array if that ever matters.
 */
export function packSliceAudioUniforms(
    input: SliceAudioUniformInput,
    out?: Float32Array
): Float32Array {
    const data = out ?? new Float32Array(SLICE_AUDIO_UNIFORM_FLOATS);
    data.fill(0);

    // params: x=centerAge, y=timeScale, z=time, w=scrollOffset
    data[0] = input.centerAge;
    data[1] = input.timeScale;
    data[2] = input.time;
    data[3] = input.scrollOffset;

    // counts: x=sliceCount, y=historyLength, z=sampleRate, w=unused
    const counts = new Uint32Array(data.buffer, data.byteOffset, HEADER_FLOATS);
    counts[4] = input.sliceCount >>> 0;
    counts[5] = input.historyLength >>> 0;
    counts[6] = input.sampleRate >>> 0;
    counts[7] = 0;

    for (let t = 0; t < TARGET_COUNT; t++) {
        const target = MOD_TARGETS[t];
        const mod = input.modulation[target];
        const base = t * FLOATS_PER_TARGET + HEADER_FLOATS;

        // wa/wb/wc — one float per channel slot, in AUDIO_CHANNELS order.
        if (mod?.weights) {
            for (const [channel, weight] of Object.entries(mod.weights)) {
                const c = AUDIO_CHANNELS.indexOf(channel as AudioChannel);
                if (c >= 0 && weight !== undefined) data[base + c] = weight;
            }
        }

        // control: x=baseWeight, y=bias, z=clampMin, w=clampMax
        const control = base + CHANNEL_SLOTS;
        data[control + 0] = mod?.baseWeight ?? 1;
        data[control + 1] = (mod?.bias ?? 0) + (input.biasOffsets?.[target] ?? 0);
        data[control + 2] = mod?.min ?? -UNCLAMPED;
        data[control + 3] = mod?.max ?? UNCLAMPED;
    }

    return data;
}
