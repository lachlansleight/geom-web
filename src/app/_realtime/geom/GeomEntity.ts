import * as THREE from "three";
import RealtimeEntity from "_realtime/engine/entities/realtimeEntity";
import GlobalApp from "_realtime/engine/systems/GlobalApp";
import FloorProbeService from "_realtime/camera/FloorProbeService";
import TunnelPolylineService from "./TunnelPolylineService";
import AudioHistoryService from "./audio/AudioHistoryService";
import AudioCapture from "_realtime/engine/systems/AudioCapture";
import {
    DEFAULT_AUDIO_MODULATION,
    PASSTHROUGH_MODULATION,
    flickerToBrightness,
    packSliceAudioUniforms,
    SLICE_AUDIO_UNIFORM_BYTES,
    SLICE_AUDIO_UNIFORM_FLOATS,
} from "./audio/audioModulation";

// Import shader sources as strings
import sliceSetNowShader from "./shaders/sliceSetNow.wgsl";
import sliceTransformPerSecondShader from "./shaders/sliceTransformPerSecond.wgsl";
import sliceOffsetPerSecondShader from "./shaders/sliceOffsetPerSecond.wgsl";
import vertexGenerationShader from "./shaders/vertexGeneration.wgsl";
import particleForceShader from "./shaders/particleForce.wgsl";
import sliceAudioShader from "./shaders/sliceAudio.wgsl";
import geomRenderShader from "./shaders/geomRender.wgsl";
import bloomShader from "./shaders/bloom.wgsl";
import nowMarkerShader from "./shaders/nowMarker.wgsl";

// Struct sizes (in bytes) - must match WGSL
const SLICE_STRUCT_SIZE = 176; // 128 (transform + live params) + 48 (3 × vec4 pre-audio base)
const VERTEX_STRUCT_SIZE = 48; // 12 + 12 + 12 + 8 + 4 = 48
const PARTICLE_STRUCT_SIZE = 32; // 2 × vec4<f32> (offset, velocity)
const TRIANGLES_PER_SLICE = 512; // 64 cubes × 4 faces × 2 tris

// HDR scene + bloom chain render target format
const HDR_FORMAT: GPUTextureFormat = "rgba16float";
const BLOOM_BLUR_PASSES = 4;

// Marker rings: 12 quads (4 outer walls + 2 × 4 end-cap quads) × 6 verts — must match nowMarker.wgsl
const NOW_MARKER_VERTEX_COUNT = 12 * 6;
/** Marker ring length at zero flicker, as a fraction of its full (flicker = 1) length. */
const NOW_MARKER_MIN_LENGTH_SCALE = 0.25;
const MAX_CUBES_PER_SLICE = 64;

/** HSL (all components 0-1, hue wraps) → RGB triple written into `out` at `offset`. */
function writeHslAsRgb(hsl: THREE.Vector3, out: Float32Array, offset: number): void {
    const h = ((hsl.x % 1) + 1) % 1;
    const s = Math.min(1, Math.max(0, hsl.y));
    const l = Math.min(1, Math.max(0, hsl.z));
    const a = s * Math.min(l, 1 - l);
    const channel = (n: number) => {
        const k = (n + h * 12) % 12;
        return l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1));
    };
    out[offset + 0] = channel(0);
    out[offset + 1] = channel(8);
    out[offset + 2] = channel(4);
}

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
    // Debug: rectangular rings collaring each cube of the slice of a given age (see nowMarker.wgsl)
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
    sliceCount: 200,
    cubeCount: 32,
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
    huePerSecond: 0.1,
    saturationPerSecond: 0,
    brightnessPerSecond: 0,
    cubeFillPerSecond: 0,
    cubeHeightPerSecond: 0,
    cubeSpinPerSecond: new THREE.Vector3(0, 0, 0),
    metallic: 0.0,
    smoothness: 0.5,
    opacity: 1.0,
    dissolveMin: 2.0,
    dissolveMax: 5.0,
    noiseScale: 0.8,
    noiseStrength: 0.5,
    dissolveForwardBias: 0.7,
    particleNoiseScale: 0.5,
    particleForceStrength: 0.3,
    particleRampTime: 8.0,
    particleDamping: 0.0,
    particleNoiseTimeScale: 0.15,
    particleMinSize: 0.1,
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

export default class GeomEntity extends RealtimeEntity {
    config: GeomConfig;

    // WebGPU resources
    private device: GPUDevice | null = null;
    private context: GPUCanvasContext | null = null;
    private canvas: HTMLCanvasElement | null = null;
    private presentationFormat: GPUTextureFormat = "bgra8unorm";

    // Buffers
    private sliceBuffer: GPUBuffer | null = null;
    private vertexBuffer: GPUBuffer | null = null;
    private particleBuffer: GPUBuffer | null = null;

    // Compute pipelines
    private setNowPipeline: GPUComputePipeline | null = null;
    private transformPerSecondPipeline: GPUComputePipeline | null = null;
    private offsetPerSecondPipeline: GPUComputePipeline | null = null;
    private vertexGenPipeline: GPUComputePipeline | null = null;
    private particleForcePipeline: GPUComputePipeline | null = null;
    private sliceAudioPipeline: GPUComputePipeline | null = null;

    // Render pipeline
    private renderPipeline: GPURenderPipeline | null = null;
    private depthTexture: GPUTexture | null = null;

    // Bloom pipeline (HDR scene target + bright pass + Kawase blur + composite)
    private hdrTexture: GPUTexture | null = null;
    private bloomTextureA: GPUTexture | null = null;
    private bloomTextureB: GPUTexture | null = null;
    private hdrView: GPUTextureView | null = null;
    private bloomViewA: GPUTextureView | null = null;
    private bloomViewB: GPUTextureView | null = null;
    private bloomSampler: GPUSampler | null = null;
    private brightPassPipeline: GPURenderPipeline | null = null;
    private blurPipeline: GPURenderPipeline | null = null;
    private compositePipeline: GPURenderPipeline | null = null;
    private brightPassUniformBuffer: GPUBuffer | null = null;
    private compositeUniformBuffer: GPUBuffer | null = null;
    private blurOffsetBuffers: GPUBuffer[] = [];
    private brightPassBindGroup: GPUBindGroup | null = null;
    private blurBindGroups: GPUBindGroup[] = [];
    private compositeBindGroup: GPUBindGroup | null = null;

    // Marker rings (debug reference collaring the cubes of the slice of a given age)
    private nowMarkerPipeline: GPURenderPipeline | null = null;
    private nowMarkerUniformBuffer: GPUBuffer | null = null;
    private nowMarkerBindGroup: GPUBindGroup | null = null;
    private nowMarkerScratch = new Float32Array(32);
    private nowMarkerScratchU32 = new Uint32Array(this.nowMarkerScratch.buffer);
    /** CPU mirror of each slice's setTime (params.z), so a slice can be found by age without a readback. */
    private sliceSetTimes = new Float64Array(0);

    // Uniform buffers
    private setNowUniformBuffer: GPUBuffer | null = null;
    private transformPerSecondUniformBuffer: GPUBuffer | null = null;
    private offsetPerSecondUniformBuffer: GPUBuffer | null = null;
    private vertexGenUniformBuffer: GPUBuffer | null = null;
    private particleForceUniformBuffer: GPUBuffer | null = null;
    private renderUniformBuffer: GPUBuffer | null = null;
    private sliceAudioUniformBuffer: GPUBuffer | null = null;

    // Bind groups
    private setNowBindGroup: GPUBindGroup | null = null;
    private transformPerSecondBindGroup: GPUBindGroup | null = null;
    private offsetPerSecondBindGroup: GPUBindGroup | null = null;
    private vertexGenBindGroup: GPUBindGroup | null = null;
    private particleForceBindGroup: GPUBindGroup | null = null;
    private renderBindGroup: GPUBindGroup | null = null;
    private sliceAudioBindGroup: GPUBindGroup | null = null;

    // Rolling audio history + its age-ordered copy, sampled per-slice by sliceAudio.
    private _audioHistory: AudioHistoryService | null = null;
    private sliceAudioScratch = new Float32Array(SLICE_AUDIO_UNIFORM_FLOATS);

    // Floor probe (CPU-readable XY/radius for the slice closest to a target Z)
    private _floorProbe: FloorProbeService | null = null;
    /** World Z plane the probe samples against. Defaults to 60 (floor-follow rail). */
    floorProbeCameraZ: number = 60;

    /** Multi-Z floor samples for debug polyline (same GPU logic as floor probe). */
    private _tunnelPolyline: TunnelPolylineService | null = null;

