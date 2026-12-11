// Marker rings - a debug reference for where a slice of a given age is.
//
// Draws one rectangular collar per cube of a slice: a thin frame whose inner
// edge hugs that cube's cross-section and whose outer edge sits extrudeDistance
// further out, extruded a short way along the cube's strand.
//
// The CPU picks the slice by age (0 = the slice setNow is writing right now;
// by default the age follows audioCenterAge, so the rings sit on the slice that
// reads "now" from the audio history) and hands over the two slices bracketing
// that age plus a blend factor. The tunnel's strands are straight between
// neighbouring slices, so blending the two cross-sections puts the ring exactly
// on the strand surface, and the direction between them is the strand
// direction the ring is extruded along.
//
// Cross-sections mirror vertexGeneration.wgsl and use the LIVE slice fields, so
// the rings track the geometry as rendered (including audio-driven radius).
// The one deliberate difference: vertexGeneration's end crunch is not applied,
// so at age 0 the rings show the full-size form rather than collapsing with
// the tapered head of the tunnel.
//
// The CPU also pulses them with the CURRENT audio flicker, on the same curve
// that sets slice brightness: colour arrives pre-dimmed and the ring length
// pre-scaled, so at flicker 0 they are black and short.
//
// Geometry is built from vertex_index (no vertex buffer), instanced per cube.

// CubeTunnelSlice struct - 176 bytes, must match the other slice shaders.
struct CubeTunnelSlice {
    transform: mat4x4<f32>,        // offset 0, 64 bytes
    ringRadiusAndColor: vec4<f32>, // offset 64: xyz=color(HSV), w=radius
    cubeSize: vec4<f32>,           // offset 80: xyz=size, w=spread
    cubeSpin: vec4<f32>,           // offset 96: xyz=spin, w=radiusCrunch
    params: vec4<f32>,             // offset 112: x=cubeCount, y=exists, z=setTime, w=unused

    baseRingRadiusAndColor: vec4<f32>, // offset 128: xyz=color(HSV), w=radius
    baseCubeSize: vec4<f32>,           // offset 144: xyz=size, w=spread
    baseCubeSpin: vec4<f32>,           // offset 160: xyz=spin, w=radiusCrunch
}

struct MarkerUniforms {
    viewProjection: mat4x4<f32>, // offset 0
    color: vec4<f32>,            // offset 64: rgb=colour (from HSL, already dimmed by audio flicker), w=blend from sliceA to sliceB
    slices: vec4<u32>,           // offset 80: x=sliceA (younger), y=sliceB (older), zw=unused
    params: vec4<f32>,           // offset 96: x=ring length along the strand (already scaled by audio flicker), y=extrudeDistance, zw=unused
    cubeRotate: vec4<f32>,       // offset 112: xyz=cubeRotateAmount (same value vertexGeneration gets), w=unused
}

@group(0) @binding(0) var<uniform> marker: MarkerUniforms;
@group(0) @binding(1) var<storage, read> sliceBuffer: array<CubeTunnelSlice>;

const TAU: f32 = 6.2831853;

// 12 quads per ring: 4 outer walls, then the 4 quads of each end cap. The
// inner walls are skipped - they would coincide with the cube's own faces.
// Vertex count per instance = 12 * 6 and must match NOW_MARKER_VERTEX_COUNT
// in GeomEntity.ts.

// Two triangles per quad: (0,0) (1,0) (1,1) / (0,0) (1,1) (0,1)
const CORNER_U: array<f32, 6> = array<f32, 6>(0.0, 1.0, 1.0, 0.0, 1.0, 0.0);
const CORNER_V: array<f32, 6> = array<f32, 6>(0.0, 0.0, 1.0, 0.0, 1.0, 1.0);

// Cross-section corners, walking round the rectangle. Side s runs from corner
// s to corner s+1 and faces SIDE_NORMALS[s].
const RECT_CORNERS: array<vec2<f32>, 4> = array<vec2<f32>, 4>(
    vec2<f32>(-1.0, -1.0), vec2<f32>(1.0, -1.0), vec2<f32>(1.0, 1.0), vec2<f32>(-1.0, 1.0)
);
const SIDE_NORMALS: array<vec3<f32>, 4> = array<vec3<f32>, 4>(
    vec3<f32>(0.0, -1.0, 0.0), vec3<f32>(1.0, 0.0, 0.0),
    vec3<f32>(0.0, 1.0, 0.0), vec3<f32>(-1.0, 0.0, 0.0)
);

struct VertexOutput {
    @builtin(position) position: vec4<f32>,
    @location(0) normal: vec3<f32>,
}

// Copied verbatim from vertexGeneration.wgsl so cube orientation matches.
fn eulerRotateReverse(input: vec3<f32>, eulers: vec3<f32>) -> vec3<f32> {
    let cx = cos(eulers.x);
    let sx = sin(eulers.x);
    let cy = cos(eulers.y);
    let sy = sin(eulers.y);
    let cz = cos(eulers.z);
    let sz = sin(eulers.z);

    let rotX = mat3x3<f32>(
        vec3<f32>(1.0, 0.0, 0.0),
        vec3<f32>(0.0, cx, -sx),
        vec3<f32>(0.0, sx, cx)
    );
    let rotY = mat3x3<f32>(
        vec3<f32>(cy, 0.0, sy),
        vec3<f32>(0.0, 1.0, 0.0),
        vec3<f32>(-sy, 0.0, cy)
    );
    let rotZ = mat3x3<f32>(
        vec3<f32>(cz, -sz, 0.0),
        vec3<f32>(sz, cz, 0.0),
        vec3<f32>(0.0, 0.0, 1.0)
    );

    return rotZ * rotY * rotX * input;
}

