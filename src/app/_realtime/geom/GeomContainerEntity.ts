import RealtimeEntity from "_realtime/engine/entities/realtimeEntity";
import * as THREE from "three";
import GeomEntity from "./GeomEntity";
import GeomParameterAnimator from "./animation/GeomParameterAnimator";
import AudioCapture from "_realtime/engine/systems/AudioCapture";
import type FloorProbeService from "_realtime/camera/FloorProbeService";

export interface GeomConfig {
    sliceCount: number;
    cubeCount: number;
    radius: number;
    spread: number;
    cubeFill: number;
    cubeHeight: number;
    cubeSpin: THREE.Vector3;
    radiusCrunch: number;
    hue: number;
    saturation: number;
    brightness: number;
    cubeRotateAmount: THREE.Vector3;
    endCrunchSlices: number;
    // Animation
    translationPerSecond: THREE.Vector3;
    rotationPerSecond: THREE.Vector3;
    scalingPerSecond: THREE.Vector3;
    radiusPerSecond: number;
    spreadPerSecond: number;
    huePerSecond: number;
    saturationPerSecond: number;
    brightnessPerSecond: number;
    cubeFillPerSecond: number;
    cubeHeightPerSecond: number;
    cubeSpinPerSecond: THREE.Vector3;
    // Rendering
    metallic: number;
    smoothness: number;
    opacity: number;
    // Dissolve (camera proximity)
    dissolveMin: number;
    dissolveMax: number;
    noiseScale: number;
    noiseStrength: number;
    /** 0 = uniform dissolve distance, 1 = dissolve distance drops to zero at camera sides */
    dissolveForwardBias: number;
    // Particle force field
    particleNoiseScale: number;
    particleForceStrength: number;
    particleRampTime: number;
    particleDamping: number;
    particleNoiseTimeScale: number;
    particleMinSize: number;
    particleShrinkTime: number;
    particleTranslationPerSecond: THREE.Vector3;
    // Noise color (age-based HSV shift, delayed like the noise ramp)
    noiseColorStartAge: number;
    noiseColorFadeAge: number;
    noiseHueFactor: number;
    noiseSaturationFactor: number;
    noiseBrightnessFactor: number;
    // Screen-space bloom
    bloomThreshold: number;
    bloomIntensity: number;
    // HSV quantisation (integer step counts, 0 = channel not quantised)
    quantiseHue: number;
    quantiseSaturation: number;
    quantiseBrightness: number;
    // Audio reactivity (see sliceAudio.wgsl)
    /** Slice age, in seconds, that reads "now". 0 = slices lock to the audio at their birth. */
    audioCenterAge: number;
    /** 1 = history scrolls in lockstep with slice ageing; >1 scrubs faster than the tunnel ages. */
    audioTimeScale: number;
    /** Extra seconds of lag applied to every slice on top of the age mapping. */
    audioScrollOffset: number;
    /** CPU-side global hue add (the silence-triggered palette shuffle). */
    audioHueOffset: number;
    // Debug: rectangular rings collaring each cube of the slice of a given age (see nowMarker.wgsl).
    // Not part of any pattern, so these survive pattern switches and tweak-panel resets.
    showNowMarkers: boolean;
    /** HSL, each component 0-1. */
    nowMarkerColor: THREE.Vector3;
    /** true = marker age tracks audioCenterAge, so the ring sits on the slice reading "now". */
    nowMarkerFollowAudioCenter: boolean;
    /** Slice age (s) the markers sit on when not following. 0 = the slice setNow is writing. */
    nowMarkerAge: number;
    /** How far the rings' outer edge sits outside the cube surface (world units). */
    nowMarkerExtrudeDistance: number;
    /** Ring length along the strand at full flicker (world units). */
    nowMarkerLength: number;
    // Canvas dimensions (passed from parent)
    initialWidth?: number;
    initialHeight?: number;
}