    // State
    private currentSlice: number = 0;
    private isInitialized: boolean = false;
    private time: number = 0;
    private autoSlice: boolean = true;
    private sliceInterval: number = 2;
    private frameCount: number = 0;
    private holdRadiusAtZero: boolean = true;

    // Debug
    private debugMode: boolean = true;
    private debugFrameInterval: number = 120; // Log every N frames
    private debugStagingBuffer: GPUBuffer | null = null;
    private debugReadbackPending: boolean = false;

    constructor(config: Partial<GeomConfig> = {}) {
        super();
        this.config = { ...DEFAULT_CONFIG, ...config };
    }

    /** Latest GPU-probed floor sample for the current camera Z plane (1 frame stale). */
    get floorProbe(): FloorProbeService | null {
        return this._floorProbe;
    }

    /** Float32 packed vec4 per Z sample: x, y, sampleZ, exists (~1 frame stale). */
    get tunnelPolylineLatest(): Float32Array | null {
        return this._tunnelPolyline?.latest ?? null;
    }

    async init(): Promise<void> {
        super.init();

        // Check WebGPU support
        if (!navigator.gpu) {
            console.error("WebGPU not supported in this browser");
            return;
        }

        const adapter = await navigator.gpu.requestAdapter();
        if (!adapter) {
            console.error("Failed to get WebGPU adapter");
            return;
        }

        this.device = await adapter.requestDevice();
        if (!this.device) {
            console.error("Failed to get WebGPU device");
            return;
        }

        // Create overlay canvas for WebGPU rendering
        this.createCanvas();
        if (!this.canvas || !this.context) {
            console.error("Failed to create WebGPU canvas");
            return;
        }

        // Create buffers
        this.createBuffers();

        // Audio history (must exist before bind groups — sliceAudio binds its
        // processed buffer)
        this._audioHistory = new AudioHistoryService(this.device);

        // Create pipelines
        await this.createComputePipelines();
        await this.createRenderPipeline();

        // Create bind groups
        this.createBindGroups();

        // Initialize slice buffer with empty slices
        this.initializeSliceBuffer();

        // Floor probe (must come after sliceBuffer exists)
        if (this.sliceBuffer) {
            this._floorProbe = new FloorProbeService(
                this.device,
                this.sliceBuffer,
                this.config.sliceCount
            );
            this._floorProbe.setCameraZ(this.floorProbeCameraZ);

            this._tunnelPolyline = new TunnelPolylineService(
                this.device,
                this.sliceBuffer,
                this.config.sliceCount
            );
        }

        this.isInitialized = true;
        console.log("GeomEntity initialized with WebGPU");

        if (this.debugMode) {
            console.log("=== GEOM ENTITY INIT DEBUG ===");
            console.log("Slice count:", this.config.sliceCount);
            console.log("Cube count:", this.config.cubeCount);
            console.log("Slice buffer size:", this.config.sliceCount * SLICE_STRUCT_SIZE, "bytes");
            console.log(
                "Vertex buffer size:",
                this.config.sliceCount * 64 * 24 * VERTEX_STRUCT_SIZE,
                "bytes"
            );
            console.log("Presentation format:", this.presentationFormat);
            console.log("Pipelines created:", {
                setNow: !!this.setNowPipeline,
                transformPerSecond: !!this.transformPerSecondPipeline,
                offsetPerSecond: !!this.offsetPerSecondPipeline,
                vertexGen: !!this.vertexGenPipeline,
                render: !!this.renderPipeline,
            });
            console.log("Bind groups created:", {
                setNow: !!this.setNowBindGroup,
                transformPerSecond: !!this.transformPerSecondBindGroup,
                offsetPerSecond: !!this.offsetPerSecondBindGroup,
                vertexGen: !!this.vertexGenBindGroup,
                render: !!this.renderBindGroup,
            });
        }
    }

    private createCanvas(): void {
        // Create a canvas that overlays the Three.js canvas
        this.canvas = document.createElement("canvas");
        this.canvas.style.position = "fixed";
        this.canvas.style.top = "0";
        this.canvas.style.left = "0";
        this.canvas.style.width = "100%";
        this.canvas.style.height = "100%";
        this.canvas.style.pointerEvents = "none";
        this.canvas.style.zIndex = "1";

        // Get dimensions - prefer config values, then window, then fallback
        const width =
            this.config.initialWidth ||
            window.innerWidth ||
            document.documentElement.clientWidth ||
            800;
        const height =
            this.config.initialHeight ||
            window.innerHeight ||
            document.documentElement.clientHeight ||
            600;
        this.canvas.width = width;
        this.canvas.height = height;

        console.log(`GeomEntity canvas created with dimensions: ${width}x${height}`);

        document.body.appendChild(this.canvas);

        this.context = this.canvas.getContext("webgpu");
        if (!this.context || !this.device) return;

        this.presentationFormat = navigator.gpu.getPreferredCanvasFormat();
        this.context.configure({
            device: this.device,
            format: this.presentationFormat,
            alphaMode: "premultiplied",
        });

        // Handle resize
        const handleResize = () => {
            if (this.canvas && this.context && this.device) {
                const newWidth = window.innerWidth || document.documentElement.clientWidth || 800;
                const newHeight =
                    window.innerHeight || document.documentElement.clientHeight || 600;
                if (newWidth > 0 && newHeight > 0) {
                    this.canvas.width = newWidth;
                    this.canvas.height = newHeight;
                    this.recreateRenderTargets();
                }
            }
        };

        window.addEventListener("resize", handleResize);

        // Also trigger resize once on next frame to catch any late dimension updates
        requestAnimationFrame(() => {
            handleResize();
        });
    }

    private recreateRenderTargets(): void {
        if (!this.device || !this.canvas) return;

        this.depthTexture?.destroy();
        this.hdrTexture?.destroy();
        this.bloomTextureA?.destroy();
        this.bloomTextureB?.destroy();

        const width = Math.max(1, this.canvas.width);
        const height = Math.max(1, this.canvas.height);

        this.depthTexture = this.device.createTexture({
            size: [width, height],
            format: "depth24plus",
            usage: GPUTextureUsage.RENDER_ATTACHMENT,
        });

        // HDR scene target — float so noise-color brightness factors > 1
        // survive into the bloom passes instead of clamping at the canvas.
        this.hdrTexture = this.device.createTexture({
            size: [width, height],
            format: HDR_FORMAT,
            usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
        });

        // Half-res ping-pong pair for the bright pass + Kawase blur.
        const halfWidth = Math.max(1, width >> 1);
        const halfHeight = Math.max(1, height >> 1);
        this.bloomTextureA = this.device.createTexture({
            size: [halfWidth, halfHeight],
            format: HDR_FORMAT,
            usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
        });
        this.bloomTextureB = this.device.createTexture({
            size: [halfWidth, halfHeight],
            format: HDR_FORMAT,
            usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
        });

        this.hdrView = this.hdrTexture.createView();
        this.bloomViewA = this.bloomTextureA.createView();
        this.bloomViewB = this.bloomTextureB.createView();

        // Bloom bind groups reference the old texture views — rebuild them.
        // No-ops during init (pipelines don't exist yet); createBindGroups
        // handles the first build.
        this.createBloomBindGroups();
    }

