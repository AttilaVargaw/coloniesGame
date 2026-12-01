import { buildShaderProgram } from "./webglSphereShaders"
import type { ShaderProgram, ShaderProgramAttribs, ShaderProgramUniforms } from "./ShaderProgram"
import { PI } from "./common";

const ATMOSPHERE_VERTEX_SHADER_SOURCE = `#version 300 es
in vec3 aPosition;
in vec3 aNormal;

in mat4 aInstanceModel;
in mat3 aInstanceNormalMatrix;
in vec3 aInstanceLightDir;
in vec3 aInstanceLightColor;
in vec4 aInstanceAtmosParams; // thickness, planetRadius, rayleigh, scaleHeight
in vec3 aInstanceSkyColor;
in vec4 aInstanceMieParams; // x=mieStrength, y=mieAnisotropy, z=multipleScatterStrength, w=unused
in vec3 aInstancePlanetCenter;

uniform mat4 uView;
uniform mat4 uProjection;
uniform vec3 uCameraPosition;

out vec3 vNormal;
out vec3 vLightDir;
out vec3 vLightColor;
out vec3 vWorldPos;
out vec4 vAtmosParams;
out vec3 vSkyColor;
out vec4 vMieParams; // x=mieStrength, y=mieAnisotropy, z=multipleScatterStrength, w=unused
out vec3 vPlanetCenter;

void main() {
    vec4 worldPos = aInstanceModel * vec4(aPosition, 1.0);
    vNormal = normalize(aInstanceNormalMatrix * aNormal);
    vLightDir = normalize(aInstanceLightDir);
    vLightColor = aInstanceLightColor;
    vWorldPos = worldPos.xyz;
    vAtmosParams = aInstanceAtmosParams;
    vSkyColor = aInstanceSkyColor;
    vMieParams = aInstanceMieParams;
    vPlanetCenter = aInstancePlanetCenter;
    gl_Position = uProjection * uView * worldPos;
}`;

