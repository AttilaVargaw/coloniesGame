import { compileShader } from "./webglShaders"
import type { ShaderProgram, ShaderProgramAttribs, ShaderProgramUniforms } from "./ShaderProgram"
import { PI } from "./common";

export const VERTEX_SHADER_SOURCE = `#version 300 es
in vec3 aPosition;
in vec3 aNormal;

in mat4 aInstanceModel;
in mat3 aInstanceNormalMatrix;
in vec3 aInstanceLightDir;
in vec3 aInstanceLightColor;
in vec4 aInstanceTexTransform;    // x=texOffset.x, y=texOffset.y, z=texScale.x, w=texScale.y
in vec4 aInstanceEmissiveCloudRotation; // x=emissive, y=cloudPage, z=rotation, w=unused
in vec4 aInstanceShadowParams;    // x=planetRadius, y=terrainReliefScale, z=shadowQuality, w=shadowStrength
in vec4 aInstanceTilt;

uniform mat4 uView;
uniform mat4 uProjection;
uniform vec3 uAmbientColor;
uniform vec3 uCameraPosition;
uniform sampler2D uTexture;
uniform sampler2D uNightTexture;
uniform sampler2D uRoughness;
uniform sampler2D uCloudTexture;

out vec3 vNormal;
out vec3 vLightDir;
out vec3 vLightColor;
out float vEmissive;
out vec3 vWorldPos;
out vec2 vTexOffset;
out vec2 vTexScale;
out float vCloudPage;
out float vRotationAngle;
out float vPlanetRadius;
out float vTerrainReliefScale;
flat out int vShadowQuality;
out float vShadowStrength;

void main() {
    vec4 worldPos = aInstanceModel * vec4(aPosition, 1.0);
    vNormal = normalize(aInstanceNormalMatrix * aNormal);
    vLightDir = normalize(aInstanceLightDir);
    vLightColor = aInstanceLightColor;
    vEmissive = aInstanceEmissiveCloudRotation.x;
    vWorldPos = worldPos.xyz;
    vTexOffset = aInstanceTexTransform.xy;
    vTexScale = aInstanceTexTransform.zw;
    vCloudPage = aInstanceEmissiveCloudRotation.y;
    vRotationAngle = aInstanceEmissiveCloudRotation.z;
    vPlanetRadius = aInstanceShadowParams.x;
    vTerrainReliefScale = aInstanceShadowParams.y;
    vShadowQuality = int(aInstanceShadowParams.z);
    vShadowStrength = aInstanceShadowParams.w;
    gl_Position = uProjection * uView * worldPos;
}
`;

export const FULLSCREEN_QUAD_VERTEX_SHADER_SOURCE = `#version 300 es
in vec2 aPosition;
in vec2 aTexCoord;
out vec2 vTexCoord;
void main() {
    vTexCoord = aTexCoord;
    gl_Position = vec4(aPosition, 0.0, 1.0);
}
`;

export const ACES_FILM_FUNCTION = `
vec3 ACESFilm(vec3 x) {
    float a = 2.51;
    float b = 0.03;
    float c = 2.43;
    float d = 0.59;
    float e = 0.14;
    return clamp((x * (a * x + b)) / (x * (c * x + d) + e), 0.0, 1.0);
}

// sRGB encoding (piecewise transfer function)
vec3 srgbEncode(vec3 x) {
    vec3 a = vec3(12.92) * x;
    vec3 b = vec3(1.055) * pow(max(vec3(0.0), x), vec3(1.0 / 2.4)) - vec3(0.055);
    return mix(a, b, step(vec3(0.0031308), x));
}
`;

export const BLUR_FRAGMENT_SHADER_SOURCE = `#version 300 es
precision highp float;

${PI}

in vec2 vTexCoord;
uniform sampler2D uTexture;
uniform vec2 uDirection;
uniform float uSigma;
out vec4 fragColor;

// Compute Gaussian weight for a given offset
float gaussianWeight(float x, float sigma) {
    return exp(-0.5 * x * x / (sigma * sigma)) / (sigma * sqrt(2.0 * PI));
}

void main() {
    vec2 texelSize = uDirection;
    float sigma = max(uSigma, 0.5);
    
    // 9-tap Gaussian blur with proper weights
    float weights[9];
    float offsets[9];
    
    offsets[0] = 0.0;
    offsets[1] = 1.0;
    offsets[2] = -1.0;
    offsets[3] = 2.0;
    offsets[4] = -2.0;
    offsets[5] = 3.0;
    offsets[6] = -3.0;
    offsets[7] = 4.0;
    offsets[8] = -4.0;
    
    float sum = 0.0;
    for(int i = 0; i < 9; i++) {
        weights[i] = gaussianWeight(offsets[i], sigma);
        sum += weights[i];
    }
    
    // Normalize weights to preserve energy (sum = 1)
    for(int i = 0; i < 9; i++) {
        weights[i] /= sum;
    }
    
    vec4 color = vec4(0.0);
    for(int i = 0; i < 9; i++) {
        color += texture(uTexture, vTexCoord + texelSize * offsets[i]) * weights[i];
    }
    
    // Blur is energy-preserving; intensity applied at bloom composition
    fragColor = color;
}
`;