    private createBuffers(): void {
        if (!this.device) return;

        const sliceCount = this.config.sliceCount;
        const maxCubesPerSlice = 64;
        const verticesPerCube = 24;

        // Slice buffer
        this.sliceBuffer = this.device.createBuffer({
            size: sliceCount * SLICE_STRUCT_SIZE,
            usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC,
        });

        // Vertex buffer
        this.vertexBuffer = this.device.createBuffer({
            size: sliceCount * maxCubesPerSlice * verticesPerCube * VERTEX_STRUCT_SIZE,
            usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC,
        });

        // Particle state buffer (one particle per triangle)
        this.particleBuffer = this.device.createBuffer({
            size: sliceCount * TRIANGLES_PER_SLICE * PARTICLE_STRUCT_SIZE,
            usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
        });

        // Uniform buffers
        this.setNowUniformBuffer = this.device.createBuffer({
            size: 256, // Padded size
            usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
        });

        this.transformPerSecondUniformBuffer = this.device.createBuffer({
            size: 128,
            usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
        });

        this.offsetPerSecondUniformBuffer = this.device.createBuffer({
            size: 128,
            usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
        });

        this.vertexGenUniformBuffer = this.device.createBuffer({
            size: 128,
            usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
        });

        this.particleForceUniformBuffer = this.device.createBuffer({
            size: 80, // 5 × vec4<f32>
            usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
        });

        this.sliceAudioUniformBuffer = this.device.createBuffer({
            size: SLICE_AUDIO_UNIFORM_BYTES,
            usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
        });

        this.renderUniformBuffer = this.device.createBuffer({
            size: 128,
            usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
        });

        this.sliceSetTimes = new Float64Array(sliceCount);

        // Marker uniforms: viewProjection mat4 + colour/blend vec4 + slice ids vec4<u32>
        // + params vec4 + cubeRotate vec4
        this.nowMarkerUniformBuffer = this.device.createBuffer({
            size: 128,
            usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
        });

        // Bloom uniforms: per-frame bright-pass and composite params, plus one
        // static offset buffer per blur pass (BloomParams is a single vec4).
        this.brightPassUniformBuffer = this.device.createBuffer({
            size: 16,
            usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
        });
        this.compositeUniformBuffer = this.device.createBuffer({
            size: 16,
            usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
        });
        this.blurOffsetBuffers = [];
        for (let i = 0; i < BLOOM_BLUR_PASSES; i++) {
            const buffer = this.device.createBuffer({
                size: 16,
                usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
            });
            this.device.queue.writeBuffer(buffer, 0, new Float32Array([0, 0, 0, i + 0.5]));
            this.blurOffsetBuffers.push(buffer);
        }

        this.bloomSampler = this.device.createSampler({
            magFilter: "linear",
            minFilter: "linear",
            addressModeU: "clamp-to-edge",
            addressModeV: "clamp-to-edge",
        });

        // Depth + HDR + bloom render targets
        this.recreateRenderTargets();

        // Debug staging buffer for reading back data
        if (this.debugMode) {
            const maxReadbackSize = Math.max(
                sliceCount * SLICE_STRUCT_SIZE,
                sliceCount * maxCubesPerSlice * verticesPerCube * VERTEX_STRUCT_SIZE
            );
            this.debugStagingBuffer = this.device.createBuffer({
                size: maxReadbackSize,
                usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
            });
        }
    }

    private async createComputePipelines(): Promise<void> {
        if (!this.device) return;

        // SetNow pipeline
        const setNowModule = this.device.createShaderModule({
            code: sliceSetNowShader,
        });
        this.setNowPipeline = this.device.createComputePipeline({
            layout: "auto",
            compute: {
                module: setNowModule,
                entryPoint: "main",
            },
        });

        // TransformPerSecond pipeline
        const transformModule = this.device.createShaderModule({
            code: sliceTransformPerSecondShader,
        });
        this.transformPerSecondPipeline = this.device.createComputePipeline({
            layout: "auto",
            compute: {
                module: transformModule,
                entryPoint: "main",
            },
        });

        // OffsetPerSecond pipeline
        const offsetModule = this.device.createShaderModule({
            code: sliceOffsetPerSecondShader,
        });
        this.offsetPerSecondPipeline = this.device.createComputePipeline({
            layout: "auto",
            compute: {
                module: offsetModule,
                entryPoint: "main",
            },
        });

        // SliceAudio pipeline (runs after offsetPerSecond, before vertexGen)
        const sliceAudioModule = this.device.createShaderModule({
            code: sliceAudioShader,
        });
        this.sliceAudioPipeline = this.device.createComputePipeline({
            layout: "auto",
            compute: {
                module: sliceAudioModule,
                entryPoint: "main",
            },
        });

        // VertexGeneration pipeline
        const vertexGenModule = this.device.createShaderModule({
            code: vertexGenerationShader,
        });
        this.vertexGenPipeline = this.device.createComputePipeline({
            layout: "auto",
            compute: {
                module: vertexGenModule,
                entryPoint: "main",
            },
        });

        // ParticleForce pipeline
        const particleForceModule = this.device.createShaderModule({
            code: particleForceShader,
        });
        this.particleForcePipeline = this.device.createComputePipeline({
            layout: "auto",
            compute: {
                module: particleForceModule,
                entryPoint: "main",
            },
        });
    }

    private async createRenderPipeline(): Promise<void> {
        if (!this.device) return;

        const renderModule = this.device.createShaderModule({
            code: geomRenderShader,
        });

        this.renderPipeline = this.device.createRenderPipeline({
            layout: "auto",
            vertex: {
                module: renderModule,
                entryPoint: "vertexMain",
            },
            fragment: {
                module: renderModule,
                entryPoint: "fragmentMain",
                targets: [
                    {
                        // Scene renders to the HDR texture; the bloom composite
                        // pass writes to the canvas.
                        format: HDR_FORMAT,
                        blend: {
                            color: {
                                srcFactor: "src-alpha" as GPUBlendFactor,
                                dstFactor: "one-minus-src-alpha" as GPUBlendFactor,
                                operation: "add" as GPUBlendOperation,
                            },
                            alpha: {
                                srcFactor: "one" as GPUBlendFactor,
                                dstFactor: "one-minus-src-alpha" as GPUBlendFactor,
                                operation: "add" as GPUBlendOperation,
                            },
                        },
                    },
                ],
            },
            primitive: {
                topology: "triangle-list" as GPUPrimitiveTopology,
                cullMode: "none" as GPUCullMode, // Disable culling to debug gap issue
            },
            depthStencil: {
                depthWriteEnabled: true,
                depthCompare: "less" as GPUCompareFunction,
                format: "depth24plus" as GPUTextureFormat,
            },
        });

        // Marker rings — drawn in the same HDR pass as the tunnel, so they
        // depth-test against it and pick up bloom like everything else. (At
        // ages > 0 that means the slice's own cubes can cover them; that's
        // intended — they're a 3D reference, not an overlay.)
        const nowMarkerModule = this.device.createShaderModule({
            code: nowMarkerShader,
        });
        this.nowMarkerPipeline = this.device.createRenderPipeline({
            layout: "auto",
            vertex: { module: nowMarkerModule, entryPoint: "vertexMain" },
            fragment: {
                module: nowMarkerModule,
                entryPoint: "fragmentMain",
                targets: [{ format: HDR_FORMAT }],
            },
            primitive: {
                topology: "triangle-list" as GPUPrimitiveTopology,
                cullMode: "none" as GPUCullMode,
            },
            depthStencil: {
                depthWriteEnabled: true,
                depthCompare: "less" as GPUCompareFunction,
                format: "depth24plus" as GPUTextureFormat,
            },
        });

        // Bloom post-processing pipelines (fullscreen triangle, no blending —
        // the composite shader handles combining scene and glow itself).
        const bloomModule = this.device.createShaderModule({
            code: bloomShader,
        });

        this.brightPassPipeline = this.device.createRenderPipeline({
            layout: "auto",
            vertex: { module: bloomModule, entryPoint: "fullscreenVertex" },
            fragment: {
                module: bloomModule,
                entryPoint: "brightPassMain",
                targets: [{ format: HDR_FORMAT }],
            },
            primitive: { topology: "triangle-list" as GPUPrimitiveTopology },
        });

        this.blurPipeline = this.device.createRenderPipeline({
            layout: "auto",
            vertex: { module: bloomModule, entryPoint: "fullscreenVertex" },
            fragment: {
                module: bloomModule,
                entryPoint: "blurMain",
                targets: [{ format: HDR_FORMAT }],
            },
            primitive: { topology: "triangle-list" as GPUPrimitiveTopology },
        });

        this.compositePipeline = this.device.createRenderPipeline({
            layout: "auto",
            vertex: { module: bloomModule, entryPoint: "fullscreenVertex" },
            fragment: {
                module: bloomModule,
                entryPoint: "compositeMain",
                targets: [{ format: this.presentationFormat }],
            },
            primitive: { topology: "triangle-list" as GPUPrimitiveTopology },
        });
    }

    private createBloomBindGroups(): void {
        if (
            !this.device ||
            !this.bloomSampler ||
            !this.hdrView ||
            !this.bloomViewA ||
            !this.bloomViewB ||
            !this.brightPassPipeline ||
            !this.blurPipeline ||
            !this.compositePipeline ||
            !this.brightPassUniformBuffer ||
            !this.compositeUniformBuffer
        )
            return;

        this.brightPassBindGroup = this.device.createBindGroup({
            layout: this.brightPassPipeline.getBindGroupLayout(0),
            entries: [
                { binding: 0, resource: this.bloomSampler },
                { binding: 1, resource: this.hdrView },
                { binding: 2, resource: { buffer: this.brightPassUniformBuffer } },
            ],
        });

        // Blur ping-pong: bright pass fills A, then A→B, B→A, A→B, B→A.
        this.blurBindGroups = this.blurOffsetBuffers.map((buffer, i) =>
            this.device!.createBindGroup({
                layout: this.blurPipeline!.getBindGroupLayout(0),
                entries: [
                    { binding: 0, resource: this.bloomSampler! },
                    { binding: 1, resource: i % 2 === 0 ? this.bloomViewA! : this.bloomViewB! },
                    { binding: 2, resource: { buffer } },
                ],
            })
        );

        this.compositeBindGroup = this.device.createBindGroup({
            layout: this.compositePipeline.getBindGroupLayout(0),
            entries: [
                { binding: 0, resource: this.bloomSampler },
                { binding: 1, resource: this.hdrView },
                { binding: 2, resource: { buffer: this.compositeUniformBuffer } },
                { binding: 3, resource: this.bloomViewA },
            ],
        });
    }

