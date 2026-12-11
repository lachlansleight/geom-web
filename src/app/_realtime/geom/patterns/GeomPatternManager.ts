import * as THREE from "three";
import RealtimeEntity from "_realtime/engine/entities/realtimeEntity";
import GeomContainerEntity from "../GeomContainerEntity";
import CameraOrbitEntity from "_realtime/camera/CameraOrbitEntity";
import CameraFloorFollowEntity from "_realtime/camera/CameraFloorFollowEntity";
import type { FloorFollowCameraDef, GeomPattern, OrbitCameraDef } from "./GeomPattern";
import type { InterpolatorConfig } from "../animation/ParameterInterpolatorEntity";
import patternsJson from "./patterns.json";

/**
 * Manages switching between GeomPatterns.
 * Holds references to the camera entities (orbit + floor-follow) and the geom
 * container entity, and applies pattern configs when switching.
 *
 * Use left/right arrow keys to switch patterns.
 */
export default class GeomPatternManager extends RealtimeEntity {
    patterns: GeomPattern[];
    currentIndex: number = 0;

    readonly cameraOrbit: CameraOrbitEntity;
    readonly cameraFloorFollow: CameraFloorFollowEntity;
    private geomContainer: GeomContainerEntity;
    private setZoom?: (zoom: number) => void;

    constructor(
        cameraOrbit: CameraOrbitEntity,
        cameraFloorFollow: CameraFloorFollowEntity,
        geomContainer: GeomContainerEntity,
        setZoom?: (zoom: number) => void
    ) {
        super();
        this.object3D.name = "GeomPatternManager";
        this.cameraOrbit = cameraOrbit;
        this.cameraFloorFollow = cameraFloorFollow;
        this.geomContainer = geomContainer;
        this.setZoom = setZoom;

        // Wire the floor-follow camera to the geom container so it can read
        // the GPU floor probe without us routing it on every pattern switch.
        this.cameraFloorFollow.setGeomContainer(this.geomContainer);

        this.patterns = patternsJson as unknown as GeomPattern[];
    }

    init(): void {
        super.init();
        // Restore the last-viewed pattern (patterns.json writes trigger a dev
        // page reload, so without this every zoom save would reset to pattern 0).
        if (this.patterns.length > 0) {
            const stored = Number(localStorage.getItem("geomPatternIndex"));
            const index =
                Number.isInteger(stored) && stored >= 0 && stored < this.patterns.length
                    ? stored
                    : 0;
            this.applyPattern(index);
        }
    }

    update(_time: number, _deltaTime: number): void {
        // Nothing per-frame — pattern switching is event-driven
    }

    nextPattern(): void {
        if (this.patterns.length === 0) return;
        this.applyPattern((this.currentIndex + 1) % this.patterns.length);
    }

    previousPattern(): void {
        if (this.patterns.length === 0) return;
        this.applyPattern((this.currentIndex - 1 + this.patterns.length) % this.patterns.length);
    }

    applyPattern(index: number): void {
        this.currentIndex = index;
        localStorage.setItem("geomPatternIndex", String(index));
        const pattern = this.patterns[index];
        console.log(`Applying pattern: "${pattern.name}" (${index + 1}/${this.patterns.length})`);

        this.applyCameraConfig(pattern);
        this.applyGeomConfig(pattern);
        this.applyAnimatorConfigs(pattern);
    }

    private applyCameraConfig(pattern: GeomPattern): void {
        const cam = pattern.camera;
        const mode = cam.mode ?? "orbit";

        this.setZoom?.(cam.defaultZoom ?? 1);

        if (mode === "floorFollow") {
            const fc = cam as FloorFollowCameraDef;
            this.cameraOrbit.setEnabled(false);
            this.cameraFloorFollow.setEnabled(true);
            this.cameraFloorFollow.applyConfig({
                verticalOffset: fc.verticalOffset,
                halfLifeSeconds: fc.halfLifeSeconds ?? 0.5,
                lookAtAhead: fc.lookAtAhead,
                cameraZ: fc.cameraZ ?? 60,
                maxSpeed: fc.maxSpeed ?? 60,
                lookRotationHalfLifeSeconds: fc.lookRotationHalfLifeSeconds ?? 0.35,
            });
        } else {
            const oc = cam as OrbitCameraDef;
            this.cameraFloorFollow.setEnabled(false);
            this.cameraOrbit.setEnabled(true);
            this.cameraOrbit.applyConfig({
                orbitCenter: new THREE.Vector3(...oc.orbitCenter),
                lookAtAmount: oc.lookAtAmount,
                radius: oc.radius,
                theta: oc.theta,
                phi: oc.phi,
            });
        }
    }