const ATMOSPHERE_FRAGMENT_SHADER_SOURCE = `#version 300 es
precision highp float;

${PI}

in vec3 vNormal;
in vec3 vLightDir;
in vec3 vLightColor;
in vec3 vWorldPos;
in vec4 vAtmosParams; // thickness, planetRadius, rayleigh, scaleHeight
in vec3 vSkyColor;
in vec4 vMieParams; // x=mieStrength, y=mieAnisotropy, z=multipleScatterStrength, w=unused
in vec3 vPlanetCenter;

uniform vec3 uCameraPosition;
uniform int uQualityLevel; // 0=low, 1=medium, 2=high, 3=ultra

layout(location = 0) out vec4 fragColor;

// Rayleigh scattering coefficients (wavelength dependent: blue scatters more)
vec3 rayleighCoefficients() {
    // Proper wavelength-dependent Rayleigh scattering (λ^-4)
    // Approximate wavelengths for RGB: 650nm (red), 550nm (green), 450nm (blue)
    // Scattering coefficient ∝ 1/λ^4
    // Normalized so green = 1.0
    // Red: (550/650)^4 ≈ 0.512, Green: 1.0, Blue: (550/450)^4 ≈ 2.23
    return vec3(0.512, 1.0, 2.23);
}

float rayleighPhase(float cosTheta) {
    return (3.0 / (16.0 * PI)) * (1.0 + cosTheta * cosTheta);
}

// Henyey-Greenstein phase function for Mie scattering (normalized)
float miePhase(float cosTheta, float g) {
    float denom = 1.0 + g * g - 2.0 * g * cosTheta;
    denom = max(denom, 0.001);
    return (1.0 - g * g) / (4.0 * PI * pow(denom, 1.5));
}

// Exponential density falloff
float atmosphereDensity(float altitude, float scaleHeight) {
    return exp(-max(altitude, 0.0) / scaleHeight);
}

// Ray-sphere intersection: returns true if ray intersects sphere
// Outputs tNear and tFar (entry and exit distances along ray)
bool intersectSphere(vec3 rayOrigin, vec3 rayDir, float sphereRadius, out float tNear, out float tFar) {
    float b = 2.0 * dot(rayOrigin, rayDir);
    float c = dot(rayOrigin, rayOrigin) - sphereRadius * sphereRadius;
    float disc = b * b - 4.0 * c;
    if(disc < 0.0) return false;
    float sqrtDisc = sqrt(disc);
    tNear = (-b - sqrtDisc) * 0.5;
    tFar = (-b + sqrtDisc) * 0.5;
    return true;
}

// Sample density at a point along the ray (in planet-relative coordinates)
float sampleDensity(vec3 point, float planetRadius, float thickness, float scaleHeight) {
    float r = length(point);
    float altitude = r - planetRadius;
    if(altitude < 0.0 || altitude > thickness) return 0.0;
    float sh = scaleHeight > 0.0 ? scaleHeight : thickness * 0.35;
    return atmosphereDensity(altitude, sh);
}

// Planet-shadow intersection test with scale-aware epsilon
// Returns true if the forward light-ray intersects the planet before leaving atmosphere
bool isPlanetOccluded(
    vec3 samplePos,
    vec3 lightDir,
    vec3 planetCenter,
    float planetRadius,
    float atmosphereExit
) {
    float tNear, tFar;
    if(!intersectSphere(samplePos - planetCenter, lightDir, planetRadius, tNear, tFar)) {
        return false;
    }

    // Scale-aware surface epsilon to avoid floating-point instability near surface
    // 1e-6 relative to planet radius, with 1e-5 absolute minimum
    float surfaceEpsilon = max(planetRadius * 1e-6, 1e-5);
    
    // Explicit check for sample at or very near the planet surface
    vec3 radial = samplePos - planetCenter;
    float radialLength = length(radial);
    
    if(radialLength <= 1e-8) {
        return true; // At planet center - fully occluded
    }
    
    // Check if sample is actually within surface tolerance
    float altitude = radialLength - planetRadius;
    
    if(abs(altitude) <= surfaceEpsilon) {
        vec3 radialDirection = radial / radialLength;
        float radialLightDot = dot(radialDirection, lightDir);
        
        // Outward or tangent ray from surface: not occluded by planet
        if(radialLightDot >= 0.0) {
            return false;
        }
    }
    
    // Forward intersection interval for remaining cases
    float entry = max(tNear, 0.0);
    float exit = tFar;
    
    // Require a meaningful forward intersection through the planet
    bool meaningfulIntersection = exit > entry + surfaceEpsilon;
    
    // Planet blocks light if intersection occurs before atmosphere exit
    return meaningfulIntersection && (entry < atmosphereExit);
}

// Compute light transmittance from a sample point to the sun
// Optimized: uses analytic approximation for light path through atmosphere
float computeLightTransmittance(
    vec3 samplePos, vec3 lightDir, vec3 planetCenter,
    float planetRadius, float thickness, float scaleHeight,
    float rayleigh, float mieStrength, int lightSamples
) {
    float outerRadius = planetRadius + thickness;
    
    float tLightNear, tLightFar;
    if(!intersectSphere(samplePos - planetCenter, lightDir, outerRadius, tLightNear, tLightFar)) {
        return 1.0; // No atmosphere intersection
    }
    
    // Planet-shadow intersection test
    if(isPlanetOccluded(samplePos, lightDir, planetCenter, planetRadius, tLightFar)) {
        return 0.0;
    }
    
    // For low quality, use curvature-aware approximation
    if(lightSamples <= 2) {
        // Use analytic approximation for light optical depth based on altitude
        // This avoids expensive ray marching for every view sample
        float densityAtSample = sampleDensity(samplePos - planetCenter, planetRadius, thickness, scaleHeight);
        
        // Low-quality approximation: smooth curvature-aware optical-depth estimate.
        // This is a practical secant heuristic, not an exact Chapman integral.
        // solar zenith cosine at sample: mu = dot(lightDir, radialDirection)
        // lightDir points from planet toward star. mu = 1 when sun is directly overhead.
        vec3 radial = samplePos - planetCenter;
        float radialLength = length(radial);
        
        if(radialLength <= 1e-8) {
            return 1.0; // At planet center - no atmosphere
        }
        
        vec3 radialDirection = radial / radialLength;
        float mu = dot(lightDir, radialDirection);
        
        float sh = scaleHeight > 0.0 ? scaleHeight : thickness * 0.35;
        
        // Dimensionless curvature parameter: a = (R + h) / H
        float curvatureParam = radialLength / sh;
        
        // Continuous curvature-aware secant approximation
        // For plane-parallel: secant = 1/mu
        // For spherical: use sqrt(mu^2 + 1/a^2) as curvature-aware denominator
        float curvatureTerm = inversesqrt(max(curvatureParam, 1.0));
        float effectiveMu = sqrt(mu * mu + curvatureTerm * curvatureTerm);
        
        float secant = 1.0 / max(effectiveMu, 1e-4);
        secant = min(secant, 100.0);
        float lightPathLength = sh * secant;
        
        // Average density along light path (no double falloff - sampleDensity already returns exp(-altitude/sh))
        float avgDensity = densityAtSample;
        
        float lightOpticalDepthR = avgDensity * lightPathLength * rayleigh;
        float lightOpticalDepthM = avgDensity * lightPathLength * mieStrength;
        
        return exp(-lightOpticalDepthR - lightOpticalDepthM);
    }
    
    // Higher quality: use actual ray marching
    float tStart = max(tLightNear, 0.0);
    float tEnd = tLightFar;
    float lightLength = max(tEnd - tStart, 0.0);
    
    if(lightLength <= 0.0) return 1.0;
    
    float lightOpticalDepthR = 0.0;
    float lightOpticalDepthM = 0.0;
    
    for(int j = 0; j < lightSamples; j++) {
        float lt = (float(j) + 0.5) / float(lightSamples) * lightLength + tStart;
        vec3 lightSamplePos = samplePos + lightDir * lt;
        float lightDensity = sampleDensity(lightSamplePos - planetCenter, planetRadius, thickness, scaleHeight);
        if(lightDensity <= 0.0) continue;
        float lightDt = lightLength / float(lightSamples);
        lightOpticalDepthR += lightDensity * lightDt * rayleigh;
        lightOpticalDepthM += lightDensity * lightDt * mieStrength;
    }
    
    return exp(-lightOpticalDepthR - lightOpticalDepthM);
}

// Ray march through atmosphere to calculate integrated optical depth and scattering
// Returns (transmission, scatteredRadiance, solarVisibility)
void integrateAtmosphere(
    vec3 rayOrigin, vec3 rayDir, vec3 planetCenter,
    float planetRadius, float thickness, float scaleHeight,
    float rayleigh, float mieStrength, float mieAnisotropy,
    vec3 vLightDir, vec3 vLightColor,
    int viewSamples, int lightSamples,
    float maxDistance,
    out float transmission, out vec3 scatteredRadiance,
    out float solarVisibility
) {
    float outerRadius = planetRadius + thickness;
    
    float tNear, tFar;
    if(!intersectSphere(rayOrigin - planetCenter, rayDir, outerRadius, tNear, tFar)) {
        transmission = 1.0;
        scatteredRadiance = vec3(0.0);
        solarVisibility = 0.0;
        return;
    }
    
    // Clamp to valid range
    float tStart = max(tNear, 0.0);
    float tEnd = min(tFar, maxDistance);
    
    // Check for planet intersection - clip integration at planet surface
    float tPlanetNear, tPlanetFar;
    bool hitPlanet = intersectSphere(rayOrigin - planetCenter, rayDir, planetRadius, tPlanetNear, tPlanetFar);
    if(hitPlanet) {
        float planetEntry = tPlanetNear >= 0.0 ? tPlanetNear : tPlanetFar;
        if(planetEntry >= 0.0) {
            tEnd = min(tEnd, planetEntry);
        }
    }
    
    float viewLength = max(tEnd - tStart, 0.0);
    if(viewLength <= 0.0) {
        transmission = 1.0;
        scatteredRadiance = vec3(0.0);
        solarVisibility = 0.0;
        return;
    }
    
    // Rayleigh coefficients
    vec3 rayleighCoeff = rayleighCoefficients();
    float g = mieAnisotropy;
    
    // Phase functions
    // rayDir points from camera into scene, vLightDir points from planet toward star
    // For forward Mie scattering (g > 0), cosTheta = 1 when looking toward light
    float cosTheta = clamp(dot(rayDir, vLightDir), -1.0, 1.0);
    float phaseR = rayleighPhase(cosTheta);
    float phaseM = miePhase(cosTheta, g);
    
    // Accumulate view optical depth and scattering
    float viewOpticalDepthR = 0.0;
    float viewOpticalDepthM = 0.0;
    vec3 totalScattered = vec3(0.0);
    
    // Solar visibility accumulation (for day/night illumination)
    float solarVisAccum = 0.0;
    float densityAccum = 0.0;
    
    // View ray integration
    for(int i = 0; i < viewSamples; i++) {
        float t = (float(i) + 0.5) / float(viewSamples) * viewLength + tStart;
        vec3 samplePos = rayOrigin + rayDir * t;
        vec3 planetRelPos = samplePos - planetCenter;
        float density = sampleDensity(planetRelPos, planetRadius, thickness, scaleHeight);
        
        if(density <= 0.0) continue;
        
        float dt = viewLength / float(viewSamples);
        
        // Calculate transmittance from camera to this sample
        float viewTransR = exp(-viewOpticalDepthR);
        float viewTransM = exp(-viewOpticalDepthM);
        float T_view = viewTransR * viewTransM;
        
        // Calculate transmittance from this sample to the sun
        float T_light = computeLightTransmittance(
            samplePos, vLightDir, planetCenter,
            planetRadius, thickness, scaleHeight,
            rayleigh, mieStrength, lightSamples
        );
        
        // Accumulate solar visibility for day/night factor
        // Weight by T_view so farther samples contribute less to visible illumination
        solarVisAccum += density * T_view * T_light;
        densityAccum += density * T_view;
        
        // Apply sunset tint based on light path optical depth
        // sunsetFactor increases as light travels through more atmosphere
        float sunsetFactor = smoothstep(0.0, 3.0, -log(max(T_light, 0.001)));
        
        // Wavelength-dependent sunset: blue extinguishes faster than red
        // Rayleigh extinction is stronger for blue, so transmitted light reddens
        vec3 extinctionRatios = vec3(0.57, 1.0, 2.32); // Same as Rayleigh scattering ratios
        vec3 sunsetTint = vec3(1.0, 0.7, 0.3) * (1.0 + extinctionRatios * 0.3);
        vec3 lightColorTinted = mix(vLightColor, vLightColor * sunsetTint, sunsetFactor * 0.6);
        
        // In-scattering: T_view * T_light * density * phase * coeff * dt
        float scatterWeight = T_view * T_light * density * dt;
        totalScattered += scatterWeight * lightColorTinted * (
            rayleighCoeff * phaseR * rayleigh + 
            vec3(0.95, 0.95, 1.0) * phaseM * mieStrength
        );
        
        // Accumulate view optical depth for next sample
        viewOpticalDepthR += density * dt * rayleigh;
        viewOpticalDepthM += density * dt * mieStrength;
    }
    
    // Final transmission from camera to fragment
    transmission = exp(-viewOpticalDepthR - viewOpticalDepthM);
    scatteredRadiance = totalScattered;
    
    // Output solar visibility for illumination
    solarVisibility = densityAccum > 1e-5 ? clamp(solarVisAccum / densityAccum, 0.0, 1.0) : 0.0;
}

void main() {
    if(vAtmosParams.x <= 0.0) {
        discard;
    }

    float thickness = vAtmosParams.x;
    float planetRadius = vAtmosParams.y;
    float rayleigh = vAtmosParams.z;
    float scaleHeight = vAtmosParams.w;

    // Early exit for invalid parameters
    if(thickness <= 0.0 || planetRadius <= 0.0 || rayleigh < 0.0) {
        discard;
    }

    // Clamp scale height to safe range
    float sh = scaleHeight > 0.0 ? scaleHeight : thickness * 0.35;
    sh = max(sh, thickness * 0.01);

    // Clamp Mie anisotropy to safe range
    float mieAnisotropy = clamp(vMieParams.y, -0.99, 0.99);
    float mieStrength = max(vMieParams.x, 0.0);

    vec3 normal = normalize(vNormal);
    
    // Calculate view direction from camera to fragment
    vec3 camToFrag = vWorldPos - uCameraPosition;
    float camDist = length(camToFrag);
    
    // Handle camera very close to fragment (avoid division by zero)
    if(camDist < 1e-6) {
        discard;
    }
    
    vec3 viewRayDir = camToFrag / camDist;
    vec3 viewDir = -viewRayDir;
    
    // Camera-to-planet-center distance for inside-atmosphere/planet checks
    float cameraPlanetDistance = length(uCameraPosition - vPlanetCenter);

    // Discard if camera is inside the planet (avoids seeing through planet)
    if(cameraPlanetDistance < planetRadius) {
        discard;
    }

    // Quality settings based on uniform
    // 0=low (4 view, 2 light), 1=medium (8 view, 4 light), 2=high (16 view, 8 light), 3=ultra (24 view, 12 light)
    int viewSamples;
    int lightSamples;
    if(uQualityLevel <= 0) {
        viewSamples = 4;
        lightSamples = 2;
    } else if(uQualityLevel == 1) {
        viewSamples = 8;
        lightSamples = 4;
    } else if(uQualityLevel == 2) {
        viewSamples = 16;
        lightSamples = 8;
    } else {
        viewSamples = 24;
        lightSamples = 12;
    }
    
    // Integrate along view ray up to fragment distance
    float transmission;
    vec3 scatteredRadiance;
    float solarVisibility;
    integrateAtmosphere(
        uCameraPosition, viewRayDir, vPlanetCenter,
        planetRadius, thickness, sh,
        rayleigh, mieStrength, mieAnisotropy, vLightDir, vLightColor,
        viewSamples, lightSamples,
        camDist,
        transmission, scatteredRadiance, solarVisibility
    );

    // If ray doesn't hit atmosphere, discard
    // Discard only when both alpha and scattered radiance are negligible
    float alpha = clamp(1.0 - transmission, 0.0, 1.0);
    float maxScattered = max(max(scatteredRadiance.r, scatteredRadiance.g), scatteredRadiance.b);
    if(alpha <= 1e-7 && maxScattered <= 1e-8) {
        discard;
    }

    // Day/night based on solar visibility (not camera transmission)
    // solarVisibility is the density-weighted average of light transmittance
    // along the view ray. This correctly represents atmospheric illumination.
    float dayFactor = solarVisibility;

    // Sunset coloring is already applied in integrateAtmosphere via T_light
    // No need for additional sunset tinting here

    // Apply day/night factor
    // NOTE: scatteredRadiance already includes T_light weighting per sample,
    // so do NOT multiply by dayFactor again (that would double-attenuate)
    vec3 scattered = scatteredRadiance;
    
    // Improved limb rendering: 
    // - Limb brightening for backlit atmosphere (forward scattering)
    // - Limb darkening for front-lit atmosphere
    float NdotV = dot(normal, viewDir);
    float limbAngle = abs(NdotV);
    float limbBrightening = pow(1.0 - limbAngle, 2.0);
    
    // Multiple scattering approximation: add a subtle ambient term
    // This simulates light that has scattered multiple times in the atmosphere
    // Use the per-planet multipleScatterStrength parameter
    // Use solarVisibility (dayFactor) - do NOT square it
    float multipleScatterFactor = max(vMieParams.z, 0.0) * solarVisibility;
    vec3 multipleScattered = vSkyColor * multipleScatterFactor * limbBrightening;
    
    // Rim glow at atmosphere edge (subtle)
    // Controlled by solar visibility to avoid night-side artifacts
    float rim = pow(1.0 - limbAngle, 3.0) * 0.25;
    vec3 heuristicScattering = multipleScattered + vSkyColor * rim * 0.15 * dayFactor;

    // Atmosphere opacity
    // For correct premultiplied compositing with gl.blendFunc(ONE, ONE_MINUS_SRC_ALPHA):
    // L_final = L_scatter + T_view * L_background
    // where L_scatter = scatteredRadiance + heuristicScattering * alpha
    // T_view = transmission = 1 - alpha

    // Premultiply heuristic contributions by alpha so they vanish with opacity
    // Integrated scattering (scatteredRadiance) is already correct without extra alpha
    vec3 premultipliedColor = scattered + heuristicScattering * alpha;

    // DIAGNOSTIC: Cyan shell to verify geometry alignment
    // fragColor = vec4(0.0, 0.65, 0.8, 0.65);

    fragColor = vec4(premultipliedColor, alpha);
}`;