    private createBindGroups(): void {
        if (!this.device || !this.sliceBuffer || !this.vertexBuffer) return;

        // SetNow bind group
        if (this.setNowPipeline && this.setNowUniformBuffer) {
            this.setNowBindGroup = this.device.createBindGroup({
                layout: this.setNowPipeline.getBindGroupLayout(0),
                entries: [
                    { binding: 0, resource: { buffer: this.sliceBuffer } },
                    { binding: 1, resource: { buffer: this.setNowUniformBuffer } },
                ],
            });
        }

        // TransformPerSecond bind group
        if (this.transformPerSecondPipeline && this.transformPerSecondUniformBuffer) {
            this.transformPerSecondBindGroup = this.device.createBindGroup({
                layout: this.transformPerSecondPipeline.getBindGroupLayout(0),
                entries: [
                    { binding: 0, resource: { buffer: this.sliceBuffer } },
                    { binding: 1, resource: { buffer: this.transformPerSecondUniformBuffer } },
                ],
            });
        }

        // OffsetPerSecond bind group
        if (this.offsetPerSecondPipeline && this.offsetPerSecondUniformBuffer) {
            this.offsetPerSecondBindGroup = this.device.createBindGroup({
                layout: this.offsetPerSecondPipeline.getBindGroupLayout(0),
                entries: [
                    { binding: 0, resource: { buffer: this.sliceBuffer } },
                    { binding: 1, resource: { buffer: this.offsetPerSecondUniformBuffer } },
                ],
            });
        }

        // VertexGen bind group
        if (
            this.sliceAudioPipeline &&
            this.sliceAudioUniformBuffer &&
            this.sliceBuffer &&
            this._audioHistory
        ) {
            this.sliceAudioBindGroup = this.device.createBindGroup({
                layout: this.sliceAudioPipeline.getBindGroupLayout(0),
                entries: [
                    { binding: 0, resource: { buffer: this.sliceBuffer } },
                    { binding: 1, resource: { buffer: this._audioHistory.processedBuffer } },
                    { binding: 2, resource: { buffer: this.sliceAudioUniformBuffer } },
                ],
            });
        }

        if (this.vertexGenPipeline && this.vertexGenUniformBuffer) {
            this.vertexGenBindGroup = this.device.createBindGroup({
                layout: this.vertexGenPipeline.getBindGroupLayout(0),
                entries: [
                    { binding: 0, resource: { buffer: this.sliceBuffer } },
                    { binding: 1, resource: { buffer: this.vertexBuffer } },
                    { binding: 2, resource: { buffer: this.vertexGenUniformBuffer } },
                ],
            });
        }

        // ParticleForce bind group
        if (this.particleForcePipeline && this.particleForceUniformBuffer && this.particleBuffer) {
            this.particleForceBindGroup = this.device.createBindGroup({
                layout: this.particleForcePipeline.getBindGroupLayout(0),
                entries: [
                    { binding: 0, resource: { buffer: this.sliceBuffer } },
                    { binding: 1, resource: { buffer: this.vertexBuffer } },
                    { binding: 2, resource: { buffer: this.particleBuffer } },
                    { binding: 3, resource: { buffer: this.particleForceUniformBuffer } },
                ],
            });
        }

        // Render bind group
        if (this.renderPipeline && this.renderUniformBuffer) {
            this.renderBindGroup = this.device.createBindGroup({
                layout: this.renderPipeline.getBindGroupLayout(0),
                entries: [
                    { binding: 0, resource: { buffer: this.vertexBuffer } },
                    { binding: 1, resource: { buffer: this.renderUniformBuffer } },
                ],
            });
        }

        // Marker bind group — reads slice transforms + pre-audio base fields
        // straight out of the slice buffer.
        if (this.nowMarkerPipeline && this.nowMarkerUniformBuffer) {
            this.nowMarkerBindGroup = this.device.createBindGroup({
                layout: this.nowMarkerPipeline.getBindGroupLayout(0),
                entries: [
                    { binding: 0, resource: { buffer: this.nowMarkerUniformBuffer } },
                    { binding: 1, resource: { buffer: this.sliceBuffer } },
                ],
            });
        }

        this.createBloomBindGroups();
    }

    private initializeSliceBuffer(): void {
        if (!this.device || !this.sliceBuffer) return;

        const sliceCount = this.config.sliceCount;
        const sliceData = new Float32Array(sliceCount * (SLICE_STRUCT_SIZE / 4));

        // Struct layout (176 bytes = 44 floats per slice):
        // offset 0-15: transform mat4x4 (16 floats)
        // offset 16-19: ringRadiusAndColor vec4 (xyz=HSV, w=radius)
        // offset 20-23: cubeSize vec4 (xyz=size, w=spread)
        // offset 24-27: cubeSpin vec4 (xyz=spin, w=radiusCrunch)
        // offset 28-31: params vec4 (x=cubeCount, y=exists, z=setTime, w=unused)
        // offset 32-35: baseRingRadiusAndColor vec4  (pre-audio, see sliceAudio.wgsl)
        // offset 36-39: baseCubeSize vec4
        // offset 40-43: baseCubeSpin vec4

        for (let i = 0; i < sliceCount; i++) {
            const offset = i * (SLICE_STRUCT_SIZE / 4);
            // Identity transform
            sliceData[offset + 0] = 1;
            sliceData[offset + 5] = 1;
            sliceData[offset + 10] = 1;
            sliceData[offset + 15] = 1;
            // ringRadiusAndColor: xyz=HSV(0,1,1), w=radius(0)
            sliceData[offset + 16] = 0; // hue
            sliceData[offset + 17] = 1; // saturation
            sliceData[offset + 18] = 1; // brightness
            sliceData[offset + 19] = 0; // radius
            // cubeSize: xyz=size(1,1,1), w=spread(1)
            sliceData[offset + 20] = 1;
            sliceData[offset + 21] = 1;
            sliceData[offset + 22] = 1;
            sliceData[offset + 23] = 1; // spread
            // cubeSpin: xyz=spin(0,0,0), w=radiusCrunch(1)
            sliceData[offset + 24] = 0;
            sliceData[offset + 25] = 0;
            sliceData[offset + 26] = 0;
            sliceData[offset + 27] = 1; // radiusCrunch
            // params: x=cubeCount, y=exists, z=setTime, w=unused
            sliceData[offset + 28] = this.config.cubeCount;
            sliceData[offset + 29] = 1; // exists = 1 (pre-fill buffer to avoid gap)
            sliceData[offset + 30] = 0; // setTime
            sliceData[offset + 31] = 0; // unused
            // Bases mirror the live values above
            sliceData[offset + 32] = 0; // hue
            sliceData[offset + 33] = 1; // saturation
            sliceData[offset + 34] = 1; // brightness
            sliceData[offset + 35] = 0; // radius
            sliceData[offset + 36] = 1;
            sliceData[offset + 37] = 1;
            sliceData[offset + 38] = 1;
            sliceData[offset + 39] = 1; // spread
            sliceData[offset + 40] = 0;
            sliceData[offset + 41] = 0;
            sliceData[offset + 42] = 0;
            sliceData[offset + 43] = 1; // radiusCrunch
        }

        this.device.queue.writeBuffer(this.sliceBuffer, 0, sliceData);
    }