export const EXTRACT_BLOOM_FRAGMENT_SHADER_SOURCE = `#version 300 es
precision highp float;
in vec2 vTexCoord;
uniform sampler2D uHdrTexture;
uniform float uBloomThreshold;
uniform float uBloomKnee;
uniform float uBloomClamp;
out vec4 fragColor;

void main() {
    vec4 hdr = texture(uHdrTexture, vTexCoord);
    
    // Clamp extremely bright pixels to prevent fireflies
    vec3 clampedHdr = min(hdr.rgb, vec3(uBloomClamp));
    
    // Luminance using BT.709 coefficients
    float brightness = dot(clampedHdr, vec3(0.2126, 0.7152, 0.0722));
    
    // Soft threshold with knee for smoother transitions
    // Below threshold - threshold + knee: smooth transition from 0 to 1
    // Above threshold + knee: linear contribution
    float knee = max(uBloomKnee * uBloomThreshold, 0.0001);
    
    // Soft transition region: [threshold - knee, threshold + knee]
    float soft = clamp(
        brightness - uBloomThreshold + knee,
        0.0,
        2.0 * knee
    );
    soft = soft * soft / (4.0 * knee);
    
    // Linear contribution above threshold
    float linear = max(brightness - uBloomThreshold, 0.0);
    
    // Combined contribution: smooth below threshold, linear above
    float contribution = max(linear, soft);
    
    // Normalize by brightness to preserve color ratios (avoid desaturation)
    contribution /= max(brightness, 0.0001);
    
    // Preserve color information, scale by contribution
    fragColor = vec4(clampedHdr * contribution, hdr.a);
}
`;

export interface BlurAttribs {
    position: number;
    texCoord: number;
    [key: string]: number;
}

export interface BlurUniforms {
    texture: WebGLUniformLocation | null;
    direction: WebGLUniformLocation | null;
    sigma: WebGLUniformLocation | null;
    [key: string]: WebGLUniformLocation | null;
}

export const FULLSCREEN_QUAD_ATTRIBS: [string, string][] = [
    ["position", "aPosition"],
    ["texCoord", "aTexCoord"],
] as const;

export function buildShaderProgram<
    A extends Record<string, number> = ShaderProgramAttribs,
    U extends Record<string, WebGLUniformLocation | null> = ShaderProgramUniforms
>(
    gl: WebGL2RenderingContext,
    vertSource: string,
    fragSource: string,
    attribs: Array<[string, string]>,
    uniforms: Array<[string, string]>
): ShaderProgram<A, U> {
    const vertexShader = compileShader(gl, gl.VERTEX_SHADER, vertSource)

    let fragmentShader: WebGLShader | null = null
    let program: WebGLProgram | null = null

    try {
        fragmentShader = compileShader(gl, gl.FRAGMENT_SHADER, fragSource)

        program = gl.createProgram()
        if(!program) {
            throw new Error("Failed to create shader program")
        }

        gl.attachShader(program, vertexShader)
        gl.attachShader(program, fragmentShader)
        gl.linkProgram(program)

        if(!gl.getProgramParameter(program, gl.LINK_STATUS)) {
            const info = gl.getProgramInfoLog(program)
            throw new Error(`Shader program link error: ${info}`)
        }

        // Validate program (fast, helps catch issues early)
        gl.validateProgram(program)
        if(!gl.getProgramParameter(program, gl.VALIDATE_STATUS)) {
            const info = gl.getProgramInfoLog(program)
            console.warn(`Shader program validation warning: ${info}`)
        }

        const attribMap: Record<string, number> = {}
        for(const [name, glName] of attribs) {
            const loc = gl.getAttribLocation(program, glName)
            if(loc === -1) {
                console.warn(`Attribute '${glName}' not found or optimized out`)
            }
            attribMap[name] = loc
        }

        const uniformMap: Record<string, WebGLUniformLocation | null> = {}
        for(const [name, glName] of uniforms) {
            const loc = gl.getUniformLocation(program, glName)
            if(loc === null) {
                console.warn(`Uniform '${glName}' not found or optimized out`)
            }
            uniformMap[name] = loc
        }

        return { program, attribs: attribMap as A, uniforms: uniformMap as U }
    } catch(error) {
        if(program) {
            gl.deleteProgram(program)
        }
        throw error
    } finally {
        gl.deleteShader(vertexShader)
        if(fragmentShader) {
            gl.deleteShader(fragmentShader)
        }
    }
}

export function createBlurShaderProgram(gl: WebGL2RenderingContext): ShaderProgram<BlurAttribs, BlurUniforms> {
    return buildShaderProgram<BlurAttribs, BlurUniforms>(gl, FULLSCREEN_QUAD_VERTEX_SHADER_SOURCE, BLUR_FRAGMENT_SHADER_SOURCE, FULLSCREEN_QUAD_ATTRIBS, [
        ["texture", "uTexture"],
        ["direction", "uDirection"],
        ["sigma", "uSigma"],
    ])
}

export function createExtractBloomShaderProgram(gl: WebGL2RenderingContext): ShaderProgram {
    return buildShaderProgram(gl, FULLSCREEN_QUAD_VERTEX_SHADER_SOURCE, EXTRACT_BLOOM_FRAGMENT_SHADER_SOURCE, FULLSCREEN_QUAD_ATTRIBS, [
        ["texture", "uHdrTexture"],
        ["bloomThreshold", "uBloomThreshold"],
        ["bloomKnee", "uBloomKnee"],
        ["bloomClamp", "uBloomClamp"],
    ])
}

