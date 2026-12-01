import { createSphereMesh } from "./webglSphereGeometry"
import { createAtmosphereShaderProgram } from "./webglAtmosphereShaders"
import type { ShaderProgram } from "./ShaderProgram"
import { PositionComponent } from "@/engine/components/position"
import { RadiusComponent } from "@/engine/components/radiusComponent"
import { AtmosphereComponent } from "@/engine/components/atmosphereComponent"
import { ColorComponent } from "@/engine/components/colorComponent"
import { WebGLBaseRenderer } from "./webglBaseRenderer"
import { Entity } from "@/engine/entities/entity"
import { getAbsolute } from "@/engine/lib/getAbsolute"
import { ViewportSystem } from "../../viewportSystem"
import { RenderableNode } from "../renderableNode"
import { vec3, mat4, mat3 } from "gl-matrix"
import chroma from "chroma-js"
import {
    growFloatPool,
    uploadInstanceBatch,
} from "./webglRendererUtils"

function srgbToLinear(value: number): number {
    return value <= 0.04045
        ? value / 12.92
        : Math.pow((value + 0.055) / 1.055, 2.4)
}

// Module-level constants for capacity and parameter bounds
const INSTANCE_STRIDE = 45
const MAX_INSTANCE_BYTES = 64 * 1024 * 1024 // Per-buffer limit (64 MiB per buffer)
const MAX_INSTANCE_FLOATS = Math.floor(MAX_INSTANCE_BYTES / Float32Array.BYTES_PER_ELEMENT)
const MAX_ATMOSPHERE_INSTANCES = Math.floor(MAX_INSTANCE_FLOATS / INSTANCE_STRIDE) // 372,827 instances
const MAX_MIE_STRENGTH = 10.0
const MAX_MULTIPLE_SCATTER = 5.0
const MAX_RAYLEIGH = 100.0 // Prevent extreme optical depths

// Note: The 64 MiB limit applies PER BUFFER (instance pool, outside batch, inside batch).
// Total CPU-side storage can reach ~192 MiB across all three buffers.

// Helper for sky-color conversion to avoid duplication between renderer and cache
function parseSkyColor(colorValue: string): [number, number, number] {
    try {
        const [r, g, b] = chroma(colorValue).rgb()
        return [
            srgbToLinear(r / 255),
            srgbToLinear(g / 255),
            srgbToLinear(b / 255),
        ]
    } catch {
        return [1.0, 1.0, 1.0]
    }
}

// Validate that a number can be safely packed as a non-zero finite Float32
function isValidFloat32(value: number): boolean {
    if(!Number.isFinite(value)) return false
    const packed = Math.fround(value)
    return Number.isFinite(packed) && (value === 0 || packed !== 0)
}

// Shared scale-height sanitization to keep renderer and cache consistent
// Invariant: 0 < scaleHeight <= thickness (for positive thickness)
function sanitizeScaleHeight(rawScaleHeight: number, thickness: number): number {
    if(Number.isFinite(rawScaleHeight) && rawScaleHeight > 0) {
        return Math.min(rawScaleHeight, thickness)
    }
    return Math.min(thickness, Math.max(thickness * 0.35, 1e-6))
}

export class WebGLAtmosphereNode extends RenderableNode {
    constructor(
        entity: Entity,
        public position: PositionComponent,
        public radius: RadiusComponent,
        public atmosphere: AtmosphereComponent,
        public color: ColorComponent
    ) {
        super(color, entity)
    }
}

