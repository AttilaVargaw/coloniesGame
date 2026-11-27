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
in vec4 aInstanceEmissiveCloudRotation; // x=emissive, y=cloudPage, z=rotation, w=normalPage (unused in FS, page selection on CPU)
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
out vec4 vTilt;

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
    vTilt = aInstanceTilt;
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
    color = pow(color, vec3(1.0 / 2.2));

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
in vec4 vTilt;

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

layout(location = 0) out vec4 fragColor;

${ACES_FILM_FUNCTION}

vec3 rotateAboutAxis(vec3 v, float angle, vec3 axis) {
    float axisLen = length(axis);
    if (axisLen < 1e-6) {
        return v; // No rotation if axis is zero
    }
    axis = axis / axisLen;
    float cosA = cos(angle);
    float sinA = sin(angle);
    return v * cosA + cross(axis, v) * sinA + axis * dot(axis, v) * (1.0 - cosA);
}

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
    
    return mat3(T, B, N);
}

vec3 perturbNormal(vec3 N, vec3 p, vec2 uv, vec3 map, float strength) {
    vec3 NfromMap = map * 2.0 - 1.0;
    NfromMap.xy *= strength;
    mat3 TBN = cotangentFrame(N, p, uv);
    return normalize(TBN * NfromMap);
}