struct FramePoint {
    position: vec3<f32>, // world-space corner of the frame on this slice
    normal: vec3<f32>,   // world-space outward normal of the requested side
    axis: vec3<f32>,     // world-space cube axis (fallback extrusion direction)
}

// One corner of the frame around cube `cubeId` of slice `sliceId`.
// rectCorner: which corner of the cross-section (components are +-1)
// outer: 0 = on the cube's own surface, 1 = pushed out by extrudeDistance
fn framePoint(
    sliceId: u32,
    cubeId: u32,
    rectCorner: vec2<f32>,
    outer: f32,
    sideNormal: vec3<f32>
) -> FramePoint {
    let slice = sliceBuffer[sliceId];

    // --- Cube cross-section, as vertexGeneration.wgsl builds it ---
    let radius = slice.ringRadiusAndColor.w * slice.cubeSpin.w; // radius * radiusCrunch
    let size = slice.cubeSize.xyz;
    let spread = slice.cubeSize.w;
    let cubeCount = max(slice.params.x, 1.0);

    let cubeWidth = TAU * radius / max(4.0, ceil(cubeCount));
    let rotateBase = (f32(cubeId) / cubeCount) * TAU * spread;
    let euler = -1.0 * (slice.cubeSpin.xyz + rotateBase * marker.cubeRotate.xyz);

    let scaleX = 0.5 * cubeWidth * size.x;
    let scaleY = scaleX * size.y;
    let halfExtent = abs(vec2<f32>(scaleY, scaleX)) + outer * marker.params.y;

    let local = vec3<f32>(rectCorner * halfExtent, 0.0);
    let ringOffset = radius * vec3<f32>(cos(rotateBase), sin(rotateBase), 0.0);
    let inSlice = eulerRotateReverse(local, euler) + ringOffset;

    var point: FramePoint;
    point.position = (slice.transform * vec4<f32>(inSlice, 1.0)).xyz;
    point.normal = (slice.transform * vec4<f32>(eulerRotateReverse(sideNormal, euler), 0.0)).xyz;
    point.axis =
        (slice.transform * vec4<f32>(eulerRotateReverse(vec3<f32>(0.0, 0.0, 1.0), euler), 0.0)).xyz;
    return point;
}

@vertex
fn vertexMain(
    @builtin(vertex_index) vertexIndex: u32,
    @builtin(instance_index) cubeId: u32
) -> VertexOutput {
    var output: VertexOutput;

    // The draw always issues the hardware max of instances; park the ones
    // this slice doesn't use outside the clip volume.
    if (f32(cubeId) >= ceil(sliceBuffer[marker.slices.x].params.x)) {
        output.position = vec4<f32>(2.0, 2.0, 2.0, 1.0);
        output.normal = vec3<f32>(0.0, 1.0, 0.0);
        return output;
    }

    // --- Which vertex of which quad ---
    let quad = vertexIndex / 6u;
    let corner = vertexIndex % 6u;
    let u = CORNER_U[corner];
    let v = CORNER_V[corner];
    let side = quad % 4u;
    let kind = quad / 4u; // 0 = outer wall, 1 = cap at the near end, 2 = cap at the far end

    // Walls run their v along the strand; caps run it from the cube surface
    // out to the outer edge.
    var outer = 1.0;
    var end = v;
    if (kind == 1u) {
        outer = v;
        end = 0.0;
    } else if (kind == 2u) {
        outer = v;
        end = 1.0;
    }

    let rectCorner = RECT_CORNERS[(side + u32(u)) % 4u];
    let sideNormal = SIDE_NORMALS[side];

    // --- Same frame corner on the two slices bracketing the requested age ---
    let a = framePoint(marker.slices.x, cubeId, rectCorner, outer, sideNormal);
    let b = framePoint(marker.slices.y, cubeId, rectCorner, outer, sideNormal);

    // This corner's strand edge runs straight from a to b. Fall back to the
    // cube's own axis when there is only one slice to go on.
    var strand = b.position - a.position;
    if (dot(strand, strand) < 1e-10) {
        strand = a.axis;
    }
    strand = normalize(strand);

    let center = mix(a.position, b.position, marker.color.w);
    let position = center + strand * ((end - 0.5) * marker.params.x);

    var normal = a.normal;
    if (kind != 0u) {
        normal = strand * (end * 2.0 - 1.0);
    }

    output.position = marker.viewProjection * vec4<f32>(position, 1.0);
    output.normal = normal;
    return output;
}

@fragment
fn fragmentMain(input: VertexOutput) -> @location(0) vec4<f32> {
    // Gentle wrapped shading - enough to give the rings some form, but the lit
    // side stays at the full marker colour so the default really is white.
    let lightDir = normalize(vec3<f32>(0.5, 1.0, 0.3));
    let wrap = 0.5 + 0.5 * dot(normalize(input.normal), lightDir);
    let shade = mix(0.55, 1.0, wrap);
    return vec4<f32>(marker.color.rgb * shade, 1.0);
}
