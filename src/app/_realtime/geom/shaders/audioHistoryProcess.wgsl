// Audio history processing compute shader.
//
// Reads the raw audio ring buffer (append-only, written one slot per 1/60s by
// AudioHistoryService) and writes a LINEAR, age-ordered copy:
//
//   processed[0]   = now
//   processed[i]   = i/SAMPLE_RATE seconds ago
//   processed[N-1] = oldest retained sample
//
// Doing the un-ringing here means every downstream consumer indexes by plain
// age with no modular arithmetic, and any future blur / warp / scale becomes an
// ordinary linear-array operation.
//
// IMPORTANT: this pass is non-destructive by design. It always reads `history`
// and writes `processed`. Never process the history buffer in place - a filter
// re-applied to its own output every frame compounds, and the whole record
// flattens to a constant within a couple of seconds.

struct AudioSample {
    a: vec4<f32>, // x=momentary, y=halfSecond,   z=second,  w=fiveSecond
    b: vec4<f32>, // x=tenSecond, y=thirtySecond, z=flicker, w=pulse
    c: vec4<f32>, // x=vibe,      y=mood,         z=spare0,  w=spare1
}

struct ProcessUniforms {
    // x = head slot (index of the newest sample in `history`)
    // y = history length N
    // z, w = reserved
    counts: vec4<u32>,
    // Reserved for the processing chain (blur radius, warp amount, scale, ...).
    params: vec4<f32>,
}

@group(0) @binding(0) var<storage, read>       history: array<AudioSample>;
@group(0) @binding(1) var<storage, read_write> processed: array<AudioSample>;
@group(0) @binding(2) var<uniform>             uniforms: ProcessUniforms;

// Fetch by age index (0 = newest), resolving the ring offset. Clamped, so reads
// past the end of the record repeat the oldest sample rather than wrapping
// around into the future.
fn sampleByAge(ageIndex: u32) -> AudioSample {
    let n = uniforms.counts.y;
    let head = uniforms.counts.x;
    let clamped = min(ageIndex, n - 1u);
    return history[(head + n - clamped) % n];
}

@compute @workgroup_size(256)
fn main(@builtin(global_invocation_id) globalId: vec3<u32>) {
    let i = globalId.x;
    if (i >= uniforms.counts.y) {
        return;
    }

    // Pass-through for now. A blur/warp/scale chain drops in here: read as many
    // sampleByAge() taps as it needs (all from `history`, so nothing compounds)
    // and combine them into the single value written below.
    processed[i] = sampleByAge(i);
}
