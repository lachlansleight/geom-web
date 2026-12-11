// Per-slice audio modulation compute shader.
//
// Runs over the whole slice buffer every frame, AFTER setNow / transformPerSecond
// / offsetPerSecond and BEFORE vertexGeneration / floorProbe / tunnelPolyline.
//
// Each slice reads one sample out of the age-ordered audio history. Which one is
// decided by the slice's own age relative to `centerAge`:
//
//   offsetSeconds = abs(age - centerAge) * timeScale + scrollOffset
//   index         = round(offsetSeconds * sampleRate)
//
// That is a V-shaped playhead centred at `centerAge`. For a slice older than
// centerAge with timeScale = 1, age grows at 1s/s and the history shifts at
// 1s/s, so the two cancel exactly and the slice reads the same physical audio
// sample for its whole life - i.e. the value frozen at the moment it was born.
// centerAge = 0, timeScale = 1 therefore reproduces the old CPU-side behaviour.
// Slices younger than centerAge get the abs() reflection and count *down*, so
// audio sweeps toward them; timeScale != 1 scrubs the whole tunnel through
// history at a rate decoupled from its ageing.
//
// The pass writes ABSOLUTE values (it recomputes from scratch each frame), so
// the live fields it owns are fully derived and must never be accumulated into
// elsewhere - that is what the parallel base fields are for. This also makes the
// pass mandatory: with it disabled the live fields would never pick up base
// drift. When audio is off, the CPU uploads a pass-through matrix instead.

struct CubeTunnelSlice {
    transform: mat4x4<f32>,        // offset 0, 64 bytes
    ringRadiusAndColor: vec4<f32>, // offset 64: xyz=color(HSV), w=radius
    cubeSize: vec4<f32>,           // offset 80: xyz=size, w=spread
    cubeSpin: vec4<f32>,           // offset 96: xyz=spin, w=radiusCrunch
    params: vec4<f32>,             // offset 112: x=cubeCount, y=exists, z=setTime, w=unused

    baseRingRadiusAndColor: vec4<f32>, // offset 128
    baseCubeSize: vec4<f32>,           // offset 144
    baseCubeSpin: vec4<f32>,           // offset 160
}

struct AudioSample {
    a: vec4<f32>, // x=momentary, y=halfSecond,   z=second,  w=fiveSecond
    b: vec4<f32>, // x=tenSecond, y=thirtySecond, z=flicker, w=pulse
    c: vec4<f32>, // x=vibe,      y=mood,         z=spare0,  w=spare1
}

// One row of the modulation matrix - how a single target parameter is built.
//
//   live = clamp(baseWeight * base + bias + dot(weights, audioSample),
//                clampMin, clampMax)
//
// wa/wb/wc line up component-for-component with AudioSample.a/b/c, so the whole
// per-channel mix is three dot products.
struct TargetMod {
    wa: vec4<f32>,
    wb: vec4<f32>,
    wc: vec4<f32>,
    control: vec4<f32>, // x=baseWeight, y=bias, z=clampMin, w=clampMax
}

// TARGET_COUNT rows, indexed to mirror the slice's base field layout exactly:
//   0..3   baseRingRadiusAndColor  (hue, saturation, brightness, radius)
//   4..7   baseCubeSize            (cubeFill, cubeHeight, sizeZ, spread)
//   8..11  baseCubeSpin            (spinX, spinY, spinZ, radiusCrunch)
const TARGET_COUNT: u32 = 12u;

struct SliceAudioUniforms {
    // x=centerAge (s), y=timeScale, z=time, w=scrollOffset (s)
    params: vec4<f32>,
    // x=sliceCount, y=historyLength, z=sampleRate (Hz), w=unused
    counts: vec4<u32>,
    targets: array<TargetMod, 12>,
}

@group(0) @binding(0) var<storage, read_write> sliceBuffer: array<CubeTunnelSlice>;
@group(0) @binding(1) var<storage, read>       processed: array<AudioSample>;
@group(0) @binding(2) var<uniform>             uniforms: SliceAudioUniforms;

@compute @workgroup_size(256)
fn main(@builtin(global_invocation_id) globalId: vec3<u32>) {
    let sliceId = globalId.x;
    if (sliceId >= uniforms.counts.x) {
        return;
    }

    var slice = sliceBuffer[sliceId];

    let setTime = slice.params.z;
    let exists = slice.params.y;

    // Slices that have never been setNow'd have setTime == 0, which would make
    // age == time and index straight off the end of the record. Pass their base
    // through untouched instead (same guard particleForce.wgsl uses).
    if (setTime <= 0.0 || exists < 0.5) {
        slice.ringRadiusAndColor = slice.baseRingRadiusAndColor;
        slice.cubeSize = slice.baseCubeSize;
        slice.cubeSpin = slice.baseCubeSpin;
        sliceBuffer[sliceId] = slice;
        return;
    }

    // --- Pick this slice's sample off the V-shaped playhead ---
    let age = uniforms.params.z - setTime;
    let offsetSeconds =
        abs(age - uniforms.params.x) * uniforms.params.y + uniforms.params.w;

    let maxIndex = i32(uniforms.counts.y) - 1;
    let rawIndex = i32(round(max(offsetSeconds, 0.0) * f32(uniforms.counts.z)));
    let index = u32(clamp(rawIndex, 0, maxIndex));

    let audio = processed[index];

    // --- Apply the modulation matrix ---
    var base: array<f32, 12>;
    base[0] = slice.baseRingRadiusAndColor.x;
    base[1] = slice.baseRingRadiusAndColor.y;
    base[2] = slice.baseRingRadiusAndColor.z;
    base[3] = slice.baseRingRadiusAndColor.w;
    base[4] = slice.baseCubeSize.x;
    base[5] = slice.baseCubeSize.y;
    base[6] = slice.baseCubeSize.z;
    base[7] = slice.baseCubeSize.w;
    base[8] = slice.baseCubeSpin.x;
    base[9] = slice.baseCubeSpin.y;
    base[10] = slice.baseCubeSpin.z;
    base[11] = slice.baseCubeSpin.w;

    var live: array<f32, 12>;
    for (var t: u32 = 0u; t < TARGET_COUNT; t = t + 1u) {
        let m = uniforms.targets[t];
        let v = m.control.x * base[t]
              + m.control.y
              + dot(m.wa, audio.a)
              + dot(m.wb, audio.b)
              + dot(m.wc, audio.c);
        live[t] = clamp(v, m.control.z, m.control.w);
    }

    slice.ringRadiusAndColor = vec4<f32>(live[0], live[1], live[2], live[3]);
    slice.cubeSize = vec4<f32>(live[4], live[5], live[6], live[7]);
    slice.cubeSpin = vec4<f32>(live[8], live[9], live[10], live[11]);

    sliceBuffer[sliceId] = slice;
}