// Terrain self-shadowing using height-map horizon approximation
// Returns visibility in [0, 1] where 1 = fully lit, 0 = fully shadowed
// Samples height map along the light direction to detect occlusion
// Uses full 16-bit height precision (R=high byte, G=low byte)
float calculateTerrainShadow(vec3 geometricNormal, vec3 lightDir, vec4 heightMapSample, vec2 uv, vec3 worldPos, vec2 unwrappedUV) {
    // Skip shadow calculation on night side (no direct light)
    float NdotL = dot(geometricNormal, lightDir);
    if(NdotL <= 0.0) {
        return 1.0;
    }

    // Decode 16-bit height from RG channels: R=high byte, G=low byte
    // Both normalized to [0,1], so elevation = R + G/255.0
    float height = heightMapSample.r + heightMapSample.g / 255.0;

    // Height scale - convert normalized [0,1] to world-space height
    const float HEIGHT_SCALE = 0.05;
    const float SHADOW_BIAS = 0.005;
    const int SHADOW_SAMPLES = 6;

    // Build tangent frame for UV-space light direction
    // Use the same cotangent frame as normal mapping
    mat3 TBN = cotangentFrame(geometricNormal, worldPos, unwrappedUV);
    
    // Transform light direction into tangent space
    vec3 lightTangentSpace = normalize(TBN * lightDir);
    
    // Project onto tangent plane (remove normal component)
    vec2 lightUV = lightTangentSpace.xy;
    float lightTangentLen = length(lightUV);
    if(lightTangentLen < 1e-4) {
        return 1.0; // Light is straight up, no terrain shadow
    }
    lightUV /= lightTangentLen;

    // Current surface height (world-space)
    float currentHeight = height * HEIGHT_SCALE;

    // Horizon angle accumulator (measured above tangent plane)
    float maxHorizonAngle = 0.0;

    // March along light direction in UV space
    // Step size accounts for spherical metric: longitude shrinks toward poles
    float stepSize = 0.002; // Base UV step (adjust if needed)
    
    for(int i = 1; i <= SHADOW_SAMPLES; i++) {
        float t = float(i) * stepSize;
        vec2 sampleUV = uv + lightUV * t;
        
        // Sample height at this position
        vec4 sampleHeightPacked = texture(uHeightMap, sampleUV);
        float sampleHeight = (sampleHeightPacked.r + sampleHeightPacked.g / 255.0) * HEIGHT_SCALE;
        
        // Height difference (world-space)
        float heightDiff = sampleHeight - currentHeight;
        
        // Distance traveled in tangent plane (world-space approximation)
        // Account for planet radius: texture step * planet_radius * scale
        // For now use proportional distance, normalize by step
        float dist = t * lightTangentLen;
        
        // Horizon angle above tangent plane
        if(dist > 0.0 && heightDiff > 0.0) {
            float horizonAngle = atan(heightDiff / dist) - SHADOW_BIAS;
            maxHorizonAngle = max(maxHorizonAngle, horizonAngle);
        }
    }
    
    // Light elevation above tangent plane (complement of lightAngle from normal)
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

void main() {
    vec3 geometricNormal = normalize(vNormal);
    if(vTilt.w != 0.0) {
        geometricNormal = rotateAboutAxis(geometricNormal, -vTilt.w, vTilt.xyz);
    }
    float u = 0.5 + atan(geometricNormal.z, geometricNormal.x) * 0.15915494309; // 1/(2*PI)
    float v = 0.5 + asin(geometricNormal.y) * 0.31830988618; // 1/PI
    float spunU = fract(u - vRotationAngle * 0.15915494309); // 1/(2*PI)
    
    // Unwrapped UV for derivative calculations (no fract, no texture offset)
    // Include vTexScale so derivatives correctly account for texture scaling
    // This prevents discontinuities at texture seams from corrupting tangent derivatives
    vec2 unwrappedUV = vec2(u - vRotationAngle * 0.15915494309, v) * vTexScale;
    
    // Wrapped UV for texture sampling
    vec2 texCoord = vec2(spunU, v) * vTexScale + vTexOffset;

    vec3 viewDir = normalize(uCameraPosition - vWorldPos);
    float NdotL = dot(geometricNormal, vLightDir);

    // Sample textures (batch sampling to help GPU texture cache)
    vec3 dayColor = texture(uTexture, texCoord).rgb;
    vec3 nightColor = texture(uNightTexture, texCoord).rgb;
    float roughness = texture(uRoughness, texCoord).r;
    vec3 normalMapSample = texture(uNormalMap, texCoord).rgb;
    vec4 heightMapSample = texture(uHeightMap, texCoord);

    // Perturb normal using cotangent frame (consistent tangent space)
    // Use world position and unwrapped UV for stable derivatives across seams
    // Normal map strength of 1.0 for full effect, 0.0 for flat
    float normalStrength = 1.0;
    vec3 mappedNormal = perturbNormal(geometricNormal, vWorldPos, unwrappedUV, normalMapSample, normalStrength);

    // Blend between geometric and mapped normal
    // smoothstep(edge0, edge1, x) returns 0 for x <= edge0, 1 for x >= edge1
    // We want mapped normal on lit hemisphere (NdotL > 0), geometric on night side
    float normalBlend = smoothstep(-0.1, 0.1, NdotL);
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
        
        if(uHdrMode > 0.5) {
            // Stars are brighter than planets: scale into HDR range so the
            // brightest core exceeds 1.0 and blooms, but keep most of the
            // disk below ~1.0 so ACES tone mapping preserves surface detail
            // (granulation + sunspots) instead of crushing it to white.
            color *= 4.0;
            // Output LINEAR HDR - tone mapping happens in post-process
        } else {
            // Non-HDR: apply tone mapping and gamma directly
            color = ACESFilm(color);
            color = pow(color, vec3(1.0 / 2.2));
        }
        fragColor = vec4(mix(color, color * uTintColor, uTintAlpha), 1.0);
    } else {
        float diff = max(0.0, NdotL);
        float VdotN = max(dot(viewDir, geometricNormal), 0.0);

        // Blinn-Phong specular with energy conservation
        // Use geometric normal for specular to avoid normal map noise on large-scale highlights
        vec3 halfVec = normalize(vLightDir + viewDir);
        vec3 specNormal = geometricNormal;
        float NdotH = max(dot(specNormal, halfVec), 0.0);
        float VdotH = max(dot(viewDir, halfVec), 0.0);

        // Specular with Fresnel - F0 is constant for dielectric (0.03), not roughness-dependent
        // For metallic surfaces, a separate metallic map would be needed
        float F0 = 0.03;
        float fresnel = fresnelSchlick(VdotH, F0);
        float spec = specularBlinnPhong(NdotH, roughness) * fresnel;

        // Specular color (tinted by light color for colored stars)
        // Only apply specular on lit hemisphere (mask with diff)
        vec3 specular = vLightColor * spec * (1.0 - roughness) * diff;

        // Water/ocean enhancement: stronger glint on smooth surfaces (low roughness)
        // smoothstep(edge0, edge1, x) returns 0 for x <= edge0, 1 for x >= edge1
        // For water (roughness ~ 0), we want STRONG glint -> 1.0 - smoothstep(0.0, 0.1, roughness)
        float waterGlint = 1.0 - smoothstep(0.0, 0.1, roughness); // 1.0 at roughness=0, 0.0 at roughness>=0.1
        specular *= (1.0 + waterGlint * 3.0); // Up to 4x boost for perfectly smooth water

        // Additional Fresnel-based water specular at grazing angles
        // Water mask: strong for smooth surfaces (water), weak for rough (land)
        float waterMask = 1.0 - smoothstep(0.0, 0.15, roughness); // 1.0 at roughness=0, 0.0 at roughness>=0.15
        float waterFresnel = pow(1.0 - VdotN, 5.0);
        specular += vLightColor * waterFresnel * waterMask * 0.8 * diff;

        // Terrain self-shadowing from height map
        // Returns visibility in [0, 1] where 1 = fully lit, 0 = fully shadowed
        // Only applies on lit hemisphere (NdotL > 0)
        float terrainShadow = calculateTerrainShadow(geometricNormal, vLightDir, heightMapSample, texCoord, vWorldPos, unwrappedUV);
        
        // Energy-conserving diffuse using MAPPED normal for surface detail
        // This allows normal maps to affect diffuse shading (bumpy surface catches light differently)
        float diffuse = diffuseLambert(max(dot(normal, vLightDir), 0.0));
        
        // Apply terrain shadow to direct diffuse (but not ambient)
        // Mix with full lighting based on shadow strength
        const float SHADOW_STRENGTH = 0.65;
        float shadowVisibility = mix(1.0, terrainShadow, SHADOW_STRENGTH);
        vec3 directDiffuse = dayColor * vLightColor * diffuse * shadowVisibility;
        vec3 ambient = dayColor * uAmbientColor * 0.15;
        
        // Apply terrain shadow to specular as well
        specular *= shadowVisibility;
        
        // Direct lighting (diffuse + specular) - will have atmospheric transmittance applied
        vec3 directLighting = directDiffuse + specular;
        // Apply atmospheric transmittance to direct sunlight only (not ambient, night, clouds)
        // Clamp for safety: planets without atmospheres should get full transmission
        float atmosphereT = clamp(uAtmosphereTransmittance, 0.0, 1.0);
        directLighting *= atmosphereT;
        
        // Base color: ambient + direct lighting
        vec3 color = ambient + directLighting;
        
        // Night side: blend to night texture on unlit hemisphere
        // Use smoothstep for smoother terminator transition
        float nightBlend = 1.0 - smoothstep(-0.08, 0.08, NdotL);
        color = mix(color, nightColor, nightBlend);
        
        // Subsurface scattering approximation for thin atmosphere at terminator
        if(NdotL < 0.0 && NdotL > -0.2) {
            float sss = smoothstep(-0.2, 0.0, NdotL);
            color += vLightColor * (1.0 + NdotL) * 0.15 * sss;
        }

if(vCloudPage > -0.5) {
            float cloudAlpha = texture(uCloudTexture, texCoord).a;
            
            // Soft cloud edges - use smoothstep for feathering
            float cloudEdge = smoothstep(0.05, 0.3, cloudAlpha);
            
            // Cloud shadows darken the surface beneath thick clouds (day only)
            float cloudShadow = clamp(cloudAlpha * 0.5 * diff, 0.0, 0.5);
            color *= (1.0 - cloudShadow);
            
            // Cloud lighting - clouds receive light independently (no terrain shadow)
            // Use direct diffuse + specular without terrain shadow, but with atmospheric transmission
            float cloudDiffuse = diffuseLambert(max(dot(normal, vLightDir), 0.0));
            vec3 cloudDirectDiffuse = dayColor * vLightColor * cloudDiffuse;
            vec3 cloudSpecular = specular / max(shadowVisibility, 0.001); // Remove terrain shadow from specular
            
            // Atmospheric transmission for clouds (separate from surface)
            float cloudAtmosphereT = clamp(uAtmosphereTransmittance, 0.0, 1.0);
            vec3 cloudDirectLighting = (cloudDirectDiffuse + cloudSpecular) * cloudAtmosphereT;
            
            float cloudLight = smoothstep(-0.1, 0.2, NdotL);
            vec3 cloudColor = mix(ambient, cloudDirectLighting, cloudLight);
            // Clouds are brighter than the surface: blend toward white based on illumination
            cloudColor = mix(cloudColor, vec3(1.0), cloudLight * 0.4);
            
            // Cloud self-shadowing (darker at terminator and night side)
            float cloudSelfShadow = 1.0 - smoothstep(-0.2, 0.0, NdotL);
            cloudColor *= (1.0 - cloudSelfShadow * 0.3);
            
            // Clamp cloud blend factor to prevent overshoot, with soft edges
            float cloudBlend = min(cloudAlpha * 1.5 * diff * cloudEdge, 1.0);
            color = mix(color, cloudColor, cloudBlend);
        }
        
        if(uHdrMode > 0.5) {
            // HDR mode: output LINEAR color (no tone mapping, no gamma)
            // Tone mapping will be applied in the post-process pass
        } else {
            // Non-HDR: apply tone mapping and gamma directly
            color = ACESFilm(color);
            color = pow(color, vec3(1.0 / 2.2));
        }

        fragColor = vec4(mix(color, color * uTintColor, uTintAlpha), 1.0);
    }
}
`;
