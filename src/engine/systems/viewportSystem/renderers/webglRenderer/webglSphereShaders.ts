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
in vec2 aInstanceTexOffset;
in vec2 aInstanceTexScale;
in vec3 aInstanceEmissiveCloud;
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
    vEmissive = aInstanceEmissiveCloud.x;
    vWorldPos = worldPos.xyz;
    vTexOffset = aInstanceTexOffset;
    vTexScale = aInstanceTexScale;
    vCloudPage = aInstanceEmissiveCloud.y;
    vRotationAngle = aInstanceEmissiveCloud.z;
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
uniform float uIntensity;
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
    
    // Normalize weights
    for(int i = 0; i < 9; i++) {
        weights[i] /= sum;
    }
    
    vec4 color = vec4(0.0);
    for(int i = 0; i < 9; i++) {
        color += texture(uTexture, vTexCoord + texelSize * offsets[i]) * weights[i];
    }
    
    fragColor = color * uIntensity;
}
`;

export const EXTRACT_BLOOM_FRAGMENT_SHADER_SOURCE = `#version 300 es
precision highp float;
in vec2 vTexCoord;
uniform sampler2D uHdrTexture;
uniform float uBloomThreshold;
uniform float uBloomKnee;
out vec4 fragColor;

void main() {
    vec4 hdr = texture(uHdrTexture, vTexCoord);
    float brightness = dot(hdr.rgb, vec3(0.299, 0.587, 0.114));
    // Soft threshold with knee for smoother transitions
    float contrib = max(brightness - uBloomThreshold, 0.0);
    float knee = uBloomKnee * uBloomThreshold;
    contrib = contrib * contrib / (contrib + knee + 1e-5);
    // Preserve color information, scale by contribution
    fragColor = vec4(hdr.rgb * contrib, hdr.a);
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
    intensity: WebGLUniformLocation | null;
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
    const fragmentShader = compileShader(gl, gl.FRAGMENT_SHADER, fragSource)

    const program = gl.createProgram()!
    gl.attachShader(program, vertexShader)
    gl.attachShader(program, fragmentShader)
    gl.linkProgram(program)

    if(!gl.getProgramParameter(program, gl.LINK_STATUS)) {
        const info = gl.getProgramInfoLog(program)
        gl.deleteProgram(program)
        throw new Error(`Shader program link error: ${info} `)
    }

    // Validate program
    gl.validateProgram(program)
    if(!gl.getProgramParameter(program, gl.VALIDATE_STATUS)) {
        const info = gl.getProgramInfoLog(program)
        console.warn(`Shader program validation warning: ${info}`)
    }

    gl.deleteShader(vertexShader)
    gl.deleteShader(fragmentShader)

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
}

export function createBlurShaderProgram(gl: WebGL2RenderingContext): ShaderProgram<BlurAttribs, BlurUniforms> {
    return buildShaderProgram<BlurAttribs, BlurUniforms>(gl, FULLSCREEN_QUAD_VERTEX_SHADER_SOURCE, BLUR_FRAGMENT_SHADER_SOURCE, FULLSCREEN_QUAD_ATTRIBS, [
        ["texture", "uTexture"],
        ["direction", "uDirection"],
        ["sigma", "uSigma"],
        ["intensity", "uIntensity"],
    ])
}