    update(time: number, deltaTime: number): void {
        if (!this.isInitialized || !this.device) return;

        this.time = time;
        this.frameCount++;

        // Append this frame's audio reading to the rolling history
        this._audioHistory?.update(deltaTime);

        // Update uniforms and dispatch compute shaders
        this.updateSetNowUniforms(deltaTime);
        this.updateTransformPerSecondUniforms(deltaTime);
        this.updateOffsetPerSecondUniforms(deltaTime);
        this.updateVertexGenUniforms();
        this.updateParticleForceUniforms(deltaTime);
        this.updateSliceAudioUniforms();

        // Dispatch compute shaders
        this.dispatchCompute();

        // Render
        this.render();

        // Debug logging
        // if (this.debugMode && this.frameCount % this.debugFrameInterval === 0 && !this.debugReadbackPending) {
        //     this.debugLogRenderState();
        //     this.debugReadbackPending = true;
        //     this.debugReadbackAll().catch(console.error).finally(() => {
        //         this.debugReadbackPending = false;
        //     });
        // }
        // console.log(this.currentSlice);

        // Auto-slice
        if (this.autoSlice && this.frameCount % this.sliceInterval === 0) {
            this.currentSlice = (this.currentSlice + 1) % Math.floor(this.config.sliceCount * 0.75);
            this.holdRadiusAtZero = false;
        }
    }

    private updateSetNowUniforms(deltaTime: number): void {
        if (!this.device || !this.setNowUniformBuffer) return;

        // Build current transform matrix
        const position = this.object3D.position;
        const rotation = this.object3D.quaternion;
        const scale = this.object3D.scale;

        const matrix = new THREE.Matrix4();
        matrix.compose(position, rotation, scale);

        // Layout matches WGSL SetNowUniforms struct with vec4 for alignment:
        // offset 0: mat4x4 currentTransform (16 floats = 64 bytes)
        // offset 16: currentRingColor vec4 (xyz = HSV, w = ringRadius)
        // offset 20: currentCubeSize vec4 (xyz = size, w = spread)
        // offset 24: currentCubeSpin vec4 (xyz = spin, w = radiusCrunch)
        // offset 28: params vec4 (x = unused, y = cubeCount, z = time, w = unused)
        // offset 32: currentSlice u32

        const data = new Float32Array(36); // 33 floats needed, round up to 36

        // mat4x4 (16 floats)
        matrix.toArray(data, 0);

        // currentRingColor vec4 (offset 16): xyz=HSV, w=radius
        data[16] = this.config.hue;
        data[17] = this.config.saturation;
        data[18] = this.config.brightness;
        data[19] = this.holdRadiusAtZero ? 0 : this.config.radius;

        // currentCubeSize vec4 (offset 20): xyz=size, w=spread
        data[20] = this.config.cubeFill;
        data[21] = this.config.cubeHeight;
        data[22] = 1.0; // z size (unused but set to 1)
        data[23] = this.config.spread;

        // currentCubeSpin vec4 (offset 24): xyz=spin(radians), w=radiusCrunch
        data[24] = (this.config.cubeSpin.x * Math.PI) / 180;
        data[25] = (this.config.cubeSpin.y * Math.PI) / 180;
        data[26] = (this.config.cubeSpin.z * Math.PI) / 180;
        data[27] = this.config.radiusCrunch;

        // params vec4 (offset 28): x=unused, y=cubeCount, z=time, w=unused
        data[28] = 0; // unused (but shader reads params.y for cubeCount)
        data[29] = this.config.cubeCount;
        data[30] = this.time;
        data[31] = 0;

        // currentSlice u32 (offset 32)
        const uint32View = new Uint32Array(data.buffer);
        uint32View[32] = this.currentSlice;

        this.device.queue.writeBuffer(this.setNowUniformBuffer, 0, data);

        // Mirror the setTime the shader stamps on this slice (params.z)
        if (this.currentSlice < this.sliceSetTimes.length) {
            this.sliceSetTimes[this.currentSlice] = this.time;
        }

        // Debug: log uniform data on first few frames
        if (this.debugMode && this.frameCount <= 3) {
            console.log("=== SET NOW UNIFORMS (frame " + this.frameCount + ") ===");
            console.log("currentSlice:", this.currentSlice);
            console.log("radius:", data[19]);
            console.log("color (HSV):", [data[16], data[17], data[18]]);
            console.log("cubeSize:", [data[20], data[21]]);
            console.log("spread:", data[23]);
            console.log("radiusCrunch:", data[27]);
            console.log("cubeCount:", data[29]);
            console.log("time:", data[30]);
        }
    }

    /**
     * Find the two slices bracketing `age` seconds (walking back from the
     * current slice, which is age 0) and write them into the marker uniform
     * scratch: slice ids at u32[20..21], blend factor at f32[19].
     *
     * The pair is two DIFFERENT neighbouring slices whenever a second one
     * exists — at age 0 (current + previous, blend 0) and when clamped to the
     * oldest slice that has been set (blend 1) — because the shader also takes
     * the strand direction from them.
     */
    private resolveNowMarkerSlices(age: number): void {
        const times = this.sliceSetTimes;
        // Same wrap point the auto-slice advance uses
        const wrap = Math.max(1, Math.floor(this.config.sliceCount * 0.75));
        const targetAge = Math.max(0, age);

        // The pair starts as (current, current) and slides back a slice at a time
        let younger = this.currentSlice;
        let youngerAge = 0;
        let older = younger;
        let olderAge = 0;

        for (let step = 1; step < wrap; step++) {
            const candidate = (((this.currentSlice - step) % wrap) + wrap) % wrap;
            const setTime = candidate < times.length ? times[candidate] : 0;
            if (!(setTime > 0)) break; // never set — nothing older exists yet
            const candidateAge = this.time - setTime;
            if (candidateAge < olderAge) break; // stale entry (slice count changed)
            younger = older;
            youngerAge = olderAge;
            older = candidate;
            olderAge = candidateAge;
            if (olderAge >= targetAge) break;
        }

        const span = olderAge - youngerAge;
        const blend = span > 0 ? Math.min(1, Math.max(0, (targetAge - youngerAge) / span)) : 0;

        this.nowMarkerScratch[19] = blend;
        this.nowMarkerScratchU32[20] = younger;
        this.nowMarkerScratchU32[21] = older;
        this.nowMarkerScratchU32[22] = 0;
        this.nowMarkerScratchU32[23] = 0;
    }

    private updateTransformPerSecondUniforms(deltaTime: number): void {
        if (!this.device || !this.transformPerSecondUniformBuffer) return;

        // Build per-second transform matrix
        const translation = this.config.translationPerSecond.clone().multiplyScalar(deltaTime);
        const rotationEuler = this.config.rotationPerSecond
            .clone()
            .multiplyScalar((deltaTime * Math.PI) / 180);
        const scaling = new THREE.Vector3(
            Math.pow(this.config.scalingPerSecond.x, deltaTime),
            Math.pow(this.config.scalingPerSecond.y, deltaTime),
            Math.pow(this.config.scalingPerSecond.z, deltaTime)
        );

        const matrix = new THREE.Matrix4();
        const quat = new THREE.Quaternion().setFromEuler(
            new THREE.Euler(rotationEuler.x, rotationEuler.y, rotationEuler.z)
        );
        matrix.compose(translation, quat, scaling);

        const data = new Float32Array(32);
        matrix.toArray(data, 0);
        const uint32View = new Uint32Array(data.buffer);
        uint32View[16] = this.currentSlice;
        uint32View[17] = this.config.sliceCount;

        this.device.queue.writeBuffer(this.transformPerSecondUniformBuffer, 0, data);
    }

    private updateOffsetPerSecondUniforms(deltaTime: number): void {
        if (!this.device || !this.offsetPerSecondUniformBuffer) return;

        const data = new Float32Array(32);
        data[0] = deltaTime;
        data[1] = this.config.radiusPerSecond;
        data[2] = this.config.spreadPerSecond;
        data[3] = 0; // padding
        data[4] = this.config.huePerSecond;
        data[5] = this.config.saturationPerSecond;
        data[6] = this.config.brightnessPerSecond;
        data[7] = 0; // padding
        data[8] = this.config.cubeFillPerSecond;
        data[9] = this.config.cubeHeightPerSecond;
        data[10] = 0;
        data[11] = 0; // padding
        data[12] = this.config.cubeSpinPerSecond.x;
        data[13] = this.config.cubeSpinPerSecond.y;
        data[14] = this.config.cubeSpinPerSecond.z;

        const uint32View = new Uint32Array(data.buffer);
        uint32View[15] = this.currentSlice;
        uint32View[16] = this.config.sliceCount;

        this.device.queue.writeBuffer(this.offsetPerSecondUniformBuffer, 0, data);
    }

