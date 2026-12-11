// Offset slice parameters per second compute shader

// CubeTunnelSlice struct - 176 bytes, properly aligned
struct CubeTunnelSlice {
    transform: mat4x4<f32>,        // offset 0, 64 bytes
    ringRadiusAndColor: vec4<f32>, // offset 64: xyz=color(HSV), w=radius
    cubeSize: vec4<f32>,           // offset 80: xyz=size, w=spread
    cubeSpin: vec4<f32>,           // offset 96: xyz=spin, w=radiusCrunch
    params: vec4<f32>,             // offset 112: x=cubeCount, y=exists, z=setTime, w=unused

    // Pre-audio base values. setNow and offsetPerSecond write THESE; sliceAudio
    // derives the live fields above from them every frame. See sliceAudio.wgsl.
    baseRingRadiusAndColor: vec4<f32>, // offset 128: xyz=color(HSV), w=radius
    baseCubeSize: vec4<f32>,           // offset 144: xyz=size, w=spread
    baseCubeSpin: vec4<f32>,           // offset 160: xyz=spin, w=radiusCrunch
}

struct OffsetPerSecondUniforms {
    deltaTime: f32,
    offsetRadiusPerSecond: f32,
    offsetSpreadPerSecond: f32,
    padding1: f32,
    offsetColorPerSecond: vec3<f32>,
    padding2: f32,
    offsetSizePerSecond: vec3<f32>,
    padding3: f32,
    offsetSpinPerSecond: vec3<f32>,
    currentSlice: u32,
    sliceCount: u32,
    padding4: vec3<f32>,
}

@group(0) @binding(0) var<storage, read_write> sliceBuffer: array<CubeTunnelSlice>;
@group(0) @binding(1) var<uniform> uniforms: OffsetPerSecondUniforms;

@compute @workgroup_size(256)
fn main(@builtin(global_invocation_id) globalId: vec3<u32>) {
    let sliceId = globalId.x;

    if (sliceId >= uniforms.sliceCount) {
        return;
    }

    // Skip current slice
    if (sliceId == uniforms.currentSlice) {
        return;
    }

    var slice = sliceBuffer[sliceId];

    // Apply per-second offsets to the PRE-audio base values. sliceAudio derives
    // the live fields from these afterwards, so drifting the live fields here
    // would just be overwritten.
    //   baseRingRadiusAndColor: xyz=color(HSV), w=radius
    //   baseCubeSize:           xyz=size,       w=spread
    //   baseCubeSpin:           xyz=spin,       w=radiusCrunch

    slice.baseRingRadiusAndColor = vec4<f32>(
        slice.baseRingRadiusAndColor.xyz + uniforms.deltaTime * uniforms.offsetColorPerSecond,
        max(0.0, slice.baseRingRadiusAndColor.w + uniforms.deltaTime * uniforms.offsetRadiusPerSecond)
    );
    slice.baseCubeSize = vec4<f32>(
        max(0.0, slice.baseCubeSize.x + uniforms.deltaTime * uniforms.offsetSizePerSecond.x),
        max(0.0, slice.baseCubeSize.y + uniforms.deltaTime * uniforms.offsetSizePerSecond.y),
        max(0.0, slice.baseCubeSize.z + uniforms.deltaTime * uniforms.offsetSizePerSecond.z),
        slice.baseCubeSize.w + uniforms.deltaTime * uniforms.offsetSpreadPerSecond
    );
    // radiusCrunch (w) stays the same
    slice.baseCubeSpin = vec4<f32>(
        slice.baseCubeSpin.xyz + uniforms.deltaTime * uniforms.offsetSpinPerSecond,
        slice.baseCubeSpin.w
    );

    sliceBuffer[sliceId] = slice;
}