export const TONE_MAP_BLOOM_FRAGMENT_SHADER_SOURCE = `#version 300 es
precision highp float;
in vec2 vTexCoord;
uniform sampler2D uHdrTexture;
uniform sampler2D uBloomTexture;
uniform float uExposure;
uniform float uBloomIntensity;
out vec4 fragColor;

${ACES_FILM_FUNCTION}

void main() {
    vec4 hdr = texture(uHdrTexture, vTexCoord);
    vec4 bloom = texture(uBloomTexture, vTexCoord);

    // Combine HDR and bloom in linear space BEFORE tone mapping
    vec3 color = hdr.rgb + bloom.rgb * uBloomIntensity;

    // Apply exposure
    color *= uExposure;

    // Apply ACES tone mapping (maps HDR to [0,1] display range)
    color = ACESFilm(color);

    // Apply output gamma conversion (sRGB)
    color = srgbEncode(color);

    fragColor = vec4(color, hdr.a);
}
`;

export function createToneMapBloomShaderProgram(gl: WebGL2RenderingContext): ShaderProgram {
    return buildShaderProgram(gl, FULLSCREEN_QUAD_VERTEX_SHADER_SOURCE, TONE_MAP_BLOOM_FRAGMENT_SHADER_SOURCE, FULLSCREEN_QUAD_ATTRIBS, [
        ["hdrTexture", "uHdrTexture"],
        ["bloomTexture", "uBloomTexture"],
        ["exposure", "uExposure"],
        ["bloomIntensity", "uBloomIntensity"],
    ])
}