    private applyGeomConfig(pattern: GeomPattern): void {
        const g = pattern.geom;
        const config = this.geomContainer.config;

        if (g.sliceCount !== undefined) config.sliceCount = g.sliceCount;
        if (g.cubeCount !== undefined) config.cubeCount = g.cubeCount;
        if (g.saturation !== undefined) config.saturation = g.saturation;
        if (g.brightness !== undefined) config.brightness = g.brightness;
        if (g.metallic !== undefined) config.metallic = g.metallic;
        if (g.smoothness !== undefined) config.smoothness = g.smoothness;
        if (g.opacity !== undefined) config.opacity = g.opacity;
        if (g.huePerSecond !== undefined) config.huePerSecond = g.huePerSecond;
        if (g.saturationPerSecond !== undefined) config.saturationPerSecond = g.saturationPerSecond;
        if (g.brightnessPerSecond !== undefined) config.brightnessPerSecond = g.brightnessPerSecond;
        if (g.cubeFillPerSecond !== undefined) config.cubeFillPerSecond = g.cubeFillPerSecond;
        if (g.cubeHeightPerSecond !== undefined) config.cubeHeightPerSecond = g.cubeHeightPerSecond;
        if (g.dissolveMin !== undefined) config.dissolveMin = g.dissolveMin;
        if (g.dissolveMax !== undefined) config.dissolveMax = g.dissolveMax;
        if (g.noiseScale !== undefined) config.noiseScale = g.noiseScale;
        if (g.noiseStrength !== undefined) config.noiseStrength = g.noiseStrength;
        if (g.dissolveForwardBias !== undefined) config.dissolveForwardBias = g.dissolveForwardBias;
        if (g.endCrunchSlices !== undefined) config.endCrunchSlices = g.endCrunchSlices;

        // Noise color: always assigned (with off/neutral fallbacks) so patterns
        // that omit these keys don't inherit the effect from the previous pattern.
        config.noiseColorStartAge = g.noiseColorStartAge ?? 3.0;
        config.noiseColorFadeAge = g.noiseColorFadeAge ?? 5.0;
        config.noiseHueFactor = g.noiseHueFactor ?? 1.0;
        config.noiseSaturationFactor = g.noiseSaturationFactor ?? 1.0;
        config.noiseBrightnessFactor = g.noiseBrightnessFactor ?? 1.0;

        // Bloom: same always-assign treatment; off unless the pattern opts in.
        config.bloomThreshold = g.bloomThreshold ?? 1.0;
        config.bloomIntensity = g.bloomIntensity ?? 0.0;

        // HSV quantisation: same always-assign treatment; off unless the pattern opts in.
        config.quantiseHue = g.quantiseHue ?? 0;
        config.quantiseSaturation = g.quantiseSaturation ?? 0;
        config.quantiseBrightness = g.quantiseBrightness ?? 0;

        // Audio playhead: always-assign so a pattern omitting these keys resets to
        // the old behaviour (slices frozen at the audio of their birth) rather
        // than inheriting the previous pattern's scrub.
        config.audioCenterAge = g.audioCenterAge ?? 0;
        config.audioTimeScale = g.audioTimeScale ?? 1;
        config.audioScrollOffset = g.audioScrollOffset ?? 0;

        // Particle force field: always-assign with the GeomConfig defaults so
        // patterns that omit these keys don't inherit from the previous pattern.
        config.particleNoiseScale = g.particleNoiseScale ?? 0.3;
        config.particleForceStrength = g.particleForceStrength ?? 3;
        config.particleRampTime = g.particleRampTime ?? 6.0;
        config.particleDamping = g.particleDamping ?? 0.1;
        config.particleNoiseTimeScale = g.particleNoiseTimeScale ?? 1;
        config.particleMinSize = g.particleMinSize ?? 0.3;
        config.particleShrinkTime = g.particleShrinkTime ?? 5.0;

        if (g.translationPerSecond) {
            config.translationPerSecond.set(...g.translationPerSecond);
        }
        if (g.rotationPerSecond) {
            config.rotationPerSecond.set(...g.rotationPerSecond);
        }
        if (g.scalingPerSecond) {
            config.scalingPerSecond.set(...g.scalingPerSecond);
        }
        if (g.cubeRotateAmount) {
            config.cubeRotateAmount.set(...g.cubeRotateAmount);
        }
        if (g.cubeSpinPerSecond) {
            config.cubeSpinPerSecond.set(...g.cubeSpinPerSecond);
        }
    }

    private applyAnimatorConfigs(pattern: GeomPattern): void {
        const configs: { [name: string]: Partial<InterpolatorConfig> } = {};
        for (const [name, def] of Object.entries(pattern.animators)) {
            configs[name] = {
                interpolationPeriodMin: def.interpolationPeriodMin,
                interpolationPeriodMax: def.interpolationPeriodMax,
                shuffler: def.shuffler,
            };
        }
        this.geomContainer.animator.applyAnimatorConfigs(configs);
    }
}
