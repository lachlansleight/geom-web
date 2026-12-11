/**
 * A GeomPattern bundles together all the parameters needed to define
 * a complete visual style: camera behaviour, geom properties, and
 * parameter animation configs.
 *
 * The format is JSON-serialisable (Vector3s are [x,y,z] arrays).
 */

export interface OscillatorDef {
    center: number;
    amplitude: number;
    period: number;
    phase: number;
}

export interface ShufflerDef {
    muted?: boolean;
    absoluteMin: number;
    absoluteMax: number;
    maxChangePerSecond: number;
    minFrequency: number;
    maxFrequency: number;
    freezeChance?: number;
    isIntegrated?: boolean;
    sawtoothChance?: number;
}

export interface AnimatorDef {
    interpolationPeriodMin: number;
    interpolationPeriodMax: number;
    shuffler: ShufflerDef;
}

/** Original orbit-based camera (oscillator-driven spherical orbit around a point). */
export interface OrbitCameraDef {
    mode?: "orbit";
    /** Camera zoom applied when the pattern activates. Mousewheel zoom auto-saves back here. Default 1. */
    defaultZoom?: number;
    orbitCenter: [number, number, number];
    lookAtAmount: number;
    radius: OscillatorDef;
    theta: OscillatorDef;
    phi: OscillatorDef;
}

/** Camera that pins Z at a plane and rides on the ring's floor at that plane. */
export interface FloorFollowCameraDef {
    mode: "floorFollow";
    /** Camera zoom applied when the pattern activates. Mousewheel zoom auto-saves back here. Default 1. */
    defaultZoom?: number;
    /** Camera Z plane the floor probe samples. Default 60. */
    cameraZ?: number;
    /** Distance below the ring floor at which the camera parks. */
    verticalOffset: number;
    /** Error halves every this many seconds (frame-rate independent). Default 0.5. */
    halfLifeSeconds?: number;
    /** Distance ahead (in +Z) of the probe ring centre to look at. */
    lookAtAhead: number;
    /** Maximum XY units per second the camera may move (anti-snap). Default 60. */
    maxSpeed?: number;
    /** Half-life (s) for slerping camera rotation toward lookAt(ring centre). 0 = snap. Default 0.35. */
    lookRotationHalfLifeSeconds?: number;
}

export type CameraDef = OrbitCameraDef | FloorFollowCameraDef;

export interface GeomPattern {
    name: string;

    camera: CameraDef;

    geom: {
        sliceCount?: number;
        cubeCount?: number;
        cubeRotateAmount?: [number, number, number];
        endCrunchSlices?: number;
        saturation?: number;
        brightness?: number;
        translationPerSecond?: [number, number, number];
        rotationPerSecond?: [number, number, number];
        scalingPerSecond?: [number, number, number];
        huePerSecond?: number;
        saturationPerSecond?: number;
        brightnessPerSecond?: number;
        cubeFillPerSecond?: number;
        cubeHeightPerSecond?: number;
        cubeSpinPerSecond?: [number, number, number];
        metallic?: number;
        smoothness?: number;
        opacity?: number;
        dissolveMin?: number;
        dissolveMax?: number;
        noiseScale?: number;
        noiseStrength?: number;
        dissolveForwardBias?: number;
        /** Spatial scale of the particle force-field noise. */
        particleNoiseScale?: number;
        /** Strength of the particle force field. */
        particleForceStrength?: number;
        /** Seconds over which the particle force ramps in with age. */
        particleRampTime?: number;
        /** Velocity damping applied to dissolve particles. */
        particleDamping?: number;
        /** Time scale of the particle force-field noise. */
        particleNoiseTimeScale?: number;
        /** Minimum size particles shrink to (fraction). */
        particleMinSize?: number;
        /** Seconds over which particles shrink to minimum size. */
        particleShrinkTime?: number;
        /** Particle age (s) at which the noise color shift starts. Range 0-10. */
        noiseColorStartAge?: number;
        /** Seconds after start age over which the color factors blend in. Range 0-10. */
        noiseColorFadeAge?: number;
        /** Hue multiplier reached at the end of the fade (wraps). 1 = off. */
        noiseHueFactor?: number;
        /** Saturation multiplier reached at the end of the fade (clamped to 1). 1 = off. */
        noiseSaturationFactor?: number;
        /** Brightness multiplier reached at the end of the fade (unclamped, >1 = boost). 1 = off. */
        noiseBrightnessFactor?: number;
        /** Luminance above which pixels bleed into bloom. Default 1.0 (only HDR-boosted colors bloom). */
        bloomThreshold?: number;
        /** Bloom strength added at composite. 0 = off (default). */
        bloomIntensity?: number;
        /** Integer step count for hue quantisation before HSV→RGB. 0 = off (default). */
        quantiseHue?: number;
        /** Integer step count for saturation quantisation before HSV→RGB. 0 = off (default). */
        quantiseSaturation?: number;
        /** Integer step count for brightness quantisation before HSV→RGB. 0 = off (default). */
        quantiseBrightness?: number;
        /** Slice age (s) that reads "now" on the audio playhead. 0 = slices lock to the audio at their birth. */
        audioCenterAge?: number;
        /** 1 = audio history scrolls in lockstep with slice ageing; >1 scrubs faster than the tunnel ages. */
        audioTimeScale?: number;
        /** Extra seconds of lag applied to every slice on top of the age mapping. */
        audioScrollOffset?: number;
    };

    animators: {
        [paramName: string]: AnimatorDef;
    };
}