export const FRAGMENT_SHADER_SOURCE = `#version 300 es
precision highp float;

${PI}

in vec3 vNormal;
in vec3 vLightDir;
in vec3 vLightColor;
in float vEmissive;
in vec3 vWorldPos;
in vec2 vTexOffset;
in vec2 vTexScale;
in float vCloudPage;
in float vRotationAngle;
in float vPlanetRadius;
in float vTerrainReliefScale;
flat in int vShadowQuality;
in float vShadowStrength;

uniform sampler2D uTexture;
uniform sampler2D uNightTexture;
uniform sampler2D uRoughness;
uniform sampler2D uCloudTexture;
uniform sampler2D uNormalMap;
uniform sampler2D uHeightMap;
uniform vec3 uAmbientColor;
uniform vec3 uCameraPosition;
uniform vec3 uTintColor;
uniform float uTintAlpha;
uniform float uHdrMode;
uniform float uAtmosphereTransmittance; // Atmospheric transmission (T_view) from atmosphere renderer
uniform float uTerrainShadowsEnabled; // 0 = disabled, 1 = enabled (debug flag)
uniform float uTerminatorDiagnostic; // 0 = disabled, 1 = show NdotL grayscale diagnostic
uniform float uShowNormalMap; // 0 = disabled, 1 = enabled (debug flag)
uniform float uShowPostProcessing; // 0 = disabled, 1 = enabled (debug flag)

layout(location = 0) out vec4 fragColor;

${ACES_FILM_FUNCTION}

// Cotangent frame for consistent tangent-space normal mapping
// Uses world position for derivatives to avoid view-dependent tangent frames
mat3 cotangentFrame(vec3 N, vec3 p, vec2 uv) {
    vec3 dp1 = dFdx(p);
    vec3 dp2 = dFdy(p);
    vec2 duv1 = dFdx(uv);
    vec2 duv2 = dFdy(uv);
    
    // Handle degenerate UV derivatives (e.g., at poles, texture seams, or atan branch cut)
    float det = duv1.x * duv2.y - duv1.y * duv2.x;
    float duv1LenSq = dot(duv1, duv1);
    float duv2LenSq = dot(duv2, duv2);
    
    // Treat as degenerate if:
    // 1. Determinant near zero (poles, flat UV)
    // 2. UV derivatives abnormally large (longitude seam from atan branch cut)
    if (abs(det) < 1e-6 || duv1LenSq > 100.0 || duv2LenSq > 100.0) {
        // Fallback: construct frame from normal only
        vec3 T = cross(N, vec3(0.0, 1.0, 0.0));
        float tLenSq = dot(T, T);
        if (tLenSq < 1e-6) {
            T = cross(N, vec3(1.0, 0.0, 0.0));
            tLenSq = dot(T, T);
        }
        if (tLenSq < 1e-6) {
            // N is parallel to both fallbacks - construct arbitrary orthonormal frame
            T = vec3(1.0, 0.0, 0.0);
        } else {
            T = T * inversesqrt(tLenSq);
        }
        vec3 B = cross(N, T);
        float bLenSq = dot(B, B);
        if (bLenSq < 1e-6) {
            // Degenerate - should not happen with proper T, but safety check
            B = vec3(0.0, 0.0, 1.0);
        } else {
            B = B * inversesqrt(bLenSq);
        }
        return mat3(T, B, N);
    }
    
    vec3 dp2perp = cross(dp2, N);
    vec3 dp1perp = cross(N, dp1);
    vec3 T = dp2perp * duv1.x + dp1perp * duv2.x;
    vec3 B = dp2perp * duv1.y + dp1perp * duv2.y;
    
    // Normalize with protection against near-zero vectors
    float tLenSq = dot(T, T);
    float bLenSq = dot(B, B);
    float maxLenSq = max(tLenSq, bLenSq);
    
    if (maxLenSq < 1e-6) {
        // Both vectors degenerate - use fallback
        vec3 T_fb = cross(N, vec3(0.0, 1.0, 0.0));
        float tLenSq_fb = dot(T_fb, T_fb);
        if (tLenSq_fb < 1e-6) {
            T_fb = cross(N, vec3(1.0, 0.0, 0.0));
            tLenSq_fb = dot(T_fb, T_fb);
        }
        if (tLenSq_fb < 1e-6) {
            T_fb = vec3(1.0, 0.0, 0.0);
        } else {
            T_fb = T_fb * inversesqrt(tLenSq_fb);
        }
        vec3 B_fb = cross(N, T_fb);
        float bLenSq_fb = dot(B_fb, B_fb);
        if (bLenSq_fb < 1e-6) {
            B_fb = vec3(0.0, 0.0, 1.0);
        } else {
            B_fb = B_fb * inversesqrt(bLenSq_fb);
        }
        return mat3(T_fb, B_fb, N);
    }
    
    float invmax = inversesqrt(maxLenSq);
    T *= invmax;
    B *= invmax;
    
    // Ensure correct handedness (T x B should align with N)
    if (dot(cross(T, B), N) < 0.0) {
        T = -T;
    }
    
    // Orthonormalize: T and B may not be perpendicular after dual-scale normalization
    // Project T onto plane orthogonal to N, then normalize
    T = normalize(T - N * dot(N, T));
    // B = cross(N, T) guarantees orthonormal right-handed frame
    B = cross(N, T);
    
    return mat3(T, B, N);
}

vec3 perturbNormal(vec3 N, vec3 p, vec2 uv, vec3 NfromMap, float strength) {
    NfromMap.xy *= strength;
    mat3 TBN = cotangentFrame(N, p, uv);
    return normalize(TBN * NfromMap);
}

// Decode 16-bit height from RG channels (R=high byte, G=low byte)
// Both normalized to [0,1], packed as highByte * 256 + lowByte
float decodeHeight(vec2 packed) {
    float highByte = floor(packed.r * 255.0 + 0.5);
    float lowByte = floor(packed.g * 255.0 + 0.5);
    return (highByte * 256.0 + lowByte) / 65535.0;
}

// Terrain self-shadowing using height-map horizon approximation
// Returns visibility in [0, 1] where 1 = fully lit, 0 = fully shadowed
// Samples height map along the light direction to detect occlusion
// Uses full 16-bit height precision (R=high byte, G=low byte)
// Marches in local UV space (longitude/latitude), transforms to atlas coordinates
// Uses analytic sphere directions (east/north) for camera-independent shadow direction
float calculateTerrainShadow(
    vec3 geometricNormal,
    vec3 lightDir,
    vec4 heightMapSample,
    vec2 localUV,
    vec2 texScale,
    vec2 texOffset,
    float planetRadius,
    float terrainReliefScale,
    int shadowQuality
) {
    // Skip if terrain shadows disabled (debug flag)
    if(uTerrainShadowsEnabled <= 0.5) {
        return 1.0;
    }
    
    // Skip shadow calculation on night side (no direct light)
    float NdotL = dot(geometricNormal, lightDir);
    if(NdotL <= 0.0) {
        return 1.0;
    }
    
    // Skip if quality is zero or relief scale is zero
    if(shadowQuality <= 0 || terrainReliefScale <= 0.0) {
        return 1.0;
    }

    // Validate parameters
    float radius = max(planetRadius, 1e-4);
    float reliefScale = max(terrainReliefScale, 0.0);
    int quality = clamp(shadowQuality, 0, 12);
    
    // Decode 16-bit height from RG channels: R=high byte, G=low byte
    float height = decodeHeight(heightMapSample.rg);

    // Height scale - convert normalized [0,1] to world-space height
    // Scaled by planet radius so terrain relief is proportional
    float HEIGHT_SCALE = radius * reliefScale;
    const float SHADOW_BIAS = 0.005;

    // Analytic sphere directions (camera-independent)
    // East = increasing longitude (tangent to latitude circles)
    // North = increasing latitude (toward north pole)
    // For UV: u = longitude/(2π), v = latitude/π + 0.5
    // latitude = (v - 0.5) * π, longitude = u * 2π
    
    // Current surface height (world-space)
    float currentHeight = height * HEIGHT_SCALE;

    // Horizon angle accumulator (measured above tangent plane)
    float maxHorizonAngle = 0.0;

    // Get latitude from local UV (v = 0.5 + asin(N.y)/π)
    float latitude = (localUV.y - 0.5) * 3.14159265359;
    float cosLat = max(cos(latitude), 0.02); // Clamp near poles
    
    // Analytic east/north directions matching sphere UV convention:
    // u = longitude/(2π) increases toward +x in tangent plane
    // v = latitude/π + 0.5 increases toward +y (north)
    // East = tangent to latitude circles = (-normal.z, 0, normal.x) normalized
    vec3 eastRaw = vec3(
        -geometricNormal.z,
        0.0,
        geometricNormal.x
    );
    
    float eastLenSq = dot(eastRaw, eastRaw);
    
    // Near poles, east direction is undefined - skip terrain shadows
    if(eastLenSq < 1e-6) {
        return 1.0;
    }
    
    vec3 eastDir = eastRaw * inversesqrt(eastLenSq);
    // North = cross(eastDir, normal) points toward north pole (increasing v)
    vec3 northDir = normalize(cross(eastDir, geometricNormal));
    
    // Project light direction onto east/north tangent plane
    float lightEast = dot(lightDir, eastDir);
    float lightNorth = dot(lightDir, northDir);
    vec2 lightHorizontal = vec2(lightEast, lightNorth);
    float lightHorizontalLen = length(lightHorizontal);
    
    if(lightHorizontalLen < 1e-4) {
        return 1.0; // Light is straight up/down, no horizontal shadow
    }
    lightHorizontal /= lightHorizontalLen;

    // Convert to UV displacement per unit world distance
    // longitude distance = planetRadius * cosLat * dLon
    // latitude distance = planetRadius * dLat
    // du/distance = lightEast / (2π * planetRadius * cosLat)
    // dv/distance = lightNorth / (π * planetRadius)
    vec2 uvPerWorldDistance = vec2(
        lightHorizontal.x / (2.0 * 3.14159265359 * radius * cosLat),
        lightHorizontal.y / (3.14159265359 * radius)
    );

    // March in world-space distance
    // Step distance proportional to planet radius
    float stepDistance = radius * 0.01;
    
    for(int i = 1; i <= shadowQuality; i++) {
        float distance = float(i) * stepDistance;
        
        // March in local UV space
        vec2 sampleLocalUV = localUV + uvPerWorldDistance * distance;
        
        // Robust pole reflection: handle multiple crossings
        // Latitude wraps between 0 and 1, reflecting at poles with half-turn in longitude
        while(sampleLocalUV.y < 0.0) {
            sampleLocalUV.y = -sampleLocalUV.y;
            sampleLocalUV.x = fract(sampleLocalUV.x + 0.5);
        }
        while(sampleLocalUV.y > 1.0) {
            sampleLocalUV.y = 2.0 - sampleLocalUV.y;
            sampleLocalUV.x = fract(sampleLocalUV.x + 0.5);
        }
        
        // Wrap longitude (normal case)
        sampleLocalUV.x = fract(sampleLocalUV.x);
        sampleLocalUV.y = clamp(sampleLocalUV.y, 0.0, 1.0);
        
        // Transform to atlas coordinates for texture sampling
        vec2 sampleAtlasUV = sampleLocalUV * texScale + texOffset;
        
        // Sample height at this position using explicit LOD=0
        // Height-map march needs consistent resolution; mip-maps erase small features
        vec4 sampleHeightPacked = textureLod(uHeightMap, sampleAtlasUV, 0.0);
        float sampleHeight = decodeHeight(sampleHeightPacked.rg) * HEIGHT_SCALE;
        
        // Height difference (world-space)
        float heightDiff = sampleHeight - currentHeight;
        
        // Horizon angle above tangent plane
        if(heightDiff > 0.0) {
            float horizonAngle = atan(heightDiff, distance) - SHADOW_BIAS;
            maxHorizonAngle = max(maxHorizonAngle, horizonAngle);
        }
    }
    
    // Light elevation above tangent plane
    // lightAngle = acos(NdotL) is angle from normal
    // lightElevation = asin(NdotL) is angle above tangent plane
    float lightElevation = asin(clamp(NdotL, 0.0, 1.0));
    
    // Shadow if horizon rises above light elevation
    // Smooth transition for soft shadows
    const float SHADOW_SOFTNESS = 0.02;
    float shadow = smoothstep(-SHADOW_SOFTNESS, SHADOW_SOFTNESS, maxHorizonAngle - lightElevation);
    
    return 1.0 - shadow;
}

// Schlick's Fresnel approximation (optimized)
float fresnelSchlick(float cosTheta, float F0) {
    float m = 1.0 - cosTheta;
    float m2 = m * m;
    return F0 + (1.0 - F0) * m2 * m2 * m;
}

// Energy-conserving diffuse (Lambert)
float diffuseLambert(float NdotL) {
    return max(NdotL, 0.0) * 0.31830988618; // 1/PI
}

// Blinn-Phong specular with energy conservation
float specularBlinnPhong(float NdotH, float roughness) {
    float specPower = mix(6.0, 180.0, 1.0 - roughness);
    return pow(max(NdotH, 0.0), specPower) * (specPower + 2.0) * 0.15915494309; // (specPower+2)/(2*PI)
}

// Specular anti-aliasing using geometric normal derivatives
// Adds variance to roughness based on normal map frequency to prevent highlight flickering
float specularAntiAliasing(float roughness, vec3 geometricNormal) {
    vec3 dNdx = dFdx(geometricNormal);
    vec3 dNdy = dFdy(geometricNormal);

    float normalVariance = dot(dNdx, dNdx) + dot(dNdy, dNdy);

    float roughnessAA = sqrt(roughness * roughness + normalVariance);
    roughnessAA = clamp(roughnessAA, 0.04, 1.0);
    return roughnessAA;
}

void main() {
    vec3 geometricNormal = normalize(vNormal);
    float u = 0.5 + atan(geometricNormal.z, geometricNormal.x) * 0.15915494309; // 1/(2*PI)
    float v = 0.5 + asin(geometricNormal.y) * 0.31830988618; // 1/PI
    float spunU = fract(u - vRotationAngle * 0.15915494309); // 1/(2*PI)
    
    // Local UV (longitude/latitude) for derivatives and texture coordinates
    // spunU is fract(u - rotation), avoiding the atan branch cut at the longitude seam
    vec2 localUV = vec2(spunU, v) * vTexScale;
    
    // Wrapped UV for texture sampling
    vec2 texCoord = localUV + vTexOffset;

    vec3 viewDir = normalize(uCameraPosition - vWorldPos);
    float NdotL = dot(geometricNormal, vLightDir);

    // Shared terminator constants
    const float TERMINATOR_WIDTH = 0.10;
    const float TERMINATOR_LIGHT_WIDTH = 0.12;
    float daylightFade = smoothstep(-TERMINATOR_LIGHT_WIDTH, TERMINATOR_LIGHT_WIDTH, NdotL);

    // Terminator diagnostic: output NdotL as grayscale to verify geometric lighting
    if(uTerminatorDiagnostic > 0.5) {
        float diagnostic = clamp(NdotL * 0.5 + 0.5, 0.0, 1.0);
        fragColor = vec4(vec3(diagnostic), 1.0);
        return;
    }

    // Sample textures (batch sampling to help GPU texture cache)
    vec3 dayColor = texture(uTexture, texCoord).rgb;
    vec3 nightColor = texture(uNightTexture, texCoord).rgb;
    float roughness = texture(uRoughness, texCoord).r;
    
    // Sample normal map and renormalize (mipmap interpolation breaks unit length)
    // Conditionally disabled via debug flag
    vec3 normalMapSample = uShowNormalMap > 0.5 
        ? normalize(texture(uNormalMap, texCoord).rgb * 2.0 - 1.0) 
        : vec3(0.0, 0.0, 1.0);
    
    // Perturb normal using cotangent frame (consistent tangent space)
    // Use local UV (spunU, v) for stable derivatives across seams
    // Normal map strength of 1.0 for full effect, 0.0 for flat
    float normalStrength = 1.0;
    vec3 mappedNormal = perturbNormal(geometricNormal, vWorldPos, localUV, normalMapSample, normalStrength);

    // Blend between geometric and mapped normal
    // smoothstep(edge0, edge1, x) returns 0 for x <= edge0, 1 for x >= edge1
    // We want mapped normal on lit hemisphere (NdotL > 0), geometric on night side
    // Only blend when normal map is enabled
    float normalBlend = uShowNormalMap > 0.5 ? smoothstep(-TERMINATOR_WIDTH, TERMINATOR_WIDTH, NdotL) : 0.0;
    vec3 normal = normalize(mix(geometricNormal, mappedNormal, normalBlend));

    if(vEmissive > 0.5) {
        vec3 color = dayColor;
        // Soft limb glow for stars (atmosphere/prominence extending beyond the disk)
        vec2 localUV = (texCoord - vTexOffset) * (2.0 / vTexScale) - 1.0; // [-1,1] range
        float dist = length(localUV);
        
        // Limb glow: atmospheric glow at the EDGE of the stellar disk (dist -> 1)
        // smoothstep(0.85, 1.0, dist): 0 at dist<=0.85, 1 at dist>=1.0
        float limbGlow = smoothstep(0.85, 1.0, dist);
        
        // Chromatic limb glow - slightly different intensity per channel (warm tint)
        vec3 limbColor = vec3(1.0, 0.9, 0.7) * limbGlow * 0.6;
        color *= 1.0 + limbColor;
        
        // Core brightening for stars: bright center (dist -> 0)
        // smoothstep(0.0, 0.15, dist): 0 at dist<=0.0, 1 at dist>=0.15
        // So 1.0 - that = 1 at dist=0, 0 at dist>=0.15
        float coreGlow = 1.0 - smoothstep(0.0, 0.15, dist);
        color += vec3(1.0, 0.95, 0.8) * coreGlow * 0.5;
        
        // Post-processing flag: if disabled, output raw linear color
        if(uShowPostProcessing <= 0.5) {
            // Output raw linear color
        } else if(uHdrMode > 0.5) {
            // Stars are brighter than planets: scale into HDR range so the
            // brightest core exceeds 1.0 and blooms, but keep most of the
            // disk below ~1.0 so ACES tone mapping preserves surface detail
            // (granulation + sunspots) instead of crushing it to white.
            color *= 4.0;
            // Output LINEAR HDR - tone mapping happens in post-process
        } else {
            // Non-HDR: apply tone mapping and gamma directly
            color = ACESFilm(color);
            color = srgbEncode(color);
        }
        fragColor = vec4(mix(color, color * uTintColor, uTintAlpha), 1.0);
} else {
        // Sample height map for terrain shadowing (only needed for planets, not stars)
        vec4 heightMapSample = texture(uHeightMap, texCoord);
        
        float diff = max(0.0, NdotL);
        float VdotN = max(dot(viewDir, geometricNormal), 0.0);
        
        // Blinn-Phong specular with energy conservation
        // Use geometric normal for specular to avoid normal map noise on large-scale highlights
        
        // Clamp roughness to safe range to prevent infinite specular power and highlight instability
        float roughnessClamped = clamp(roughness, 0.04, 1.0);
        
        // Specular anti-aliasing using geometric normal derivatives
        // Adds variance to roughness based on normal frequency to prevent highlight flickering
        float roughnessAA = specularAntiAliasing(roughnessClamped, geometricNormal);
        
        // Protected half-vector calculation: guard against zero-length when light and view are opposite
        vec3 halfVecSum = vLightDir + viewDir;
        float halfVecLen = length(halfVecSum);
        vec3 halfVec = halfVecLen > 1e-4 ? halfVecSum / halfVecLen : vec3(0.0, 0.0, 1.0);
        
        vec3 specNormal = geometricNormal;
        float NdotH = max(dot(specNormal, halfVec), 0.0);
        float VdotH = max(dot(viewDir, halfVec), 0.0);
        
        // Specular with Fresnel - F0 is constant for dielectric (0.03), not roughness-dependent
        // For metallic surfaces, a separate metallic map would be needed
        float F0 = 0.03;
        float fresnel = fresnelSchlick(VdotH, F0);
        float spec = specularBlinnPhong(NdotH, roughnessAA) * fresnel;
        
        // Specular color (tinted by light color for colored stars)
        // Only apply specular on lit hemisphere (mask with diff for geometric terminator)
        vec3 specular = vLightColor * spec * (1.0 - roughnessClamped) * diff;

// Water/ocean enhancement: stronger glint on smooth surfaces (low roughness)
        // smoothstep(edge0, edge1, x) returns 0 for x <= edge0, 1 for x >= edge1
        // For water (roughness ~ 0), we want STRONG glint -> 1.0 - smoothstep(0.0, 0.1, roughness)
        float waterGlint = 1.0 - smoothstep(0.0, 0.1, roughnessClamped); // 1.0 at roughness=0, 0.0 at roughness>=0.1
        specular *= (1.0 + waterGlint * 3.0); // Up to 4x boost for perfectly smooth water
        
        // Additional Fresnel-based water specular at grazing angles
        // Water mask: strong for smooth surfaces (water), weak for rough (land)
        float waterMask = 1.0 - smoothstep(0.0, 0.15, roughnessClamped); // 1.0 at roughness=0, 0.0 at roughness>=0.15
        float waterFresnel = pow(1.0 - VdotN, 5.0);
        specular += vLightColor * waterFresnel * waterMask * 0.8 * diff;

        // Terrain self-shadowing from height map
        // Returns visibility in [0, 1] where 1 = fully lit, 0 = fully shadowed
        // Only applies on lit hemisphere (NdotL > 0)
        // Local UV (longitude/latitude) for correct shadow marching
        vec2 localUV = vec2(spunU, v);
        
        // Initialize shadow parameters (validate once)
        float planetRadius = max(vPlanetRadius, 1e-4);
        float terrainReliefScale = max(vTerrainReliefScale, 0.0);
        int shadowQuality = clamp(vShadowQuality, 0, 12);
        float shadowStrength = clamp(vShadowStrength, 0.0, 1.0);
        
        // Initialize to no shadow
        float terrainShadow = 1.0;
        
        // Only calculate shadows if enabled, strength > 0, and quality > 0
        if(uTerrainShadowsEnabled > 0.5 && shadowStrength > 0.0 && shadowQuality > 0) {
            // Sample height map only if shadows are needed
            vec4 heightMapSample = texture(uHeightMap, texCoord);
            
            terrainShadow = calculateTerrainShadow(geometricNormal, vLightDir, heightMapSample, localUV, vTexScale, vTexOffset, planetRadius, terrainReliefScale, shadowQuality);
        }
        
        // Energy-conserving diffuse using MAPPED normal for surface detail
        // This allows normal maps to affect diffuse shading (bumpy surface catches light differently)
        float diffuse = diffuseLambert(max(dot(normal, vLightDir), 0.0));
        
        // Apply terrain shadow to direct diffuse (but not ambient)
        // Mix with full lighting based on shadow strength
        float shadowVisibility = mix(1.0, terrainShadow, shadowStrength);
        vec3 directDiffuse = dayColor * vLightColor * diffuse * shadowVisibility;
        vec3 ambient = dayColor * uAmbientColor * 0.15;
        
        // Apply terrain shadow to specular as well
        specular *= shadowVisibility;
        
        // Direct lighting (diffuse + specular) - will have atmospheric transmittance applied
        vec3 directLighting = directDiffuse + specular;
        
        // Apply soft terminator to direct lighting (diffuse + specular)
        // daylightFade and TERMINATOR_LIGHT_WIDTH defined at top of main()
        directLighting *= daylightFade;
        
        // Apply atmospheric transmittance to direct sunlight only (not ambient, night, clouds)
        // Clamp for safety: planets without atmospheres should get full transmission
        float atmosphereT = clamp(uAtmosphereTransmittance, 0.0, 1.0);
        directLighting *= atmosphereT;
        
        // Base color: ambient + direct lighting
        // Direct lighting now has soft terminator; ambient remains constant
        vec3 color = ambient + directLighting;
        
// TERMINATOR_WIDTH controls the transition width in NdotL space
        // Used for night texture, normal mapping, clouds, and SSS
        
        // Night side: emissive city-light overlay on unlit hemisphere
        // City lights appear progressively as terrain enters darkness
        const float CITY_LIGHT_START = 0.05;    // Begin fading in city lights
        const float CITY_LIGHT_END = -0.15;     // Full city lights
        const float CITY_LIGHT_INTENSITY = 0.4; // Emissive intensity (configurable per planet)
        const float CITY_BRIGHTNESS_THRESHOLD = 0.08; // Brightness threshold for city lights
        const float CITY_BRIGHTNESS_SOFTNESS = 0.35;  // Softness of brightness transition
        
        // Night mask: 0 on day side, 1 on night side
        float nightMask = 1.0 - smoothstep(CITY_LIGHT_END, CITY_LIGHT_START, NdotL);
        
        // City emission: separate bright city lights from dark terrain
        // Compute brightness of night texture
        float cityBrightness = dot(nightColor, vec3(0.2126, 0.7152, 0.0722)); // Luminance
        // Brightness mask: 1 for bright city lights, 0 for dark terrain
        float brightnessMask = smoothstep(CITY_BRIGHTNESS_THRESHOLD, 
                                          CITY_BRIGHTNESS_THRESHOLD + CITY_BRIGHTNESS_SOFTNESS, 
                                          cityBrightness);
        
        // City emission: only bright city lights emit, dark terrain contributes nothing
        vec3 cityEmission = nightColor * nightMask * brightnessMask * CITY_LIGHT_INTENSITY;
        
        // Add emissive city lights (before tone mapping for HDR/bloom)
        color += cityEmission;
        
        // Subsurface scattering / atmospheric twilight approximation
        // Real twilight extends smoothly into night side, peaking slightly on day side
        // Not a bright ring at the exact terminator
        if(NdotL > -TERMINATOR_WIDTH * 2.0) {
            // Smooth transition from day to night, centered slightly on day side
            // Peak at NdotL ≈ 0.02 (slightly lit), falloff into night
            float twilightCenter = 0.02;
            float twilightWidth = TERMINATOR_WIDTH * 1.5;
            float twilight = smoothstep(twilightCenter - twilightWidth, twilightCenter + twilightWidth, NdotL);
            // Invert for twilight contribution (max on night side near terminator)
            float twilightFactor = 1.0 - twilight;
            // Much more subtle - atmospheric scattering, not direct light
            color += vLightColor * twilightFactor * 0.03 * (1.0 + NdotL) * 0.5;
        }
        
        if(vCloudPage > -0.5) {
            float cloudAlpha = texture(uCloudTexture, texCoord).a;
            
            // Soft cloud edges - use smoothstep for feathering
            float cloudEdge = smoothstep(0.05, 0.3, cloudAlpha);
            
            // Surface shadow from clouds
            float cloudShadow = clamp(cloudAlpha * 0.5 * diff, 0.0, 0.5);
            color *= (1.0 - cloudShadow);
            
            // Cloud lighting
            // Use TERMINATOR_WIDTH for consistent transitions
            float cloudLight = smoothstep(-TERMINATOR_WIDTH, TERMINATOR_WIDTH, NdotL);
            
            vec3 cloudAmbient = vec3(0.12, 0.13, 0.16);
            
            const float CLOUD_LIGHT_SCALE = 0.65;
            
            vec3 cloudSunlight =
                vLightColor *
                atmosphereT *
                max(NdotL, 0.0) *
                CLOUD_LIGHT_SCALE;
            
            vec3 cloudColor = mix(
                cloudAmbient,
                cloudSunlight + vec3(0.12),
                cloudLight
            );
            
            // Subtle sunlit cloud highlights
            cloudColor = mix(
                cloudColor,
                vec3(1.0),
                cloudLight * 0.12
            );
            
            // Darker cloud undersides and night-side clouds
            // Use TERMINATOR_WIDTH for consistent transition
            float cloudSelfShadow = 1.0 - smoothstep(-TERMINATOR_WIDTH, 0.0, NdotL);
            
            cloudColor *= (1.0 - cloudSelfShadow * 0.3);
            
            // Preserve some cloud visibility on the night side
            float cloudVisibility = mix(0.25, 1.0, diff);
            
            float cloudBlend = clamp(
                cloudAlpha * 1.2 * cloudVisibility * cloudEdge,
                0.0,
                0.45
            );
            
            color = mix(color, cloudColor, cloudBlend);
        }
        
        // Post-processing flag: if disabled, output raw linear color
        if(uShowPostProcessing <= 0.5) {
            // Output raw linear color
        } else if(uHdrMode > 0.5) {
            // HDR mode: output LINEAR color (no tone mapping, no gamma)
            // Tone mapping will be applied in the post-process pass
        } else {
            // Non-HDR: apply tone mapping and gamma directly
            color = ACESFilm(color);
            color = srgbEncode(color);
        }

        fragColor = vec4(mix(color, color * uTintColor, uTintAlpha), 1.0);
    }
}
`;