export function createExtractBloomShaderProgram(gl: WebGL2RenderingContext): ShaderProgram {
    return buildShaderProgram(gl, FULLSCREEN_QUAD_VERTEX_SHADER_SOURCE, EXTRACT_BLOOM_FRAGMENT_SHADER_SOURCE, FULLSCREEN_QUAD_ATTRIBS, [
        ["texture", "uHdrTexture"],
        ["bloomThreshold", "uBloomThreshold"],
        ["bloomKnee", "uBloomKnee"],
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
uniform vec3 uAmbientColor;
uniform vec3 uCameraPosition;
uniform vec3 uTintColor;
uniform float uTintAlpha;
uniform float uHdrMode;

layout(location = 0) out vec4 fragColor;

${ACES_FILM_FUNCTION}

vec3 rotateAboutAxis(vec3 v, float angle, vec3 axis) {
    axis = normalize(axis);
    float cosA = cos(angle);
    float sinA = sin(angle);
    return v * cosA + cross(axis, v) * sinA + axis * dot(axis, v) * (1.0 - cosA);
}

// Cotangent frame for consistent tangent-space normal mapping
mat3 cotangentFrame(vec3 N, vec3 p, vec2 uv) {
    vec3 dp1 = dFdx(p);
    vec3 dp2 = dFdy(p);
    vec2 duv1 = dFdx(uv);
    vec2 duv2 = dFdy(uv);
    vec3 dp2perp = cross(dp2, N);
    vec3 dp1perp = cross(N, dp1);
    vec3 T = dp2perp * duv1.x + dp1perp * duv2.x;
    vec3 B = dp2perp * duv1.y + dp1perp * duv2.y;
    float invmax = inversesqrt(max(dot(T, T), dot(B, B)));
    return mat3(T * invmax, B * invmax, N);
}

vec3 perturbNormal(vec3 N, vec3 V, vec2 uv, vec3 map, float strength) {
    vec3 NfromMap = map * 2.0 - 1.0;
    NfromMap.xy *= strength;
    mat3 TBN = cotangentFrame(N, -V, uv);
    return normalize(TBN * NfromMap);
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

// Smoothstep with clamped edges to prevent artifacts at texture seams
float smoothstepClamped(float edge0, float edge1, float x) {
    return smoothstep(edge0, edge1, clamp(x, edge0, edge1));
}

void main() {
    vec3 geometricNormal = normalize(vNormal);
    if(vTilt.w != 0.0) {
        geometricNormal = rotateAboutAxis(geometricNormal, -vTilt.w, vTilt.xyz);
    }
    float u = 0.5 + atan(geometricNormal.z, geometricNormal.x) * 0.15915494309; // 1/(2*PI)
    float v = 0.5 + asin(geometricNormal.y) * 0.31830988618; // 1/PI
    float spunU = fract(u - vRotationAngle * 0.15915494309); // 1/(2*PI)
    vec2 texCoord = vec2(spunU, v) * vTexScale + vTexOffset;

    vec3 viewDir = normalize(uCameraPosition - vWorldPos);
    float NdotL = dot(geometricNormal, vLightDir);

    // Sample textures (batch sampling to help GPU texture cache)
    vec3 dayColor = texture(uTexture, texCoord).rgb;
    vec3 nightColor = texture(uNightTexture, texCoord).rgb;
    float roughness = texture(uRoughness, texCoord).r;
    vec3 normalMapSample = texture(uNormalMap, texCoord).rgb;

    // Perturb normal using cotangent frame (consistent tangent space)
    // Normal map strength of 1.0 for full effect, 0.0 for flat
    float normalStrength = 1.0;
    vec3 mappedNormal = perturbNormal(geometricNormal, viewDir, texCoord, normalMapSample, normalStrength);

    // Blend between geometric and mapped normal near terminator
    // smoothstep(edge0, edge1, x) returns 0 for x <= edge0, 1 for x >= edge1
    // We want mapped normal near terminator (NdotL ~ 0), geometric at poles
    float normalBlend = smoothstep(-0.1, 0.1, NdotL);
    vec3 normal = normalize(mix(geometricNormal, mappedNormal, normalBlend));

    if(vEmissive > 0.5) {
        vec3 color = dayColor;
        // Soft limb glow for stars (atmosphere/prominence extending beyond the disk)
        vec2 localUV = (texCoord - vTexOffset) * (2.0 / vTexScale) - 1.0; // [-1,1] range
        float dist = length(localUV);
        // smoothstep(edge0, edge1, x): glow from 0.85 to 1.0
        float limbGlow = smoothstep(0.85, 1.0, dist);
        
        // Chromatic limb glow - slightly different intensity per channel
        vec3 limbColor = vec3(1.0, 0.9, 0.7) * limbGlow * 0.6;
        color *= 1.0 + limbColor;
        
        // Core brightening for stars
        float coreGlow = smoothstep(0.95, 1.0, dist);
        color += vec3(1.0, 0.95, 0.8) * coreGlow * 0.4;
        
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
        vec3 halfVec = normalize(vLightDir + viewDir);
        // Use geometric normal for specular to avoid normal map noise on highlights
        vec3 specNormal = mix(geometricNormal, normal, roughness);
        float NdotH = max(dot(specNormal, halfVec), 0.0);
        float VdotH = max(dot(viewDir, halfVec), 0.0);

        // Specular with Fresnel
        float F0 = mix(0.03, 1.0, roughness); // Dielectric to metallic
        float fresnel = fresnelSchlick(VdotH, F0);
        float spec = specularBlinnPhong(NdotH, roughness) * fresnel;

        // Specular color (tinted by light color for colored stars)
        vec3 specular = vLightColor * spec * (1.0 - roughness);

        // Stronger specular glint on smooth surfaces (ocean/water)
        // smoothstep(edge0, edge1, x): glint for roughness < 0.1
        float glint = smoothstep(0.0, 0.1, roughness);
        specular *= (1.0 + glint * 2.0);

        // Fresnel-based water specular enhancement at grazing angles
        float waterFresnel = pow(1.0 - VdotN, 5.0);
        float waterMask = smoothstep(0.0, 0.15, roughness); // Strong for very smooth (water)
        specular += vLightColor * waterFresnel * waterMask * 0.5 * diff;

        // Energy-conserving diffuse
        float diffuse = diffuseLambert(NdotL);
        vec3 lit = dayColor * vLightColor * diffuse + specular;
        vec3 ambient = dayColor * uAmbientColor * 0.15;

        // Mix ambient and lit based on diffuse - THIS IS THE ONLY PLACE diff IS APPLIED
        vec3 color = mix(ambient, lit, diff);
        color = color + nightColor * (1.0 - diff);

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
            
            // Cloud lighting - clouds receive light independently
            float cloudLight = smoothstep(-0.1, 0.2, NdotL);
            vec3 cloudColor = mix(ambient, lit, cloudLight);
            // Clouds are brighter than the surface: blend toward white based on illumination
            cloudColor = mix(cloudColor, vec3(1.0), cloudLight * 0.6);
            
            // Cloud self-shadowing (darker at terminator)
            float cloudSelfShadow = smoothstep(-0.2, 0.0, NdotL);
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