    private updateVertexGenUniforms(): void {
        if (!this.device || !this.vertexGenUniformBuffer) return;

        // New layout (7 vec4s = 28 floats = 112 bytes):
        // cubeRotateAndCrunch: vec4 (xyz=cubeRotateAmount, w=endCrunchSlices)
        // timeAndSlices: vec4<u32> (x=currentSlice, y=sliceCount, z=minShowSlice, w=maxShowSlice)
        // offsetParams: vec4 (x=offsetFalloff, y=offsetRadius, z=time, w=unused)
        // offsetColor: vec4 (xyz=offsetColor, w=unused)
        // offsetSize: vec4 (xyz=offsetSize, w=unused)
        // offsetSpinAndSpread: vec4 (xyz=offsetSpin, w=offsetSpread)
        // quantise: vec4<u32> (x=quantiseHue, y=quantiseSaturation, z=quantiseBrightness, w=unused)

        const data = new Float32Array(28);

        // cubeRotateAndCrunch (offset 0)
        data[0] = this.config.cubeRotateAmount.x;
        data[1] = this.config.cubeRotateAmount.y;
        data[2] = this.config.cubeRotateAmount.z;
        data[3] = this.config.endCrunchSlices;

        // timeAndSlices (offset 4) - written as u32
        const uint32View = new Uint32Array(data.buffer);
        uint32View[4] = this.currentSlice;
        uint32View[5] = this.config.sliceCount;
        uint32View[6] = 0; // minShowSlice
        uint32View[7] = Math.floor(this.config.sliceCount * 0.75); // weird hack

        // offsetParams (offset 8)
        data[8] = 0; // offsetFalloff
        data[9] = 0; // offsetRadius
        data[10] = this.time;
        data[11] = 0; // unused

        // offsetColor (offset 12)
        data[12] = 0;
        data[13] = 0;
        data[14] = 0;
        data[15] = 0;

        // offsetSize (offset 16)
        data[16] = 0;
        data[17] = 0;
        data[18] = 0;
        data[19] = 0;

        // offsetSpinAndSpread (offset 20)
        data[20] = 0;
        data[21] = 0;
        data[22] = 0;
        data[23] = 0; // offsetSpread

        // quantise (offset 24) - written as u32, 0 = channel not quantised
        uint32View[24] = Math.max(0, Math.round(this.config.quantiseHue));
        uint32View[25] = Math.max(0, Math.round(this.config.quantiseSaturation));
        uint32View[26] = Math.max(0, Math.round(this.config.quantiseBrightness));
        uint32View[27] = 0;

        this.device.queue.writeBuffer(this.vertexGenUniformBuffer, 0, data);
    }

    private updateParticleForceUniforms(deltaTime: number): void {
        if (!this.device || !this.particleForceUniformBuffer) return;

        // 5 × vec4<f32> = 20 floats.
        const data = new Float32Array(20);

        // timeParams: x=time, y=dt, z=rampTime, w=forceStrength
        data[0] = this.time;
        data[1] = deltaTime;
        data[2] = this.config.particleRampTime;
        data[3] = this.config.particleForceStrength;

        // noiseParams: x=noiseScale, y=damping, z=noiseTimeScale, w=noiseColorStartAge
        data[4] = this.config.particleNoiseScale;
        data[5] = this.config.particleDamping;
        data[6] = this.config.particleNoiseTimeScale;
        data[7] = this.config.noiseColorStartAge;

        // shrinkParams: x=shrinkTime, y=minSize, z=noiseColorFadeAge, w=unused
        data[8] = this.config.particleShrinkTime;
        data[9] = this.config.particleMinSize;
        data[10] = this.config.noiseColorFadeAge;
        data[11] = 0;

        // translation: xyz=translation per second, w=unused
        data[12] = this.config.particleTranslationPerSecond.x;
        data[13] = this.config.particleTranslationPerSecond.y;
        data[14] = this.config.particleTranslationPerSecond.z;
        data[15] = 0;

        // noiseColorFactors: x=hue, y=saturation, z=brightness, w=unused
        data[16] = this.config.noiseHueFactor;
        data[17] = this.config.noiseSaturationFactor;
        data[18] = this.config.noiseBrightnessFactor;
        data[19] = 0;

        this.device.queue.writeBuffer(this.particleForceUniformBuffer, 0, data);
    }

    private updateSliceAudioUniforms(): void {
        if (!this.device || !this.sliceAudioUniformBuffer || !this._audioHistory) return;

        // With capture off there is nothing meaningful in the history, so every
        // target falls back to a pure pass-through of its base — the pass still
        // has to run, because the live fields are fully derived and would
        // otherwise never pick up offsetPerSecond's drift.
        const audioActive = AudioCapture.instance.active;

        const data = packSliceAudioUniforms(
            {
                centerAge: this.config.audioCenterAge,
                timeScale: this.config.audioTimeScale,
                scrollOffset: this.config.audioScrollOffset,
                time: this.time,
                sliceCount: this.config.sliceCount,
                historyLength: this._audioHistory.historyLength,
                sampleRate: this._audioHistory.sampleRate,
                modulation: audioActive ? DEFAULT_AUDIO_MODULATION : PASSTHROUGH_MODULATION,
                biasOffsets: audioActive ? { hue: this.config.audioHueOffset } : undefined,
            },
            this.sliceAudioScratch
        );

        this.device.queue.writeBuffer(this.sliceAudioUniformBuffer, 0, data);
    }

    private dispatchCompute(): void {
        if (!this.device) return;

        const commandEncoder = this.device.createCommandEncoder();

        // SetNow - single thread
        if (this.setNowPipeline && this.setNowBindGroup) {
            const pass = commandEncoder.beginComputePass();
            pass.setPipeline(this.setNowPipeline);
            pass.setBindGroup(0, this.setNowBindGroup);
            pass.dispatchWorkgroups(1);
            pass.end();
        }

        // TransformPerSecond - 256 threads per workgroup
        if (this.transformPerSecondPipeline && this.transformPerSecondBindGroup) {
            const pass = commandEncoder.beginComputePass();
            pass.setPipeline(this.transformPerSecondPipeline);
            pass.setBindGroup(0, this.transformPerSecondBindGroup);
            pass.dispatchWorkgroups(Math.ceil(this.config.sliceCount / 256));
            pass.end();
        }

        // OffsetPerSecond
        if (this.offsetPerSecondPipeline && this.offsetPerSecondBindGroup) {
            const pass = commandEncoder.beginComputePass();
            pass.setPipeline(this.offsetPerSecondPipeline);
            pass.setBindGroup(0, this.offsetPerSecondBindGroup);
            pass.dispatchWorkgroups(Math.ceil(this.config.sliceCount / 256));
            pass.end();
        }

        // Audio history: rebuild the age-ordered copy from the raw ring.
        this._audioHistory?.dispatch(commandEncoder);

        // SliceAudio - derives the live slice fields from their pre-audio bases.
        // Must run after offsetPerSecond (which drifts the bases) and before
        // vertexGen / floorProbe / tunnelPolyline, all of which read live fields
        // — the floor probe in particular reads the audio-modulated radius.
        if (this.sliceAudioPipeline && this.sliceAudioBindGroup) {
            const pass = commandEncoder.beginComputePass();
            pass.setPipeline(this.sliceAudioPipeline);
            pass.setBindGroup(0, this.sliceAudioBindGroup);
            pass.dispatchWorkgroups(Math.ceil(this.config.sliceCount / 256));
            pass.end();
        }

        // VertexGeneration - 64 threads per workgroup, one workgroup per slice
        if (this.vertexGenPipeline && this.vertexGenBindGroup) {
            const pass = commandEncoder.beginComputePass();
            pass.setPipeline(this.vertexGenPipeline);
            pass.setBindGroup(0, this.vertexGenBindGroup);
            pass.dispatchWorkgroups(this.config.sliceCount);
            pass.end();
        }

        // ParticleForce - one invocation per triangle, 64 per workgroup
        if (this.particleForcePipeline && this.particleForceBindGroup) {
            const pass = commandEncoder.beginComputePass();
            pass.setPipeline(this.particleForcePipeline);
            pass.setBindGroup(0, this.particleForceBindGroup);
            const totalTriangles = this.config.sliceCount * TRIANGLES_PER_SLICE;
            pass.dispatchWorkgroups(Math.ceil(totalTriangles / 64));
            pass.end();
        }

        // Floor probe - encoded into the same command buffer so it sees this
        // frame's slice transforms.
        if (this._floorProbe) {
            this._floorProbe.setCameraZ(this.floorProbeCameraZ);
            this._floorProbe.setSliceCount(this.config.sliceCount);
            this._floorProbe.dispatch(commandEncoder);
        }

        if (this._tunnelPolyline) {
            this._tunnelPolyline.setSliceCount(this.config.sliceCount);
            this._tunnelPolyline.dispatch(commandEncoder);
        }

        this.device.queue.submit([commandEncoder.finish()]);

        // Kick the async copy-out + map for the camera to consume next frame.
        if (this._floorProbe) {
            this._floorProbe.kickReadback();
        }
        if (this._tunnelPolyline) {
            this._tunnelPolyline.kickReadback();
        }
    }