const DEFAULT_CONFIG: GeomConfig = {
    sliceCount: 1000,
    cubeCount: 64,
    radius: 2.0,
    spread: 1.0,
    cubeFill: 0.5,
    cubeHeight: 1.0,
    cubeSpin: new THREE.Vector3(0, 0, 0),
    radiusCrunch: 1.0,
    hue: 0.0,
    saturation: 1.0,
    brightness: 1.0,
    cubeRotateAmount: new THREE.Vector3(0, 0, 1),
    endCrunchSlices: 3,
    translationPerSecond: new THREE.Vector3(0, 0, 0),
    rotationPerSecond: new THREE.Vector3(0, 0, 0),
    scalingPerSecond: new THREE.Vector3(1, 1, 1),
    radiusPerSecond: 0,
    spreadPerSecond: 0,
    huePerSecond: 0,
    saturationPerSecond: 0,
    brightnessPerSecond: 0,
    cubeFillPerSecond: 0,
    cubeHeightPerSecond: 0,
    cubeSpinPerSecond: new THREE.Vector3(0, 0, 0),
    metallic: 0.0,
    smoothness: 0.5,
    opacity: 1.0,
    dissolveMin: 5.0,
    dissolveMax: 12.0,
    noiseScale: 12,
    noiseStrength: 0.5,
    dissolveForwardBias: 0.9,
    particleNoiseScale: 0.3,
    particleForceStrength: 3,
    particleRampTime: 6.0,
    particleDamping: 0.1,
    particleNoiseTimeScale: 1,
    particleMinSize: 0.3,
    particleShrinkTime: 5.0,
    particleTranslationPerSecond: new THREE.Vector3(0, 0, 0),
    noiseColorStartAge: 3.0,
    noiseColorFadeAge: 5.0,
    noiseHueFactor: 1.0, // all factors 1.0 = effect off
    noiseSaturationFactor: 1.0,
    noiseBrightnessFactor: 1.0,
    bloomThreshold: 1.0,
    bloomIntensity: 0.0, // 0 = bloom off
    quantiseHue: 0,
    quantiseSaturation: 0,
    quantiseBrightness: 0,
    audioCenterAge: 0,
    audioTimeScale: 1,
    audioScrollOffset: 0,
    audioHueOffset: 0,
    showNowMarkers: true,
    nowMarkerColor: new THREE.Vector3(0.4, 0, 1), // white
    nowMarkerFollowAudioCenter: true,
    nowMarkerAge: 0,
    nowMarkerExtrudeDistance: 0.02,
    nowMarkerLength: 0.4,
};

export default class GeomContainerEntity extends RealtimeEntity {
    config: GeomConfig;
    geomEntity: GeomEntity;
    animator: GeomParameterAnimator;

    _primedForHueOffset: boolean = false;
    _silenceThreshold: number = 0.01;
    _silenceDurationRequirement: number = 0.5;
    _silenceDuration: number = 0;

    _hueOffset: number = 0.001;

    constructor(config: Partial<GeomConfig> = {}) {
        super();
        this.config = { ...DEFAULT_CONFIG, ...config };
        this.geomEntity = new GeomEntity(this.config);
        this.animator = new GeomParameterAnimator();

        // Parent the animator under our Object3D for scene hierarchy
        this.object3D.add(this.animator.object3D);
    }

    async init(): Promise<void> {
        super.init();
        this.animator.init();
        this.geomEntity.init();
    }

    /** Forward to the underlying geom entity's GPU floor probe (may be null until init). */
    get floorProbe(): FloorProbeService | null {
        return this.geomEntity.floorProbe;
    }

    /** Multi-Z tunnel floor samples for debug overlay (~1 frame stale). */
    get tunnelPolylineLatest(): Float32Array | null {
        return this.geomEntity.tunnelPolylineLatest;
    }

    update(time: number, deltaTime: number): void {
        // The animator is registered in GlobalApp and gets its own update() call.
        // We just read the values it computed this frame (one-frame latency is fine
        // for slow-moving animation parameters).
        this.animator.applyToConfig(this.config, this.geomEntity.object3D);

        this.geomEntity.object3D.position.z = 0;

        if (AudioCapture.instance.active) {
            if (this._primedForHueOffset) {
                this._hueOffset += Math.random();
                this._primedForHueOffset = false;
                this._silenceDuration = 0;
            } else {
                if (AudioCapture.instance.momentary < this._silenceThreshold) {
                    this._silenceDuration += deltaTime;
                    if (this._silenceDuration > this._silenceDurationRequirement) {
                        this._primedForHueOffset = true;
                    }
                } else {
                    this._silenceDuration = 0;
                }
            }

        }

        // The audio -> parameter mapping itself now lives in the GPU modulation
        // matrix (see audio/audioModulation.ts), applied per-slice against each
        // slice's own age rather than baked into config at slice-creation time.
        // That's what lets radius react at all — it used to be stomped by the
        // pattern stage before it ever reached setNow. Only the silence-triggered
        // hue shuffle stays CPU-side, handed down as a global bias.
        this.config.audioHueOffset = this._hueOffset;

        // Pass updated config to the GPU renderer
        this.geomEntity.config = this.config;
    }
}
