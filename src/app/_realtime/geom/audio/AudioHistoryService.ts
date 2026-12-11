import AudioCapture from "_realtime/engine/systems/AudioCapture";
import audioHistoryProcessShader from "_realtime/geom/shaders/audioHistoryProcess.wgsl";

/** Channel slots per sample: 3 × vec4<f32> (10 channels used, 2 spare). */
const SAMPLE_FLOATS = 12;
const SAMPLE_STRUCT_SIZE = SAMPLE_FLOATS * 4; // 48 bytes

/**
 * Fixed recording rate. Deliberately decoupled from the display refresh rate:
 * the head advances by `dt * SAMPLE_RATE` slots (fractionally accumulated), not
 * by one slot per frame. Recording one-slot-per-frame would make the buffer's
 * time axis frame-rate dependent — on a 144 Hz display a slice with age 1s would
 * read the sample from 0.42s ago — and every age→index conversion downstream
 * assumes a fixed rate.
 */
export const AUDIO_SAMPLE_RATE = 60;

/** 5000 slots @ 60 Hz ≈ 83 seconds of history. 5000 × 48 B = 240 KB per buffer. */
export const AUDIO_HISTORY_LENGTH = 5000;

/**
 * Owns the GPU-side audio history: a raw append-only ring written by the CPU,
 * plus the linear age-ordered copy that slices actually sample.
 *
 * Each frame the geom entity calls:
 *   1. update(deltaTime) — append the current AudioCapture reading
 *   2. dispatch(encoder) — encode the un-ring/processing pass
 *
 * The raw ring is never mutated by the GPU, so any processing added to
 * audioHistoryProcess.wgsl regenerates from pristine data each frame instead of
 * compounding on its own output.
 */
export default class AudioHistoryService {
    readonly historyLength: number;
    readonly sampleRate: number;

    private device: GPUDevice;
    private historyBuffer: GPUBuffer;
    private _processedBuffer: GPUBuffer;
    private uniformBuffer: GPUBuffer;

    private pipeline: GPUComputePipeline | null = null;
    private bindGroup: GPUBindGroup | null = null;

    /** Slot holding the newest sample. */
    private head = 0;
    /** Leftover fractional slot, carried between frames so the rate never drifts. */
    private slotAccumulator = 0;

    /** Scratch for the writeBuffer upload; grown on demand. */
    private uploadScratch = new Float32Array(SAMPLE_FLOATS * 8);
    private uniformScratch = new ArrayBuffer(32);

    constructor(
        device: GPUDevice,
        historyLength: number = AUDIO_HISTORY_LENGTH,
        sampleRate: number = AUDIO_SAMPLE_RATE
    ) {
        this.device = device;
        this.historyLength = historyLength;
        this.sampleRate = sampleRate;

        const byteSize = historyLength * SAMPLE_STRUCT_SIZE;

        this.historyBuffer = device.createBuffer({
            size: byteSize,
            usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
        });

        this._processedBuffer = device.createBuffer({
            size: byteSize,
            usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
        });

        this.uniformBuffer = device.createBuffer({
            size: 32, // counts vec4<u32> + params vec4<f32>
            usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
        });

        this.buildPipeline();
    }

    /** Age-ordered audio, index 0 = now. Bound by the slice audio pass. */
    get processedBuffer(): GPUBuffer {
        return this._processedBuffer;
    }

    /**
     * Append the current audio reading, advancing the head by however many
     * 1/sampleRate slots have elapsed. Usually 1 at 60 fps; 0 on some frames at
     * 144 Hz; 2-3 after a slow frame. Slots skipped inside one frame repeat the
     * current reading — we have no finer-grained data than AudioCapture's own
     * per-frame pump, and the rate matters more than the redundancy.
     */
    update(deltaTime: number): void {
        this.slotAccumulator += deltaTime * this.sampleRate;
        let slots = Math.floor(this.slotAccumulator);
        if (slots <= 0) return;
        this.slotAccumulator -= slots;

        // A long stall (tab restore, breakpoint) shouldn't rewrite the ring more
        // than once — anything beyond a full lap is invisible anyway.
        slots = Math.min(slots, this.historyLength);

        const needed = slots * SAMPLE_FLOATS;
        if (this.uploadScratch.length < needed) {
            this.uploadScratch = new Float32Array(needed);
        }
        const scratch = this.uploadScratch;

        const audio = AudioCapture.instance;
        for (let i = 0; i < slots; i++) {
            const o = i * SAMPLE_FLOATS;
            scratch[o + 0] = audio.momentary;
            scratch[o + 1] = audio.halfSecond;
            scratch[o + 2] = audio.second;
            scratch[o + 3] = audio.fiveSecond;
            scratch[o + 4] = audio.tenSecond;
            scratch[o + 5] = audio.thirtySecond;
            scratch[o + 6] = audio.flicker;
            scratch[o + 7] = audio.pulse;
            scratch[o + 8] = audio.vibe;
            scratch[o + 9] = audio.mood;
            scratch[o + 10] = 0; // spare
            scratch[o + 11] = 0; // spare
        }

        // Write forward from the slot after the current head, splitting at the
        // ring wrap (at most two uploads).
        const start = (this.head + 1) % this.historyLength;
        const firstRun = Math.min(slots, this.historyLength - start);

        this.device.queue.writeBuffer(
            this.historyBuffer,
            start * SAMPLE_STRUCT_SIZE,
            scratch,
            0,
            firstRun * SAMPLE_FLOATS
        );

        if (slots > firstRun) {
            this.device.queue.writeBuffer(
                this.historyBuffer,
                0,
                scratch,
                firstRun * SAMPLE_FLOATS,
                (slots - firstRun) * SAMPLE_FLOATS
            );
        }

        this.head = (this.head + slots) % this.historyLength;
    }

    /** Encode the un-ring/processing pass into the supplied command encoder. */
    dispatch(encoder: GPUCommandEncoder): void {
        if (!this.pipeline || !this.bindGroup) return;

        const counts = new Uint32Array(this.uniformScratch, 0, 4);
        counts[0] = this.head >>> 0;
        counts[1] = this.historyLength >>> 0;
        this.device.queue.writeBuffer(this.uniformBuffer, 0, this.uniformScratch);

        const pass = encoder.beginComputePass();
        pass.setPipeline(this.pipeline);
        pass.setBindGroup(0, this.bindGroup);
        pass.dispatchWorkgroups(Math.ceil(this.historyLength / 256));
        pass.end();
    }

    destroy(): void {
        this.historyBuffer.destroy();
        this._processedBuffer.destroy();
        this.uniformBuffer.destroy();
    }

    private buildPipeline(): void {
        // eslint-disable-next-line @next/next/no-assign-module-variable
        const module = this.device.createShaderModule({ code: audioHistoryProcessShader });
        this.pipeline = this.device.createComputePipeline({
            layout: "auto",
            compute: { module, entryPoint: "main" },
        });

        this.bindGroup = this.device.createBindGroup({
            layout: this.pipeline.getBindGroupLayout(0),
            entries: [
                { binding: 0, resource: { buffer: this.historyBuffer } },
                { binding: 1, resource: { buffer: this._processedBuffer } },
                { binding: 2, resource: { buffer: this.uniformBuffer } },
            ],
        });
    }
}