    private render(): void {
        if (
            !this.device ||
            !this.context ||
            !this.renderPipeline ||
            !this.renderBindGroup ||
            !this.depthTexture ||
            !this.renderUniformBuffer ||
            !this.hdrView ||
            !this.brightPassPipeline ||
            !this.blurPipeline ||
            !this.compositePipeline ||
            !this.brightPassBindGroup ||
            !this.compositeBindGroup ||
            !this.brightPassUniformBuffer ||
            !this.compositeUniformBuffer
        )
            return;

        // Get camera matrices from Three.js
        const camera = GlobalApp.instance?.perspCam;
        if (!camera) return;

        camera.updateMatrixWorld();
        const viewMatrix = camera.matrixWorldInverse;
        const projMatrix = camera.projectionMatrix;
        const viewProjMatrix = new THREE.Matrix4().multiplyMatrices(projMatrix, viewMatrix);

        // Update render uniforms
        // Layout: viewProjection (16) + cameraAndTime (4) + materialParams (4) + dissolveParams (4) + cameraForward (4) = 32 floats = 128 bytes
        const renderData = new Float32Array(32);
        viewProjMatrix.toArray(renderData, 0);
        // cameraAndTime: xyz=cameraPosition, w=time
        renderData[16] = camera.position.x;
        renderData[17] = camera.position.y;
        renderData[18] = camera.position.z;
        renderData[19] = this.time;
        // materialParams: x=metallic, y=smoothness, z=opacity, w=dissolveForwardBias
        renderData[20] = this.config.metallic;
        renderData[21] = this.config.smoothness;
        renderData[22] = this.config.opacity;
        renderData[23] = this.config.dissolveForwardBias;
        // dissolveParams: x=dissolveMin, y=dissolveMax, z=noiseScale, w=noiseStrength
        renderData[24] = this.config.dissolveMin;
        renderData[25] = this.config.dissolveMax;
        renderData[26] = this.config.noiseScale;
        renderData[27] = this.config.noiseStrength;
        // cameraForward: xyz=forward direction, w=unused
        const fwd = new THREE.Vector3();
        camera.getWorldDirection(fwd);
        renderData[28] = fwd.x;
        renderData[29] = fwd.y;
        renderData[30] = fwd.z;
        renderData[31] = 0;

        this.device.queue.writeBuffer(this.renderUniformBuffer, 0, renderData);

        // Marker uniforms: viewProjection (16) + colour/blend (4) + slice ids (4 × u32)
        // + params (4) + cubeRotate (4)
        const drawNowMarkers =
            this.config.showNowMarkers &&
            !!this.nowMarkerPipeline &&
            !!this.nowMarkerBindGroup &&
            !!this.nowMarkerUniformBuffer;
        if (drawNowMarkers) {
            const markerData = this.nowMarkerScratch;
            viewProjMatrix.toArray(markerData, 0);
            writeHslAsRgb(this.config.nowMarkerColor, markerData, 16);

            // Pulse with the current flicker, on the same curve that sets the
            // slices' brightness: 0 = black and short, 1 = full colour and
            // length. With capture off the tunnel passes its base through
            // unmodulated, so the markers stay at full too.
            const audio = AudioCapture.instance;
            const level = audio.active
                ? Math.min(1, Math.max(0, flickerToBrightness(audio.flicker)))
                : 1;
            markerData[16] *= level;
            markerData[17] *= level;
            markerData[18] *= level;
            // params: x=ring length (flicker-scaled), y=extrudeDistance, zw=unused
            markerData[24] =
                this.config.nowMarkerLength *
                (NOW_MARKER_MIN_LENGTH_SCALE + (1 - NOW_MARKER_MIN_LENGTH_SCALE) * level);
            markerData[25] = this.config.nowMarkerExtrudeDistance;
            markerData[26] = 0;
            markerData[27] = 0;
            // cubeRotate: xyz=cubeRotateAmount — the rings rebuild each cube's
            // cross-section, so they need the same value vertexGen gets
            markerData[28] = this.config.cubeRotateAmount.x;
            markerData[29] = this.config.cubeRotateAmount.y;
            markerData[30] = this.config.cubeRotateAmount.z;
            markerData[31] = 0;

            // Following the audio centre puts the ring on the slice whose age
            // maps to offset 0 in sliceAudio's V-shaped playhead.
            this.resolveNowMarkerSlices(
                this.config.nowMarkerFollowAudioCenter
                    ? this.config.audioCenterAge
                    : this.config.nowMarkerAge
            );
            this.device.queue.writeBuffer(this.nowMarkerUniformBuffer!, 0, markerData);
        }

        // Bloom params: x=threshold, y=softKnee, z=intensity, w=blurOffset
        const threshold = this.config.bloomThreshold;
        this.device.queue.writeBuffer(
            this.brightPassUniformBuffer,
            0,
            new Float32Array([threshold, threshold * 0.5, 0, 0])
        );
        this.device.queue.writeBuffer(
            this.compositeUniformBuffer,
            0,
            new Float32Array([0, 0, this.config.bloomIntensity, 0])
        );

        const commandEncoder = this.device.createCommandEncoder();

        // 1. Scene → HDR texture
        const renderPass = commandEncoder.beginRenderPass({
            colorAttachments: [
                {
                    view: this.hdrView,
                    clearValue: { r: 0, g: 0, b: 0, a: 0 },
                    loadOp: "clear" as GPULoadOp,
                    storeOp: "store" as GPUStoreOp,
                },
            ],
            depthStencilAttachment: {
                view: this.depthTexture.createView(),
                depthClearValue: 1.0,
                depthLoadOp: "clear" as GPULoadOp,
                depthStoreOp: "store" as GPUStoreOp,
            },
        });

        renderPass.setPipeline(this.renderPipeline);
        renderPass.setBindGroup(0, this.renderBindGroup);

        // Draw all vertices
        const vertexCount = this.config.sliceCount * 64 * 24;
        renderPass.draw(vertexCount);

        // One marker ring per cube of the marked slice. Always draws the
        // max — the shader clips instances beyond that slice's own cube count.
        if (drawNowMarkers) {
            renderPass.setPipeline(this.nowMarkerPipeline!);
            renderPass.setBindGroup(0, this.nowMarkerBindGroup!);
            renderPass.draw(NOW_MARKER_VERTEX_COUNT, MAX_CUBES_PER_SLICE);
        }

        renderPass.end();

        // 2. Bright pass → half-res bloom A
        const brightPass = commandEncoder.beginRenderPass({
            colorAttachments: [
                {
                    view: this.bloomViewA!,
                    clearValue: { r: 0, g: 0, b: 0, a: 0 },
                    loadOp: "clear" as GPULoadOp,
                    storeOp: "store" as GPUStoreOp,
                },
            ],
        });
        brightPass.setPipeline(this.brightPassPipeline);
        brightPass.setBindGroup(0, this.brightPassBindGroup);
        brightPass.draw(3);
        brightPass.end();

        // 3. Kawase blur ping-pong (even pass count, so the result lands in A)
        for (let i = 0; i < this.blurBindGroups.length; i++) {
            const blurPass = commandEncoder.beginRenderPass({
                colorAttachments: [
                    {
                        view: i % 2 === 0 ? this.bloomViewB! : this.bloomViewA!,
                        clearValue: { r: 0, g: 0, b: 0, a: 0 },
                        loadOp: "clear" as GPULoadOp,
                        storeOp: "store" as GPUStoreOp,
                    },
                ],
            });
            blurPass.setPipeline(this.blurPipeline);
            blurPass.setBindGroup(0, this.blurBindGroups[i]);
            blurPass.draw(3);
            blurPass.end();
        }

        // 4. Composite scene + bloom → canvas
        const compositePass = commandEncoder.beginRenderPass({
            colorAttachments: [
                {
                    view: this.context.getCurrentTexture().createView(),
                    clearValue: { r: 0, g: 0, b: 0, a: 0 },
                    loadOp: "clear" as GPULoadOp,
                    storeOp: "store" as GPUStoreOp,
                },
            ],
        });
        compositePass.setPipeline(this.compositePipeline);
        compositePass.setBindGroup(0, this.compositeBindGroup);
        compositePass.draw(3);
        compositePass.end();

        this.device.queue.submit([commandEncoder.finish()]);
    }

    private async debugReadbackAll(): Promise<void> {
        await this.debugReadbackSliceBuffer();
        await this.debugReadbackVertexBuffer();
    }