export interface AtmosphereShaderAttribs extends ShaderProgramAttribs {
    instanceAtmosParams: number;
    instanceSkyColor: number;
    instanceLightColor: number;
    instanceLightDir: number;
    instanceMieParams: number;
    instancePlanetCenter: number;
}

export interface AtmosphereShaderUniforms extends ShaderProgramUniforms {
    cameraPosition: WebGLUniformLocation | null;
    qualityLevel: WebGLUniformLocation | null;
}

export function createAtmosphereShaderProgram(gl: WebGL2RenderingContext): ShaderProgram<AtmosphereShaderAttribs, AtmosphereShaderUniforms> {
    return buildShaderProgram<AtmosphereShaderAttribs, AtmosphereShaderUniforms>(gl, ATMOSPHERE_VERTEX_SHADER_SOURCE, ATMOSPHERE_FRAGMENT_SHADER_SOURCE, [
        ["position", "aPosition"],
        ["normal", "aNormal"],
        ["instanceModel", "aInstanceModel"],
        ["instanceNormalMatrix", "aInstanceNormalMatrix"],
        ["instanceLightDir", "aInstanceLightDir"],
        ["instanceLightColor", "aInstanceLightColor"],
        ["instanceAtmosParams", "aInstanceAtmosParams"],
        ["instanceSkyColor", "aInstanceSkyColor"],
        ["instanceMieParams", "aInstanceMieParams"],
        ["instancePlanetCenter", "aInstancePlanetCenter"],
    ], [
        ["view", "uView"],
        ["projection", "uProjection"],
        ["cameraPosition", "uCameraPosition"],
        ["qualityLevel", "uQualityLevel"],
    ])
}