export class WebGLAtmosphereRenderer extends WebGLBaseRenderer<WebGLAtmosphereNode> {
    drawNodes(): void {
        if(!this.engine || !this.gl || !this.shader || !this.viewportSystem.camera) {
            // Update surface cache to avoid stale values when early-exiting
            this.pendingInstances.length = 0
            this.updateSurfaceIntegrationCache()
            return
        }
        this.pendingInstances.length = 0

        // Count eligible atmospheres (non-zero thickness) for capacity warning
        // This is an upper-bound estimate; actual accepted instances may differ due to validation
        let eligibleCount = 0
        for(const node of this.nodes) {
            const thickness = Number.isFinite(node.atmosphere.thickness) ? Math.max(0, node.atmosphere.thickness) : 0
            if(thickness > 0) eligibleCount++
        }

        // Reset capacity warning flag only if no longer over capacity
        const overCapacity = eligibleCount > MAX_ATMOSPHERE_INSTANCES
        if(overCapacity && !this._capacityWarningIssued) {
            console.warn(`Max atmosphere instances (${MAX_ATMOSPHERE_INSTANCES}) reached, ~${eligibleCount - MAX_ATMOSPHERE_INSTANCES} excess may be skipped`)
            this._capacityWarningIssued = true
        } else if(!overCapacity) {
            this._capacityWarningIssued = false
        }

        const { camera } = this.viewportSystem
        const gl = this.gl

        // ===== CAMERA VALIDATION =====
        const { fx, fy, fz } = camera.viewBasis
        const cam = camera.cameraPosition

        // Validate and normalize camera forward vector BEFORE using in lookAt or depth calculation
        const forward = vec3.fromValues(fx, fy, fz)
        const forwardSqLen = vec3.squaredLength(forward)
        if(
            !Number.isFinite(fx) ||
            !Number.isFinite(fy) ||
            !Number.isFinite(fz) ||
            !Number.isFinite(forwardSqLen) ||
            forwardSqLen < 1e-12
        ) {
            // Invalid camera basis - clear cache and exit
            this.updateSurfaceIntegrationCache()
            return
        }
        vec3.normalize(forward, forward)

        // Validate camera position
        if(!Number.isFinite(cam[0]) || !Number.isFinite(cam[1]) || !Number.isFinite(cam[2])) {
            this.updateSurfaceIntegrationCache()
            return
        }

        // Use same lookAt as planet renderer: fixed world-up vector [0, 1, 0]
        // This ensures consistent camera orientation between planet and atmosphere renderers
        mat4.lookAt(this.view, cam, [
            cam[0] + forward[0],
            cam[1] + forward[1],
            cam[2] + forward[2],
        ], [0, 1, 0])

        // Validate generated view matrix for Float32 representability
        for(const value of this.view) {
            if(!Number.isFinite(value)) {
                this.updateSurfaceIntegrationCache()
                return
            }
        }

        // ===== INSTANCE COLLECTION PHASE =====
        // Collect atmosphere entities from ALL registered nodes (not just projected)
        // so surface integration cache is always up to date for ALL atmospheres
        let poolOffset = 0
        for(const node of this.nodes) {
            const worldPos = getAbsolute(node.entity, this.engine!)

            // Validate world position - skip instance if non-finite
            if(!Number.isFinite(worldPos[0]) || !Number.isFinite(worldPos[1]) || !Number.isFinite(worldPos[2])) {
                continue
            }

            // Sanitize all atmosphere parameters consistently for model, shader, and classification
            const radius = node.radius.radius
            if(!Number.isFinite(radius) || radius <= 0) {
                if(import.meta.env.DEV) {
                    console.warn(`[Atmosphere] Invalid planet radius for entity ${node.entity.id}: ${radius}`)
                }
                continue
            }

            const thickness = Number.isFinite(node.atmosphere.thickness) ? Math.max(0, node.atmosphere.thickness) : 0
            const rayleigh = Number.isFinite(node.atmosphere.rayleigh) ? Math.min(MAX_RAYLEIGH, Math.max(0, node.atmosphere.rayleigh)) : 0
            const scaleHeight = sanitizeScaleHeight(node.atmosphere.scaleHeight, thickness)

            // Skip if no atmosphere (zero thickness)
            if(thickness <= 0) {
                continue
            }

            // Enforce max instance limit during collection (after filtering)
            // Continue iterating to update cache/validation, but don't add more GPU instances
            const atCapacity = this.pendingInstances.length >= MAX_ATMOSPHERE_INSTANCES

            // Sanitize Mie parameters
            const mieStrength = Number.isFinite(node.atmosphere.mieStrength) ? Math.max(0, node.atmosphere.mieStrength) : 0
            const mieAnisotropy = Number.isFinite(node.atmosphere.mieAnisotropy)
                ? Math.max(-0.99, Math.min(0.99, node.atmosphere.mieAnisotropy))
                : 0
            const multipleScatterStrength = Number.isFinite(node.atmosphere.multipleScatterStrength)
                ? Math.max(0, node.atmosphere.multipleScatterStrength)
                : 0

            // Clamp Mie parameters to maximum allowed values
            const clampedMieStrength = Math.min(mieStrength, MAX_MIE_STRENGTH)
            const clampedMultipleScatterStrength = Math.min(multipleScatterStrength, MAX_MULTIPLE_SCATTER)

            const model = mat4.create()
            mat4.identity(model)
            mat4.translate(model, model, worldPos)
            const atmosphereRadius = radius + thickness

            // Validate packed Float32 values and computed atmosphere radius
            if(!Number.isFinite(atmosphereRadius) || atmosphereRadius <= 0 || atmosphereRadius > 1e12) {
                // Skip instances with invalid radius (too large or negative)
                continue
            }

            mat4.scale(model, model, [atmosphereRadius, atmosphereRadius, atmosphereRadius])

            const normalMatrix = mat3.create()
            if(!mat3.normalFromMat4(normalMatrix, model)) {
                // Singular matrix - use identity as fallback
                mat3.identity(normalMatrix)
            }

            const starEntity = this.findStarEntityForPlanet(node.entity)

            let lightDir = vec3.fromValues(0, 1, 0)
            let lightColor = vec3.fromValues(0.0, 0.0, 0.0) // No direct illumination if no star

            if(starEntity) {
                const starPos = getAbsolute(starEntity, this.engine!)

                // Validate star position
                if(
                    Number.isFinite(starPos[0]) &&
                    Number.isFinite(starPos[1]) &&
                    Number.isFinite(starPos[2])
                ) {
                    const lightDirRaw: vec3 = vec3.sub(vec3.create(), starPos, worldPos)
                    const lightDirLength = vec3.length(lightDirRaw)

                    if(Number.isFinite(lightDirLength) && lightDirLength > 1e-8) {
                        lightDir = vec3.normalize(vec3.create(), lightDirRaw)

                        const attenuation = Math.min(1.0, 150.0 / lightDirLength)

                        const starColorComponent = starEntity.getComponent(ColorComponent)
                        if(starColorComponent?.fill) {
                            // Guard star color parsing to prevent frame abort
                            try {
                                const [r, g, b] = chroma(starColorComponent.fill).rgb()
                                lightColor = [
                                    srgbToLinear(r / 255) * attenuation,
                                    srgbToLinear(g / 255) * attenuation,
                                    srgbToLinear(b / 255) * attenuation
                                ]
                            } catch {
                                if(import.meta.env.DEV) {
                                    console.warn(`[Atmosphere] Invalid star color for entity ${starEntity.id}: ${starColorComponent.fill}`)
                                }
                                // Retain zero light contribution for invalid star color
                            }
                        }
                    }
                }
            }

            // Validate and parse sky color for active atmospheres
            const linearSkyColor = parseSkyColor(node.atmosphere.skyColor)

            // Use sanitized scaleHeight
            const sh = scaleHeight

            // Only add to GPU instance pool if not at capacity
            if(!atCapacity) {
                // Ensure instance pool has capacity (geometric growth with practical limit)
                // 64MB max for instance pool (64MB / 4 bytes per float = 16M floats / 45 floats per instance = 372,827 instances)
                const requiredFloats = (this.pendingInstances.length + 1) * INSTANCE_STRIDE
                if(this.sphereInstancePool!.length < requiredFloats) {
                    this.sphereInstancePool = growFloatPool(
                        this.sphereInstancePool!,
                        requiredFloats,
                        this.INITIAL_ATMOSPHERE_CAPACITY * INSTANCE_STRIDE,
                        MAX_INSTANCE_FLOATS
                    )
                }

                // Validate all packed instance data before writing to pool
                const instanceData: number[] = [
                    ...model,
                    ...normalMatrix,
                    ...lightDir,
                    ...lightColor,
                    thickness, radius, rayleigh, sh,
                    ...linearSkyColor,
                    clampedMieStrength, mieAnisotropy, clampedMultipleScatterStrength, 0.0,
                    ...worldPos,
                ]
                let hasInvalidData = false
                for(const v of instanceData) {
                    if(!isValidFloat32(v)) {
                        hasInvalidData = true
                        const isDev = import.meta.env.DEV
                        if(isDev) {
                            console.warn(`[Atmosphere] Invalid instance data for entity ${node.entity.id}: ${v}`)
                        }
                        break
                    }
                }
                if(hasInvalidData) {
                    continue // Skip invalid instance, poolOffset not advanced
                }

                const pool = this.sphereInstancePool!
                pool.set(model, poolOffset)
                pool.set(normalMatrix, poolOffset + 16)
                pool.set(lightDir, poolOffset + 25)
                pool.set(lightColor, poolOffset + 28)
                // Use sanitized values consistently for shader and classification
                pool.set([thickness, radius, rayleigh, sh], poolOffset + 31)
                pool.set(linearSkyColor, poolOffset + 35)
                // Mie params packed into vec4: x=strength, y=anisotropy, z=multipleScatterStrength, w=unused
                pool.set([clampedMieStrength, mieAnisotropy, clampedMultipleScatterStrength, 0.0], poolOffset + 38)
                // Planet center (world position) - 3 floats at offset 42
                pool.set(worldPos, poolOffset + 42)

                this.pendingInstances.push({
                    depth: (worldPos[0] - cam[0]) * forward[0] + (worldPos[1] - cam[1]) * forward[1] + (worldPos[2] - cam[2]) * forward[2],
                    offset: poolOffset,
                    entityId: node.entity.id
                })
                poolOffset += INSTANCE_STRIDE
            }
        }

        // ===== CACHE UPDATE & SORTING =====
        // Update surface integration cache from collected instances
        this.updateSurfaceIntegrationCache()

        // Early exit if no instances
        if(this.pendingInstances.length === 0) {
            return
        }

        // Sort transparent instances back-to-front for correct alpha blending
        // BEFORE building the GPU batch
        this.pendingInstances.sort((a, b) => b.depth - a.depth);

        // Rendering-only guards (after collection, cache, sort)
        const showAtmosphere = this.engine.getDebugManager().debugflags.showAtmosphere
        if(!showAtmosphere || !this.hdrFramebuffer || gl.canvas.width === 0 || gl.canvas.height === 0 || this.pendingInstances.length === 0) {
            return
        }

        // ===== RENDERING PHASE SETUP =====
        const width = camera.context.canvas.width
        const height = camera.context.canvas.height

        // Verify HDR framebuffer attachment dimensions match viewport
        // (ensureHdrFramebuffer in manager should guarantee this, but validate defensively)
        // Note: We can't directly query framebuffer attachment size, so we rely on manager's ensureHdrFramebuffer
        // which is called before each frame and validates dimensions.

        // Update projection matrix with current canvas dimensions
        const aspectRatio = width / height

        // Validate projection parameters
        const fov = camera.fieldOfView
        const near = camera.minDistance * 0.1
        const far = camera.maxDistance * 2
        // fieldOfView must be in radians (valid range: 0 < fov < PI)
        if(
            !Number.isFinite(fov) || fov <= 0 || fov >= Math.PI ||
            !Number.isFinite(aspectRatio) || aspectRatio <= 0 ||
            !Number.isFinite(near) || near <= 0 ||
            !Number.isFinite(far) || far <= near
        ) {
            return
        }
        mat4.perspective(this.projection, fov, aspectRatio, near, far)

        // Validate generated projection matrix for Float32 representability
        for(const value of this.projection) {
            if(!Number.isFinite(value)) {
                return
            }
        }

        // Save GL state BEFORE any GL mutations
        const depthTestWasEnabled = gl.isEnabled(gl.DEPTH_TEST);
        const blendWasEnabled = gl.isEnabled(gl.BLEND);
        const cullFaceWasEnabled = gl.isEnabled(gl.CULL_FACE);
        const depthMaskWasEnabled = gl.getParameter(gl.DEPTH_WRITEMASK);
        const currentCullFaceMode = gl.getParameter(gl.CULL_FACE_MODE);
        const currentProgram = gl.getParameter(gl.CURRENT_PROGRAM);
        const currentViewport = gl.getParameter(gl.VIEWPORT);
        const activeTexture = gl.getParameter(gl.ACTIVE_TEXTURE);
        const currentVao = gl.getParameter(gl.VERTEX_ARRAY_BINDING);
        const currentArrayBuffer = gl.getParameter(gl.ARRAY_BUFFER_BINDING);
        // Save separate read/draw framebuffer bindings for proper WebGL2 restoration
        const previousDrawFramebuffer = gl.getParameter(gl.DRAW_FRAMEBUFFER_BINDING);
        const previousReadFramebuffer = gl.getParameter(gl.READ_FRAMEBUFFER_BINDING);

        // Save blend factors and equations
        const previousBlendSrcRGB = gl.getParameter(gl.BLEND_SRC_RGB);
        const previousBlendDstRGB = gl.getParameter(gl.BLEND_DST_RGB);
        const previousBlendSrcAlpha = gl.getParameter(gl.BLEND_SRC_ALPHA);
        const previousBlendDstAlpha = gl.getParameter(gl.BLEND_DST_ALPHA);
        const previousBlendEquationRGB = gl.getParameter(gl.BLEND_EQUATION_RGB);
        const previousBlendEquationAlpha = gl.getParameter(gl.BLEND_EQUATION_ALPHA);

        try {
            // Bind HDR framebuffer and setup viewport
            gl.bindFramebuffer(gl.FRAMEBUFFER, this.hdrFramebuffer)
            gl.viewport(0, 0, width, height)

            gl.useProgram(this.shader.program)

            gl.uniformMatrix4fv(this.shader.uniforms.view, false, this.view)
            gl.uniformMatrix4fv(this.shader.uniforms.projection, false, this.projection)
            const [camX, camY, camZ] = camera.cameraPosition
            gl.uniform3f(this.shader.uniforms.cameraPosition, camX, camY, camZ)
            // Quality level: 0=low, 1=medium, 2=high, 3=ultra
            gl.uniform1i(this.shader.uniforms.qualityLevel, 1)

            // Bind VAO (contains all attribute configurations)
            gl.bindVertexArray(this.atmosphereVao!)

            gl.enable(gl.BLEND)
            // Premultiplied alpha blend: RGB is scattering radiance (not multiplied by alpha)
            // L_final = L_scatter + (1 - alpha) * L_background
            gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA)
            gl.enable(gl.DEPTH_TEST)
            gl.depthMask(false)

            // Classify instances in global sorted order to preserve transparency ordering
            const drawCameraPos = this.viewportSystem.camera!.cameraPosition
            const drawPool = this.sphereInstancePool!

            type InstanceWithMode = { inst: { depth: number; offset: number; entityId: string }; mode: 'outside' | 'inside' }
            const classified: InstanceWithMode[] = []

            for(const inst of this.pendingInstances) {
                const offset = inst.offset
                const planetCenter = vec3.fromValues(drawPool[offset + 42], drawPool[offset + 43], drawPool[offset + 44])
                const planetRadius = drawPool[offset + 32]
                const thickness = drawPool[offset + 31]
                const atmosphereRadius = planetRadius + thickness

                // Use Math.hypot for robust distance calculation to avoid Float32 intermediate overflow
                const dx = drawCameraPos[0] - planetCenter[0]
                const dy = drawCameraPos[1] - planetCenter[1]
                const dz = drawCameraPos[2] - planetCenter[2]
                const distance = Math.hypot(dx, dy, dz)

                if(!Number.isFinite(distance)) {
                    continue
                }

                // Skip if packed atmosphere radius is invalid (defensive, instance validation should prevent this)
                if(!Number.isFinite(atmosphereRadius) || atmosphereRadius <= 0) {
                    continue
                }

                // Robust boundary classification with scale-relative epsilon
                const epsilon = Math.max(1e-6, atmosphereRadius * 1e-6)

                // Skip if camera is inside the solid planet
                if(distance < planetRadius - epsilon) {
                    continue
                }

                // Assign boundary to 'outside' mode
                const mode = distance < atmosphereRadius - epsilon ? "inside" : "outside"
                classified.push({ inst, mode })
            }

            // Render in global order, grouping by culling mode
            let i = 0
            while(i < classified.length) {
                const currentMode = classified[i].mode
                const start = i
                while(i < classified.length && classified[i].mode === currentMode) {
                    i++
                }
                const runLength = i - start

                // Build batch directly from classified slice to avoid temporary array allocation
                const { buffer: batchBuffer, used: batch } = this.buildAtmosphereBatchFromClassified(classified, start, runLength,
                    currentMode === 'outside' ? this.outsideBatchBuffer : this.insideBatchBuffer)

                // Store the backing buffer to retain capacity
                if(currentMode === 'outside') {
                    this.outsideBatchBuffer = batchBuffer
                } else {
                    this.insideBatchBuffer = batchBuffer
                }

                const instanceCount = runLength
                if(instanceCount === 0) continue

                // Upload batch to GPU (capacity enforced during collection and batch building)
                const upload = uploadInstanceBatch(gl, this.instanceBuffer, batch, this.atmosphereInstanceBufferCapacity)
                this.instanceBuffer = upload.buffer
                this.atmosphereInstanceBufferCapacity = upload.capacity

                // Rebind instance buffer to VAO after potential reallocation
                // Keeps atmosphereVao bound for draw
                this.rebindInstanceBufferToVao(gl, instanceCount)

                // Set culling mode for this run
                gl.enable(gl.CULL_FACE)
                gl.cullFace(currentMode === 'outside' ? gl.FRONT : gl.BACK)

                // Draw validation
                // const indexBuffer = gl.getParameter(gl.ELEMENT_ARRAY_BUFFER_BINDING) as WebGLBuffer | null
                // const indexBufferBytes = indexBuffer ? gl.getBufferParameter(gl.ELEMENT_ARRAY_BUFFER, gl.BUFFER_SIZE) : 0
                // const instanceBufferBytes = gl.getBufferParameter(gl.ARRAY_BUFFER, gl.BUFFER_SIZE)
                // const expectedIndexBytes = this.sphereIndexCount * (this.sphereIndexType === gl.UNSIGNED_INT ? 4 : 2)
                // console.log("[Atmosphere draw validation]", {
                //     instanceCount,
                //     sphereIndexCount: this.sphereIndexCount,
                //     sphereIndexType: this.sphereIndexType,
                //     expectedIndexBytes,
                //     actualIndexBytes: indexBufferBytes,
                //     expectedInstanceBytes: instanceCount * 180,
                //     actualInstanceBytes: instanceBufferBytes,
                //     instanceBufferCapacity: this.atmosphereInstanceBufferCapacity,
                //     vaoBound: gl.getParameter(gl.VERTEX_ARRAY_BINDING) === this.atmosphereVao,
                // })

                // Detailed attribute buffer validation
                const previousArrayBuffer = gl.getParameter(gl.ARRAY_BUFFER_BINDING)
                const maxVertexAttribs = gl.getParameter(gl.MAX_VERTEX_ATTRIBS)
                const attributes = []

                for(let loc = 0; loc < maxVertexAttribs; loc++) {
                    const enabled = gl.getVertexAttrib(loc, gl.VERTEX_ATTRIB_ARRAY_ENABLED)
                    if(!enabled) continue

                    const buffer = gl.getVertexAttrib(loc, gl.VERTEX_ATTRIB_ARRAY_BUFFER_BINDING)
                    const size = gl.getVertexAttrib(loc, gl.VERTEX_ATTRIB_ARRAY_SIZE)
                    const type = gl.getVertexAttrib(loc, gl.VERTEX_ATTRIB_ARRAY_TYPE)
                    const stride = gl.getVertexAttrib(loc, gl.VERTEX_ATTRIB_ARRAY_STRIDE)
                    const offset = gl.getVertexAttribOffset(loc, gl.VERTEX_ATTRIB_ARRAY_POINTER)
                    const divisor = gl.getVertexAttrib(loc, gl.VERTEX_ATTRIB_ARRAY_DIVISOR)

                    let bufferBytes = -1
                    if(buffer) {
                        gl.bindBuffer(gl.ARRAY_BUFFER, buffer)
                        bufferBytes = gl.getBufferParameter(gl.ARRAY_BUFFER, gl.BUFFER_SIZE)
                    }

                    const componentBytes =
                        type === gl.FLOAT || type === gl.INT || type === gl.UNSIGNED_INT
                            ? 4
                            : type === gl.SHORT || type === gl.UNSIGNED_SHORT
                                ? 2
                                : 1

                    const elementBytes = size * componentBytes
                    const maxElementIndex = divisor === 0 ? this.sphereMaxIndex : Math.max(0, instanceCount - 1)
                    const effectiveStride = stride || elementBytes
                    const requiredBytes = offset + maxElementIndex * effectiveStride + elementBytes

                    attributes.push({
                        loc,
                        enabled,
                        size,
                        type,
                        stride,
                        offset,
                        divisor,
                        bufferBytes,
                        requiredBytes,
                        tooSmall: bufferBytes >= 0 && bufferBytes < requiredBytes,
                        bufferIsInstanceBuffer: buffer === this.instanceBuffer,
                    })
                }

                // Restore the previous ARRAY_BUFFER binding
                gl.bindBuffer(gl.ARRAY_BUFFER, previousArrayBuffer)

                // if(attributes.some(a => a.tooSmall)) {
                //     console.table(attributes)
                // }

                // Drain any pre-existing GL errors before this specific draw
                let preError = gl.getError()
                while(preError !== gl.NO_ERROR) {
                    console.warn("[GL error before atmosphere draw]", preError)
                    preError = gl.getError()
                }

                gl.drawElementsInstanced(
                    gl.TRIANGLES,
                    this.sphereIndexCount,
                    this.sphereIndexType,
                    0,
                    instanceCount
                )

                // Check immediately after this exact draw
                const postError = gl.getError()

                console.log("[Atmosphere draw result]", {
                    instanceCount,
                    indexCount: this.sphereIndexCount,
                    indexType: this.sphereIndexType,
                    maxIndex: this.sphereMaxIndex,
                    postError,
                    failed: postError !== gl.NO_ERROR,
                })

                // Include the active VAO and buffers in that same log
                console.log("[Atmosphere draw bindings]", {
                    vaoMatches:
                        gl.getParameter(gl.VERTEX_ARRAY_BINDING) === this.atmosphereVao,

                    indexBufferMatches:
                        gl.getParameter(gl.ELEMENT_ARRAY_BUFFER_BINDING) ===
                        this.sphereIndexBuffer,

                    vertexBufferBytes: this.sphereVertexBuffer
                        ? (() => {
                            const previous = gl.getParameter(gl.ARRAY_BUFFER_BINDING);
                            gl.bindBuffer(gl.ARRAY_BUFFER, this.sphereVertexBuffer);
                            const bytes = gl.getBufferParameter(
                                gl.ARRAY_BUFFER,
                                gl.BUFFER_SIZE
                            );
                            gl.bindBuffer(gl.ARRAY_BUFFER, previous);
                            return bytes;
                        })()
                        : -1,
                })
            }
        } finally {
            // Restore GL state
            gl.depthMask(depthMaskWasEnabled);
            if(depthTestWasEnabled) gl.enable(gl.DEPTH_TEST); else gl.disable(gl.DEPTH_TEST);
            if(blendWasEnabled) gl.enable(gl.BLEND); else gl.disable(gl.BLEND);
            if(cullFaceWasEnabled) gl.enable(gl.CULL_FACE); else gl.disable(gl.CULL_FACE);
            gl.cullFace(currentCullFaceMode);

            // Restore blend factors and equations
            gl.blendFuncSeparate(
                previousBlendSrcRGB,
                previousBlendDstRGB,
                previousBlendSrcAlpha,
                previousBlendDstAlpha
            );
            gl.blendEquationSeparate(
                previousBlendEquationRGB,
                previousBlendEquationAlpha
            );

            gl.useProgram(currentProgram);
            // Restore separate read/draw framebuffer bindings
            gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, previousDrawFramebuffer);
            gl.bindFramebuffer(gl.READ_FRAMEBUFFER, previousReadFramebuffer);
            gl.viewport(currentViewport[0], currentViewport[1], currentViewport[2], currentViewport[3]);
            gl.activeTexture(activeTexture);
            // Restore previous VAO
            gl.bindVertexArray(currentVao)
            // Restore previous array buffer binding
            gl.bindBuffer(gl.ARRAY_BUFFER, currentArrayBuffer)
        }
    }

    private rebindInstanceBufferToVao(gl: WebGL2RenderingContext, expectedInstanceCount: number): void {
        if(!this.instanceBuffer || !this.atmosphereVao) return
        const previousArrayBuffer = gl.getParameter(gl.ARRAY_BUFFER_BINDING)
        gl.bindVertexArray(this.atmosphereVao)
        gl.bindBuffer(gl.ARRAY_BUFFER, this.instanceBuffer)

        // Verify buffer has enough capacity for the draw call
        const bufferSize = gl.getBufferParameter(gl.ARRAY_BUFFER, gl.BUFFER_SIZE)
        const requiredSize = expectedInstanceCount * INSTANCE_STRIDE * 4
        if(bufferSize < requiredSize) {
            throw new Error(`Instance buffer too small: ${bufferSize} bytes, need ${requiredSize} bytes for ${expectedInstanceCount} instances`)
        }

        const instanceStride = INSTANCE_STRIDE * 4
        const modelLoc = this.shader!.attribs.instanceModel
        const normalMatrixLoc = this.shader!.attribs.instanceNormalMatrix
        this.setupInstanceAttributes(gl, modelLoc, normalMatrixLoc, instanceStride)
        // Contract: caller must have atmosphereVao bound; we keep it bound and only restore ARRAY_BUFFER.
        gl.bindBuffer(gl.ARRAY_BUFFER, previousArrayBuffer)
    }

    private buildAtmosphereBatchFromClassified(
        classified: Array<{ inst: { depth: number; offset: number; entityId: string }; mode: 'outside' | 'inside' }>,
        start: number,
        count: number,
        destination: Float32Array
    ): { buffer: Float32Array; used: Float32Array } {
        if(count === 0) {
            return { buffer: new Float32Array(0), used: new Float32Array(0) }
        }

        const totalFloats = count * INSTANCE_STRIDE

        if(totalFloats > MAX_INSTANCE_FLOATS) {
            throw new Error(`Atmosphere batch exceeds max floats (${MAX_INSTANCE_FLOATS}): ${totalFloats}`)
        }

        const grown = growFloatPool(destination, totalFloats, this.INITIAL_ATMOSPHERE_CAPACITY * INSTANCE_STRIDE, MAX_INSTANCE_FLOATS)

        // Copy directly from classified array without intermediate allocation
        for(let i = 0; i < count; i++) {
            const offset = classified[start + i].inst.offset
            grown.set(this.sphereInstancePool!.subarray(offset, offset + INSTANCE_STRIDE), i * INSTANCE_STRIDE)
        }

        return { buffer: grown, used: grown.subarray(0, totalFloats) }
    }

    private shader: ShaderProgram | null = null
    private sphereVertexBuffer: WebGLBuffer | null = null
    private sphereIndexBuffer: WebGLBuffer | null = null
    private sphereIndexCount = 0
    private sphereIndexType = 0
    private sphereMaxIndex = 0
    private readonly INITIAL_ATMOSPHERE_CAPACITY = 256
    private sphereInstancePool: Float32Array | null = null
    private outsideBatchBuffer: Float32Array = new Float32Array(0)
    private insideBatchBuffer: Float32Array = new Float32Array(0)
    private atmosphereInstanceBufferCapacity = 0
    private pendingInstances: Array<{ depth: number; offset: number; entityId: string }> = []
    private hdrFramebuffer: WebGLFramebuffer | null = null
    private atmosphereVao: WebGLVertexArrayObject | null = null
    private _capacityWarningIssued = false

    private view = mat4.create()
    private projection = mat4.create()

    setHdrFramebuffer(framebuffer: WebGLFramebuffer | null) {
        this.hdrFramebuffer = framebuffer
    }

    init() {
        if(!this.engine) {
            throw new Error("WebGL not available")
        }
        // Guard against double initialization
        if(
            this.shader ||
            this.atmosphereVao ||
            this.sphereVertexBuffer ||
            this.sphereIndexBuffer ||
            this.instanceBuffer
        ) {
            throw new Error("Atmosphere renderer already initialized")
        }

        this.initCanvases()
        const gl = this.initContext()

        try {
            this.shader = createAtmosphereShaderProgram(gl)

            this.glCanvas.style.position = "absolute"
            this.glCanvas.style.top = "0"
            this.glCanvas.style.left = "0"
            this.glCanvas.style.zIndex = "0"
            this.glCanvas.style.pointerEvents = "none"

            this.initBuffers()

            this.sphereInstancePool = new Float32Array(this.INITIAL_ATMOSPHERE_CAPACITY * INSTANCE_STRIDE)
        } catch(error) {
            this.disposeGpuResources(gl)
            throw error
        }
    }

    private disposeGpuResources(gl: WebGL2RenderingContext): void {
        if(this.atmosphereVao) {
            gl.deleteVertexArray(this.atmosphereVao)
            this.atmosphereVao = null
        }
        // instanceBuffer is owned by WebGLBaseRenderer - use base cleanup method
        this.disposeInstanceBuffer()
        if(this.sphereVertexBuffer) {
            gl.deleteBuffer(this.sphereVertexBuffer)
            this.sphereVertexBuffer = null
        }
        if(this.sphereIndexBuffer) {
            gl.deleteBuffer(this.sphereIndexBuffer)
            this.sphereIndexBuffer = null
        }
        if(this.shader) {
            gl.deleteProgram(this.shader.program)
            this.shader = null
        }
        this.atmosphereInstanceBufferCapacity = 0
        this.sphereIndexCount = 0
        this.sphereIndexType = 0

        // Release CPU-side allocations
        this.sphereInstancePool = null
        this.outsideBatchBuffer = new Float32Array(0)
        this.insideBatchBuffer = new Float32Array(0)
        this.pendingInstances.length = 0

        this._skyColorByEntity.clear()
        this._transmittanceApproxByEntity.clear()

        this._cachedTransmittance = 1.0
        this._cachedSkyColor = [1.0, 1.0, 1.0]
        this._cachedHeight = 0.0

        this._capacityWarningIssued = false

        // Clear framebuffer reference (externally owned, don't delete)
        this.hdrFramebuffer = null

        // Mark as uninitialized to allow re-initialization after failure
        this.gl = null
    }

    private initBuffers() {
        if(!this.gl) {
            throw new Error("WebGL context not initialized")
        }
        if(!this.shader) {
            throw new Error("Atmosphere shader not initialized")
        }

        const { position, normal, instanceModel, instanceNormalMatrix } = this.shader.attribs
        // Validate ALL required instance attribute locations to avoid WebGL errors from enableVertexAttribArray(-1)
        // Check for missing, overlapping, or out-of-range attributes
        const maxVertexAttribs = this.gl.getParameter(this.gl.MAX_VERTEX_ATTRIBS)
        if(!Number.isInteger(maxVertexAttribs) || maxVertexAttribs < 15) {
            throw new Error("Insufficient vertex attribute capacity for atmosphere renderer")
        }
        const expandedAttribs = [
            position,
            normal,
            ...Array.from({ length: 4 }, (_, i) => instanceModel + i),
            ...Array.from({ length: 3 }, (_, i) => instanceNormalMatrix + i),
            this.shader.attribs.instanceLightDir,
            this.shader.attribs.instanceLightColor,
            this.shader.attribs.instanceAtmosParams,
            this.shader.attribs.instanceSkyColor,
            this.shader.attribs.instanceMieParams,
            this.shader.attribs.instancePlanetCenter,
        ]

        if(
            expandedAttribs.some(loc => !Number.isInteger(loc) || loc < 0 || loc >= maxVertexAttribs) ||
            new Set(expandedAttribs).size !== expandedAttribs.length
        ) {
            throw new Error("Atmosphere shader has missing, overlapping, or out-of-range attributes")
        }

        const { indices, normals, positions } = createSphereMesh(4)

        // // Validate mesh data
        // console.log("[Atmosphere mesh raw]", {
        //     positions: positions.length,
        //     normals: normals.length,
        //     positionVertices: positions.length / 3,
        //     normalVertices: normals.length / 3,
        //     indices: indices.length,
        //     maxIndex: Math.max(...indices),
        //     expectedVertexBytes: (positions.length / 3) * 24,
        // })

        if(positions.length !== normals.length) {
            throw new Error("Sphere mesh position and normal counts don't match")
        }
        const vertexCount = positions.length / 3
        if(!Number.isInteger(vertexCount)) {
            throw new Error("Sphere mesh vertex count not integer")
        }
        if(vertexCount < 4) {
            throw new Error("Sphere mesh has too few vertices")
        }

        const interleaved = new Float32Array(vertexCount * 6)
        for(let i = 0; i < vertexCount; i++) {
            const src = i * 3
            const dst = i * 6

            interleaved[dst + 0] = positions[src + 0]
            interleaved[dst + 1] = positions[src + 1]
            interleaved[dst + 2] = positions[src + 2]
            interleaved[dst + 3] = normals[src + 0]
            interleaved[dst + 4] = normals[src + 1]
            interleaved[dst + 5] = normals[src + 2]
        }

        if(interleaved.byteLength !== vertexCount * 24) {
            throw new Error(`Sphere vertex buffer size mismatch: expected ${vertexCount * 24}, got ${interleaved.byteLength}`)
        }

        // console.log("[Atmosphere mesh interleaved]", {
        //     vertexCount,
        //     interleavedFloats: interleaved.length,
        //     interleavedBytes: interleaved.byteLength,
        //     expectedBytes: vertexCount * 24,
        // })

        // Save previous GL state for restoration
        const previousVao = this.gl.getParameter(this.gl.VERTEX_ARRAY_BINDING)
        const previousArrayBuffer = this.gl.getParameter(this.gl.ARRAY_BUFFER_BINDING)

        let vertexBuffer: WebGLBuffer | null = null
        let indexBuffer: WebGLBuffer | null = null
        let instanceBuffer: WebGLBuffer | null = null
        let vao: WebGLVertexArrayObject | null = null

        try {
            // Create and bind atmosphere VAO FIRST - all subsequent buffer bindings will be captured in this VAO
            vao = this.gl.createVertexArray()
            if(!vao) throw new Error("Failed to create atmosphere VAO")
            this.gl.bindVertexArray(vao)

            vertexBuffer = this.gl.createBuffer()
            if(!vertexBuffer) throw new Error("Failed to create sphere vertex buffer")
            this.gl.bindBuffer(this.gl.ARRAY_BUFFER, vertexBuffer)
            this.gl.bufferData(this.gl.ARRAY_BUFFER, interleaved, this.gl.STATIC_DRAW)

            // console.log("[Sphere GPU buffer]", {
            //     uploadedBytes: this.gl.getBufferParameter(this.gl.ARRAY_BUFFER, this.gl.BUFFER_SIZE),
            // })

            // Validate uploaded vertex buffer
            const uploadedBytes = this.gl.getBufferParameter(this.gl.ARRAY_BUFFER, this.gl.BUFFER_SIZE)
            if(uploadedBytes !== interleaved.byteLength) {
                throw new Error(`Sphere vertex upload mismatch: expected ${interleaved.byteLength}, got ${uploadedBytes}`)
            }

            indexBuffer = this.gl.createBuffer()
            if(!indexBuffer) throw new Error("Failed to create sphere index buffer")
            this.gl.bindBuffer(this.gl.ELEMENT_ARRAY_BUFFER, indexBuffer)
            this.gl.bufferData(this.gl.ELEMENT_ARRAY_BUFFER, indices, this.gl.STATIC_DRAW)
            this.sphereIndexCount = indices.length
            this.sphereIndexType = indices instanceof Uint32Array ? this.gl.UNSIGNED_INT : this.gl.UNSIGNED_SHORT

            // Geometry diagnostics
            let maxIndex = 0
            for(let i = 0; i < indices.length; i++) {
                if(indices[i] > maxIndex) maxIndex = indices[i]
            }
            this.sphereMaxIndex = maxIndex
            // console.log("[Atmosphere geometry]", {
            //     vertexCount,
            //     maxIndex,
            //     indexCount: indices.length,
            //     indexBufferBytes: indices.byteLength,
            //     vertexBufferBytes: interleaved.byteLength,
            //     indicesValid: maxIndex < vertexCount,
            // })

            instanceBuffer = this.gl.createBuffer()
            if(!instanceBuffer) throw new Error("Failed to create instance buffer")

            // Bind vertex buffer and configure position/normal attributes
            this.gl.bindBuffer(this.gl.ARRAY_BUFFER, vertexBuffer)
            const stride = 6 * 4
            this.gl.enableVertexAttribArray(this.shader!.attribs.position)
            this.gl.vertexAttribPointer(this.shader!.attribs.position, 3, this.gl.FLOAT, false, stride, 0)
            this.gl.enableVertexAttribArray(this.shader!.attribs.normal)
            this.gl.vertexAttribPointer(this.shader!.attribs.normal, 3, this.gl.FLOAT, false, stride, 3 * 4)

            // Configure instance attributes with instance buffer already bound
            this.gl.bindBuffer(this.gl.ARRAY_BUFFER, instanceBuffer)
            const instanceStride = INSTANCE_STRIDE * 4
            const modelLoc = this.shader!.attribs.instanceModel
            const normalMatrixLoc = this.shader!.attribs.instanceNormalMatrix

            this.setupInstanceAttributes(this.gl, modelLoc, normalMatrixLoc, instanceStride)

            // All succeeded - assign to instance fields
            this.sphereVertexBuffer = vertexBuffer
            this.sphereIndexBuffer = indexBuffer
            this.instanceBuffer = instanceBuffer
            this.atmosphereVao = vao

        } catch(e) {
            // Cleanup on failure - VAO first (owns buffer bindings), then buffers
            if(vao) this.gl.deleteVertexArray(vao)
            if(instanceBuffer) this.gl.deleteBuffer(instanceBuffer)
            if(indexBuffer) this.gl.deleteBuffer(indexBuffer)
            if(vertexBuffer) this.gl.deleteBuffer(vertexBuffer)
            throw e
        } finally {
            // Restore previous GL bindings
            // ELEMENT_ARRAY_BUFFER is VAO state; restoring previous VAO restores it automatically
            this.gl.bindVertexArray(previousVao)
            this.gl.bindBuffer(this.gl.ARRAY_BUFFER, previousArrayBuffer)
        }
    }

    private setupInstanceAttributes(gl: WebGL2RenderingContext, modelLoc: number, normalMatrixLoc: number, instanceStride: number): void {
        // Model matrix (4 vec4 = 16 floats at offset 0)
        for(let i = 0; i < 4; i++) {
            gl.enableVertexAttribArray(modelLoc + i)
            gl.vertexAttribPointer(modelLoc + i, 4, gl.FLOAT, false, instanceStride, i * 16)
            gl.vertexAttribDivisor(modelLoc + i, 1)
        }
        // Normal matrix (3 vec3 = 9 floats at offset 16*4 = 64)
        for(let i = 0; i < 3; i++) {
            gl.enableVertexAttribArray(normalMatrixLoc + i)
            gl.vertexAttribPointer(normalMatrixLoc + i, 3, gl.FLOAT, false, instanceStride, (16 + i * 3) * 4)
            gl.vertexAttribDivisor(normalMatrixLoc + i, 1)
        }
        // Light direction (vec3 at offset 25*4 = 100)
        gl.enableVertexAttribArray(this.shader!.attribs.instanceLightDir)
        gl.vertexAttribPointer(this.shader!.attribs.instanceLightDir, 3, gl.FLOAT, false, instanceStride, 25 * 4)
        gl.vertexAttribDivisor(this.shader!.attribs.instanceLightDir, 1)
        // Light color (vec3 at offset 28*4 = 112)
        gl.enableVertexAttribArray(this.shader!.attribs.instanceLightColor)
        gl.vertexAttribPointer(this.shader!.attribs.instanceLightColor, 3, gl.FLOAT, false, instanceStride, 28 * 4)
        gl.vertexAttribDivisor(this.shader!.attribs.instanceLightColor, 1)
        // Atmosphere params (vec4 at offset 31*4 = 124)
        gl.enableVertexAttribArray(this.shader!.attribs.instanceAtmosParams)
        gl.vertexAttribPointer(this.shader!.attribs.instanceAtmosParams, 4, gl.FLOAT, false, instanceStride, 31 * 4)
        gl.vertexAttribDivisor(this.shader!.attribs.instanceAtmosParams, 1)
        // Sky color (vec3 at offset 35*4 = 140)
        gl.enableVertexAttribArray(this.shader!.attribs.instanceSkyColor)
        gl.vertexAttribPointer(this.shader!.attribs.instanceSkyColor, 3, gl.FLOAT, false, instanceStride, 35 * 4)
        gl.vertexAttribDivisor(this.shader!.attribs.instanceSkyColor, 1)
        // Mie params (vec4 at offset 38*4 = 152)
        gl.enableVertexAttribArray(this.shader!.attribs.instanceMieParams)
        gl.vertexAttribPointer(this.shader!.attribs.instanceMieParams, 4, gl.FLOAT, false, instanceStride, 38 * 4)
        gl.vertexAttribDivisor(this.shader!.attribs.instanceMieParams, 1)
        // Planet center (vec3 at offset 42*4 = 168)
        gl.enableVertexAttribArray(this.shader!.attribs.instancePlanetCenter)
        gl.vertexAttribPointer(this.shader!.attribs.instancePlanetCenter, 3, gl.FLOAT, false, instanceStride, 42 * 4)
        gl.vertexAttribDivisor(this.shader!.attribs.instancePlanetCenter, 1)
    }

    removeFromEngine(): this {
        try {
            if(this.gl) {
                this.disposeGpuResources(this.gl)
            }
        } finally {
            super.removeFromEngine()
        }
        return this
    }

    // Getters for surface-atmosphere integration
    private _cachedTransmittance = 1.0
    private _cachedSkyColor = [1.0, 1.0, 1.0]
    private _cachedHeight = 0.0
    private _skyColorByEntity = new Map<string, [number, number, number]>()
    private _transmittanceApproxByEntity = new Map<string, number>()

    getAtmosphereTransmittanceApprox(): number {
        return this._cachedTransmittance
    }

    getAtmosphereTransmittanceApproxForEntity(entityId: string): number {
        return this._transmittanceApproxByEntity.get(entityId) ?? 1.0
    }

    getSkyColor(): [number, number, number] {
        return this._cachedSkyColor as [number, number, number]
    }

    getSkyColorForEntity(entityId: string): [number, number, number] {
        return this._skyColorByEntity.get(entityId) ?? [1.0, 1.0, 1.0]
    }

    getAtmosphereHeight(): number {
        return this._cachedHeight
    }

    // Update cached atmosphere properties for surface integration
    // Note: This cache computes a VERTICAL optical-depth approximation (exp(-thickness/scaleHeight * rayleigh)),
    // which is a rough estimate of atmospheric transmittance for vertical paths.
    // The actual atmosphere shader uses directional ray-marching for light transmittance,
    // which depends on solar angle and accounts for planet shadowing.
    // Do NOT use this cache for directional lighting decisions; it's an approximation for surface integration only.
    // 
    // IMPORTANT: This cache processes ALL registered atmosphere nodes with positive thickness,
    // regardless of whether they pass GPU rendering validation (valid radius, world position, etc.).
    // A node can have a valid surface-integration cache entry even when it is not currently renderable.
    // The cache represents configured atmosphere properties; rendering eligibility requires additional validation.
    // The vertical transmittance formula exp(-(thickness/scaleHeight) * rayleigh) is a rough approximation,
    // not an exact match for the shader's exponential density profile.
    updateSurfaceIntegrationCache(): void {
        // Reset legacy cache values to neutral defaults first
        this._cachedTransmittance = 1.0
        this._cachedSkyColor = [1.0, 1.0, 1.0]
        this._cachedHeight = 0.0

        // Build cache from ALL registered atmosphere nodes, not just those that fit in GPU instance limit
        const allAtmosphereNodes = this.nodes

        this._transmittanceApproxByEntity.clear()
        this._skyColorByEntity.clear()

        if(!allAtmosphereNodes.length) {
            return
        }

        // Track first active atmosphere for legacy compatibility (store computed values to avoid duplicate work)
        let firstActiveNode: typeof allAtmosphereNodes[0] | null = null
        let firstActiveScaleHeight = 0
        let firstActiveRayleigh = 0
        let firstActiveLinearSkyColor: [number, number, number] = [1.0, 1.0, 1.0]

        for(const node of allAtmosphereNodes) {
            const entityId = node.entity.id
            const atmosphere = node.atmosphere

            // Compute per-entity transmittance approximation
            // Atmosphere params: thickness, planetRadius, rayleigh, scaleHeight
            const thickness = Number.isFinite(atmosphere.thickness) ? Math.max(0, atmosphere.thickness) : 0

            // Skip zero-thickness atmospheres in cache (consistent with rendering)
            if(thickness <= 0) {
                this._transmittanceApproxByEntity.set(entityId, 1.0)
                this._skyColorByEntity.set(entityId, [1.0, 1.0, 1.0])
                continue
            }

            // Validate and parse sky color for active atmospheres
            const linearSkyColor = parseSkyColor(atmosphere.skyColor)

            const scaleHeight = sanitizeScaleHeight(atmosphere.scaleHeight, thickness)
            const rayleigh = Number.isFinite(atmosphere.rayleigh) ? Math.min(MAX_RAYLEIGH, Math.max(0, atmosphere.rayleigh)) : 0

            const verticalOpticalDepth = (thickness / scaleHeight) * rayleigh
            const transmittance = Math.exp(-verticalOpticalDepth)

            this._transmittanceApproxByEntity.set(entityId, transmittance)
            this._skyColorByEntity.set(entityId, linearSkyColor)

            // Track first active atmosphere for legacy compatibility
            if(!firstActiveNode) {
                firstActiveNode = node
                firstActiveScaleHeight = scaleHeight
                firstActiveRayleigh = rayleigh
                firstActiveLinearSkyColor = linearSkyColor
            }
        }

        // Legacy compatibility: populate legacy cache from first active atmosphere
        // These getters are deprecated; prefer per-entity getAtmosphereTransmittanceApproxForEntity/getSkyColorForEntity
        if(firstActiveNode) {
            const legacyAtmosphere = firstActiveNode.atmosphere
            const legacyThickness = Number.isFinite(legacyAtmosphere.thickness) ? Math.max(0, legacyAtmosphere.thickness) : 0

            this._cachedSkyColor = firstActiveLinearSkyColor
            this._cachedHeight = firstActiveScaleHeight
            const legacyVerticalOpticalDepth = (legacyThickness / firstActiveScaleHeight) * firstActiveRayleigh
            this._cachedTransmittance = Math.exp(-legacyVerticalOpticalDepth)
        }
    }

    constructor(viewport: ViewportSystem) {
        super(
            viewport,
            [
                PositionComponent, RadiusComponent, AtmosphereComponent, ColorComponent
            ],
            (entity) => {
                const pos = entity.getComponent(PositionComponent)!
                const radius = entity.getComponent(RadiusComponent)!
                const atmosphere = entity.getComponent(AtmosphereComponent)!
                const color = entity.getComponent(ColorComponent)!

                return new WebGLAtmosphereNode(entity, pos, radius, atmosphere, color)
            })
    }
}