    private async debugReadbackSliceBuffer(): Promise<void> {
        if (!this.device || !this.sliceBuffer || !this.debugStagingBuffer) return;

        const commandEncoder = this.device.createCommandEncoder();
        // Copy the entire slice buffer for debugging
        const readSize = this.config.sliceCount * SLICE_STRUCT_SIZE;
        commandEncoder.copyBufferToBuffer(
            this.sliceBuffer,
            0,
            this.debugStagingBuffer,
            0,
            readSize
        );
        this.device.queue.submit([commandEncoder.finish()]);

        await this.debugStagingBuffer.mapAsync(GPUMapMode.READ, 0, readSize);
        const data = new Float32Array(this.debugStagingBuffer.getMappedRange(0, readSize).slice(0));
        this.debugStagingBuffer.unmap();

        console.log("=== SLICE BUFFER DEBUG ===");
        console.log("Current slice:", this.currentSlice, "of", this.config.sliceCount);

        // Check slices around the current slice (where the gap might be)
        const checkSlices = [
            0,
            1,
            2, // Start of buffer
            this.currentSlice - 2,
            this.currentSlice - 1,
            this.currentSlice, // Around current
            this.currentSlice + 1,
            this.currentSlice + 2, // After current (oldest)
            this.config.sliceCount - 2,
            this.config.sliceCount - 1, // End of buffer
        ].filter(i => i >= 0 && i < this.config.sliceCount);

        for (const i of checkSlices) {
            const offset = i * (SLICE_STRUCT_SIZE / 4);
            console.log(`Slice ${i}:`, {
                radius: data[offset + 19]?.toFixed(2),
                exists: data[offset + 29],
                cubeCount: data[offset + 28],
                transform_w: data[offset + 15]?.toFixed(2), // Should be 1 for valid matrix
            });
        }

        // Count how many slices have exists=1 and valid radius
        let existsCount = 0;
        let validRadiusCount = 0;
        for (let i = 0; i < this.config.sliceCount; i++) {
            const offset = i * (SLICE_STRUCT_SIZE / 4);
            if (data[offset + 29] >= 0.5) existsCount++;
            if (data[offset + 19] > 0.1) validRadiusCount++;
        }
        console.log(`Slices with exists=1: ${existsCount}/${this.config.sliceCount}`);
        console.log(`Slices with valid radius: ${validRadiusCount}/${this.config.sliceCount}`);
    }

    private async debugReadbackVertexBuffer(): Promise<void> {
        if (!this.device || !this.vertexBuffer || !this.debugStagingBuffer) return;

        // Check vertices from different slices to find where the gap is
        const slicesToCheck = [
            0,
            1, // Start
            Math.floor(this.config.sliceCount * 0.25), // 25%
            Math.floor(this.config.sliceCount * 0.5), // 50%
            Math.floor(this.config.sliceCount * 0.75), // 75%
            this.currentSlice > 0 ? this.currentSlice - 1 : 0,
            this.currentSlice,
            (this.currentSlice + 1) % this.config.sliceCount,
            this.config.sliceCount - 1, // End
        ];

        console.log("=== VERTEX BUFFER DEBUG (checking multiple slices) ===");

        let validSlices = 0;
        let zeroSlices = 0;

        for (const sliceId of slicesToCheck) {
            // Vertex index for slice S, cube 0, vertex 0: (S * 64 + 0) * 24 + 0
            const vertexIndex = sliceId * 64 * 24;
            const byteOffset = vertexIndex * VERTEX_STRUCT_SIZE;
            const readSize = VERTEX_STRUCT_SIZE * 6; // Read first 6 vertices of this slice

            const commandEncoder = this.device.createCommandEncoder();
            commandEncoder.copyBufferToBuffer(
                this.vertexBuffer,
                byteOffset,
                this.debugStagingBuffer,
                0,
                readSize
            );
            this.device.queue.submit([commandEncoder.finish()]);

            await this.debugStagingBuffer.mapAsync(GPUMapMode.READ, 0, readSize);
            const data = new Float32Array(
                this.debugStagingBuffer.getMappedRange(0, readSize).slice(0)
            );
            this.debugStagingBuffer.unmap();

            const pos = [data[0], data[1], data[2]];
            const isZero =
                Math.abs(pos[0]) < 0.001 && Math.abs(pos[1]) < 0.001 && Math.abs(pos[2]) < 0.001;

            if (isZero) zeroSlices++;
            else validSlices++;

            console.log(
                `Slice ${sliceId}: pos=[${pos.map(v => v.toFixed(2)).join(", ")}] ${isZero ? "⚠️ ZERO" : "✓"}`
            );
        }

        console.log(
            `Summary: ${validSlices} valid, ${zeroSlices} zero positions out of ${slicesToCheck.length} checked`
        );

        // Also check transform matrices for the zero slices
        console.log("=== CHECKING TRANSFORMS FOR PROBLEM SLICES ===");
        const sliceData = await this.readSliceBuffer();
        if (sliceData) {
            for (const sliceId of slicesToCheck) {
                const offset = sliceId * (SLICE_STRUCT_SIZE / 4);
                const transformDiag = [
                    sliceData[offset + 0],
                    sliceData[offset + 5],
                    sliceData[offset + 10],
                    sliceData[offset + 15],
                ];
                const isIdentityish = transformDiag.every(
                    v => Math.abs(v - 1) < 0.0001 || Math.abs(v) < 0.0001
                );
                const hasNaN = transformDiag.some(v => isNaN(v));
                const hasInf = transformDiag.some(v => !isFinite(v));
                console.log(
                    `Slice ${sliceId} transform diag: [${transformDiag.map(v => v.toFixed(3)).join(", ")}] ${hasNaN ? "⚠️ NaN!" : ""} ${hasInf ? "⚠️ Inf!" : ""}`
                );
            }
        }
    }

    private async readSliceBuffer(): Promise<Float32Array | null> {
        if (!this.device || !this.sliceBuffer || !this.debugStagingBuffer) return null;

        const readSize = this.config.sliceCount * SLICE_STRUCT_SIZE;
        const commandEncoder = this.device.createCommandEncoder();
        commandEncoder.copyBufferToBuffer(
            this.sliceBuffer,
            0,
            this.debugStagingBuffer,
            0,
            readSize
        );
        this.device.queue.submit([commandEncoder.finish()]);

        await this.debugStagingBuffer.mapAsync(GPUMapMode.READ, 0, readSize);
        const data = new Float32Array(this.debugStagingBuffer.getMappedRange(0, readSize).slice(0));
        this.debugStagingBuffer.unmap();
        return data;
    }

    private debugLogRenderState(): void {
        const camera = GlobalApp.instance?.perspCam;
        if (!camera) {
            console.warn("DEBUG: No perspective camera available!");
            return;
        }

        console.log("=== RENDER STATE DEBUG ===");
        console.log("Camera position:", camera.position);
        console.log("Camera rotation:", camera.rotation);
        console.log("Canvas size:", this.canvas?.width, "x", this.canvas?.height);
        console.log("Current slice:", this.currentSlice);
        console.log("Total vertices to draw:", this.config.sliceCount * 64 * 24);
        console.log("Config:", {
            sliceCount: this.config.sliceCount,
            cubeCount: this.config.cubeCount,
            radius: this.config.radius,
            hue: this.config.hue,
        });
    }

    destroy(): void {
        // Clean up WebGPU resources
        this._floorProbe?.destroy();
        this._tunnelPolyline?.destroy();
        this._audioHistory?.destroy();
        this.sliceAudioUniformBuffer?.destroy();
        this.sliceBuffer?.destroy();
        this.vertexBuffer?.destroy();
        this.particleBuffer?.destroy();
        this.setNowUniformBuffer?.destroy();
        this.transformPerSecondUniformBuffer?.destroy();
        this.offsetPerSecondUniformBuffer?.destroy();
        this.vertexGenUniformBuffer?.destroy();
        this.particleForceUniformBuffer?.destroy();
        this.renderUniformBuffer?.destroy();
        this.depthTexture?.destroy();
        this.hdrTexture?.destroy();
        this.bloomTextureA?.destroy();
        this.bloomTextureB?.destroy();
        this.brightPassUniformBuffer?.destroy();
        this.compositeUniformBuffer?.destroy();
        this.nowMarkerUniformBuffer?.destroy();
        for (const buffer of this.blurOffsetBuffers) {
            buffer.destroy();
        }
        this.debugStagingBuffer?.destroy();

        // Remove canvas
        if (this.canvas && this.canvas.parentNode) {
            this.canvas.parentNode.removeChild(this.canvas);
        }

        super.destroy();
    }
}
