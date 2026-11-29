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
import { ProjectedPoint } from "@/lib/camera"
import { vec3, mat4, mat3 } from "gl-matrix"
import chroma from "chroma-js"
import {
    setupInstancedAttrib,
    resetInstancedAttrib,
    growFloatPool,
    uploadInstanceBatch,
} from "./webglRendererUtils"

function srgbToLinear(value: number): number {
    return value <= 0.04045
        ? value / 12.92
        : Math.pow((value + 0.055) / 1.055, 2.4)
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
            return
        }
        this.pendingInstances.length = 0

        const { camera } = this.viewportSystem
        const showAtmosphere = this.engine.getDebugManager().debugflags.showAtmosphere
        if(!showAtmosphere) {
            return
        }

        const gl = this.gl
        this.resetGLState(gl)

        const { fx, fy, fz } = camera.viewBasis
        const cam = camera.cameraPosition
        mat4.lookAt(this.view, cam, [cam[0] + fx, cam[1] + fy, cam[2] + fz], [0, 1, 0])

        const aspectRatio = camera.context.canvas.width / camera.context.canvas.height
        mat4.perspective(this.projection, camera.fieldOfView, aspectRatio, camera.minDistance * 0.1, camera.maxDistance * 2)

        const width = gl.canvas.width
        const height = gl.canvas.height

        let poolOffset = 0
        for(const { node, projected } of this.getProjectedCacheEntries()) {
            const { worldPos } = this.getProjected(node)

            const model = mat4.create()
            mat4.identity(model)
            mat4.translate(model, model, worldPos)
            mat4.scale(model, model, [node.radius.radius + node.atmosphere.thickness, node.radius.radius + node.atmosphere.thickness, node.radius.radius + node.atmosphere.thickness])

            const normalMatrix = mat3.create()
            mat3.normalFromMat4(normalMatrix, model)

            const starEntity = this.findStarEntityForPlanet(node.entity)

            let lightDir = vec3.fromValues(0, 1, 0)
            let lightColor = vec3.fromValues(1.0, 1.0, 1.0)

            if(starEntity) {
                const lightDirRaw: vec3 = vec3.sub(vec3.create(), getAbsolute(starEntity, this.engine!), worldPos)
                const lightDirLength = vec3.length(lightDirRaw)
                lightDir = lightDirLength > 0
                    ? vec3.normalize(vec3.create(), lightDirRaw)
                    : vec3.fromValues(0, 1, 0)

                const attenuation = lightDirLength > 0 ? Math.min(1.0, 150.0 / lightDirLength) : 1.0

                const starColorComponent = starEntity.getComponent(ColorComponent)
                if(starColorComponent?.fill) {
                    const [r, g, b] = chroma(starColorComponent.fill).rgb()
                    lightColor = [
                        srgbToLinear(r / 255) * attenuation,
                        srgbToLinear(g / 255) * attenuation,
                        srgbToLinear(b / 255) * attenuation
                    ]
                }
            }

            const [sr, sg, sb] = chroma(node.atmosphere.skyColor).rgb()

            const sh = node.atmosphere.scaleHeight > 0 ? node.atmosphere.scaleHeight : node.atmosphere.thickness * 0.35

            // Ensure instance pool has capacity
            const requiredFloats = (this.pendingInstances.length + 1) * 45
            if(this.sphereInstancePool!.length < requiredFloats) {
                const newPool = new Float32Array(requiredFloats)
                newPool.set(this.sphereInstancePool!)
                this.sphereInstancePool = newPool
            }
            // Ensure batch buffer has capacity
            if(this.sphereBatchBuffer!.length < requiredFloats) {
                const newBatch = new Float32Array(requiredFloats)
                newBatch.set(this.sphereBatchBuffer!)
                this.sphereBatchBuffer = newBatch
            }

            const linearSkyColor = [
                srgbToLinear(sr / 255),
                srgbToLinear(sg / 255),
                srgbToLinear(sb / 255),
            ]

            const pool = this.sphereInstancePool!
            pool.set(model, poolOffset)
            pool.set(normalMatrix, poolOffset + 16)
            pool.set(lightDir, poolOffset + 25)
            pool.set(lightColor, poolOffset + 28)
            pool.set([node.atmosphere.thickness, node.radius.radius, node.atmosphere.rayleigh, sh], poolOffset + 31)
            pool.set(linearSkyColor, poolOffset + 35)
            // Mie params packed into vec4: x=strength, y=anisotropy, z=multipleScatterStrength, w=unused
            pool.set([node.atmosphere.mieStrength, node.atmosphere.mieAnisotropy, node.atmosphere.multipleScatterStrength, 0.0], poolOffset + 38)
            // Planet center (world position) - 3 floats at offset 42
            pool.set(worldPos, poolOffset + 42)

            this.pendingInstances.push({ depth: projected.depth, offset: poolOffset, entityId: node.entity.id })
            poolOffset += 45
        }

        // Update surface integration cache for surface-atmosphere lighting consistency
        this.updateSurfaceIntegrationCache()

        // Early exit if no instances - before any GL state changes
        if(this.pendingInstances.length === 0) {
            return
        }

        // Sort transparent instances back-to-front for correct alpha blending
        // BEFORE building the GPU batch
        this.pendingInstances.sort((a, b) => b.depth - a.depth);

        const totalFloats = this.pendingInstances.length * 45
        this.sphereBatchBuffer = growFloatPool(this.sphereBatchBuffer, totalFloats, this.MAX_ATMOSPHERE_INSTANCES * 45)
        const batch = this.sphereBatchBuffer!.subarray(0, totalFloats)
        for(let i = 0; i < this.pendingInstances.length; i++) {
            batch.set(this.sphereInstancePool!.subarray(this.pendingInstances[i].offset, this.pendingInstances[i].offset + 45), i * 45)
        }

        const upload = uploadInstanceBatch(gl, this.instanceBuffer, batch, this.atmosphereInstanceBufferCapacity)
        this.instanceBuffer = upload.buffer
        this.atmosphereInstanceBufferCapacity = upload.capacity

        const instanceStride = 45 * 4

        const modelLoc = this.shader.attribs.instanceModel
        const normalMatrixLoc = this.shader.attribs.instanceNormalMatrix

        setupInstancedAttrib(gl, modelLoc, 4, 0, instanceStride)
        setupInstancedAttrib(gl, modelLoc + 1, 4, 16, instanceStride)
        setupInstancedAttrib(gl, modelLoc + 2, 4, 32, instanceStride)
        setupInstancedAttrib(gl, modelLoc + 3, 4, 48, instanceStride)
        setupInstancedAttrib(gl, normalMatrixLoc, 3, 16 * 4, instanceStride)
        setupInstancedAttrib(gl, normalMatrixLoc + 1, 3, 19 * 4, instanceStride)
        setupInstancedAttrib(gl, normalMatrixLoc + 2, 3, 22 * 4, instanceStride)
        setupInstancedAttrib(gl, this.shader.attribs.instanceLightDir, 3, 25 * 4, instanceStride)
        setupInstancedAttrib(gl, this.shader.attribs.instanceLightColor, 3, 28 * 4, instanceStride)
        setupInstancedAttrib(gl, this.shader.attribs.instanceAtmosParams, 4, 31 * 4, instanceStride)
        setupInstancedAttrib(gl, this.shader.attribs.instanceSkyColor, 3, 35 * 4, instanceStride)
        setupInstancedAttrib(gl, this.shader.attribs.instanceMieParams, 4, 38 * 4, instanceStride)
        setupInstancedAttrib(gl, this.shader.attribs.instancePlanetCenter, 3, 42 * 4, instanceStride)

        // Classify instances by camera position relative to atmosphere shell
        const cameraPos = this.viewportSystem.camera!.cameraPosition
        const pool = this.sphereInstancePool!
        const outsideInstances: typeof this.pendingInstances = []
        const insideInstances: typeof this.pendingInstances = []

        for(const inst of this.pendingInstances) {
            const offset = inst.offset
            const planetCenter = vec3.fromValues(pool[offset + 42], pool[offset + 43], pool[offset + 44])
            const planetRadius = pool[offset + 32]
            const thickness = pool[offset + 31]
            const atmosphereRadius = planetRadius + thickness
            const distance = vec3.distance(cameraPos, planetCenter)

            if(distance < atmosphereRadius && distance > planetRadius) {
                // Camera is inside this atmosphere shell but outside the planet
                insideInstances.push(inst)
            } else if(distance > atmosphereRadius) {
                // Camera is outside the atmosphere shell
                outsideInstances.push(inst)
            }
            // If camera is inside planet, shader will discard - we can skip or include in outside
        }

        // Save GL state
        const depthTestWasEnabled = gl.isEnabled(gl.DEPTH_TEST);
        const blendWasEnabled = gl.isEnabled(gl.BLEND);
        const cullFaceWasEnabled = gl.isEnabled(gl.CULL_FACE);
        const depthMaskWasEnabled = gl.getParameter(gl.DEPTH_WRITEMASK);
        const currentCullFaceMode = gl.getParameter(gl.CULL_FACE_MODE);
        const currentProgram = gl.getParameter(gl.CURRENT_PROGRAM);
        const currentFBO = gl.getParameter(gl.FRAMEBUFFER_BINDING);
        const currentViewport = gl.getParameter(gl.VIEWPORT);
        const activeTexture = gl.getParameter(gl.ACTIVE_TEXTURE);
        
        // Save texture bindings for both units
        gl.activeTexture(gl.TEXTURE0);
        const texture0Binding = gl.getParameter(gl.TEXTURE_BINDING_2D);
        gl.activeTexture(gl.TEXTURE1);
        const texture1Binding = gl.getParameter(gl.TEXTURE_BINDING_2D);
        
        // Save blend factors and equations
        const previousBlendSrcRGB = gl.getParameter(gl.BLEND_SRC_RGB);
        const previousBlendDstRGB = gl.getParameter(gl.BLEND_DST_RGB);
        const previousBlendSrcAlpha = gl.getParameter(gl.BLEND_SRC_ALPHA);
        const previousBlendDstAlpha = gl.getParameter(gl.BLEND_DST_ALPHA);
        const previousBlendEquationRGB = gl.getParameter(gl.BLEND_EQUATION_RGB);
        const previousBlendEquationAlpha = gl.getParameter(gl.BLEND_EQUATION_ALPHA);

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

        gl.bindBuffer(gl.ARRAY_BUFFER, this.sphereVao)
        const stride = 6 * 4
        gl.enableVertexAttribArray(this.shader.attribs.position)
        gl.vertexAttribPointer(this.shader.attribs.position, 3, gl.FLOAT, false, stride, 0)
        gl.enableVertexAttribArray(this.shader.attribs.normal)
        gl.vertexAttribPointer(this.shader.attribs.normal, 3, gl.FLOAT, false, stride, 3 * 4)

        gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.sphereIndexBuffer)

        gl.enable(gl.BLEND)
        // Premultiplied alpha blend: RGB is scattering radiance (not multiplied by alpha)
        // L_final = L_scatter + (1 - alpha) * L_background
        gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA)
        gl.enable(gl.DEPTH_TEST)
        gl.depthMask(false)

        try {
            // Render outside-shell atmospheres with back-face culling
            if(outsideInstances.length > 0) {
                gl.enable(gl.CULL_FACE)
                gl.cullFace(gl.BACK)
                gl.drawElementsInstanced(gl.TRIANGLES, this.sphereIndexCount, this.sphereIndexType, 0, outsideInstances.length)
            }

            // Render inside-shell atmospheres with front-face culling
            if(insideInstances.length > 0) {
                gl.enable(gl.CULL_FACE)
                gl.cullFace(gl.FRONT)
                gl.drawElementsInstanced(gl.TRIANGLES, this.sphereIndexCount, this.sphereIndexType, 0, insideInstances.length)
            }
        } finally {
            // Restore GL state
            gl.depthMask(depthMaskWasEnabled);
            if (depthTestWasEnabled) gl.enable(gl.DEPTH_TEST); else gl.disable(gl.DEPTH_TEST);
            if (blendWasEnabled) gl.enable(gl.BLEND); else gl.disable(gl.BLEND);
            if (cullFaceWasEnabled) gl.enable(gl.CULL_FACE); else gl.disable(gl.CULL_FACE);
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
            gl.bindFramebuffer(gl.FRAMEBUFFER, currentFBO);
            gl.viewport(currentViewport[0], currentViewport[1], currentViewport[2], currentViewport[3]);
            gl.activeTexture(activeTexture);
            gl.bindTexture(gl.TEXTURE_2D, texture0Binding);
            gl.activeTexture(gl.TEXTURE1);
            gl.bindTexture(gl.TEXTURE_2D, texture1Binding);
        }
        resetInstancedAttrib(gl, modelLoc)
        resetInstancedAttrib(gl, modelLoc + 1)
        resetInstancedAttrib(gl, modelLoc + 2)
        resetInstancedAttrib(gl, modelLoc + 3)
        resetInstancedAttrib(gl, normalMatrixLoc)
        resetInstancedAttrib(gl, normalMatrixLoc + 1)
        resetInstancedAttrib(gl, normalMatrixLoc + 2)
        resetInstancedAttrib(gl, this.shader.attribs.instanceLightDir)
        resetInstancedAttrib(gl, this.shader.attribs.instanceLightColor)
        resetInstancedAttrib(gl, this.shader.attribs.instanceAtmosParams)
        resetInstancedAttrib(gl, this.shader.attribs.instanceSkyColor)
        resetInstancedAttrib(gl, this.shader.attribs.instanceMieParams)
        resetInstancedAttrib(gl, this.shader.attribs.instancePlanetCenter)
        resetInstancedAttrib(gl, this.shader.attribs.position)
        resetInstancedAttrib(gl, this.shader.attribs.normal)
    }

    protected getCullMargin(node: WebGLAtmosphereNode): number {
        return node.radius.radius + node.atmosphere.thickness
    }
    protected shouldCullNode(_node: WebGLAtmosphereNode, _projected: ProjectedPoint, _worldPos: vec3): boolean {
        return false
    }
    protected shouldSkipProjection(_node: WebGLAtmosphereNode, _cameraDistance: number, _cameraScale: number): boolean {
        return false
    }

    private shader: ShaderProgram | null = null
    private sphereVao: WebGLBuffer | null = null
    private sphereIndexBuffer: WebGLBuffer | null = null
    private sphereIndexCount = 0
    private sphereIndexType = 0
    private readonly MAX_ATMOSPHERE_INSTANCES = 256
    private sphereInstancePool: Float32Array | null = null
    private sphereBatchBuffer: Float32Array | null = null
    private atmosphereInstanceBufferCapacity = 0
    private pendingInstances: Array<{ depth: number; offset: number; entityId: string }> = []
    private hdrFramebuffer: WebGLFramebuffer | null = null

    private view = mat4.create()
    private projection = mat4.create()

    setHdrFramebuffer(framebuffer: WebGLFramebuffer | null) {
        this.hdrFramebuffer = framebuffer
    }

    init() {
        if(!this.engine) {
            throw new Error("WebGL not available")
        }

        this.initCanvases()
        const gl = this.initContext()

        this.shader = createAtmosphereShaderProgram(gl)

        this.glCanvas.style.position = "absolute"
        this.glCanvas.style.top = "0"
        this.glCanvas.style.left = "0"
        this.glCanvas.style.zIndex = "0"
        this.glCanvas.width = this.glCanvas.width
        this.glCanvas.height = this.glCanvas.height
        this.glCanvas.style.pointerEvents = "none"

        this.initBuffers()

        this.sphereInstancePool = new Float32Array(this.MAX_ATMOSPHERE_INSTANCES * 45)
        this.sphereBatchBuffer = new Float32Array(this.MAX_ATMOSPHERE_INSTANCES * 45)

        gl.clearColor(0, 0, 0, 0)
    }

    private initBuffers() {
        if(!this.gl) {
            return
        }

        const { indices, normals, positions } = createSphereMesh(4)

        const vertexCount = positions.length / 3
        const interleaved = new Float32Array(vertexCount * 6)
        for(let i = 0; i < vertexCount; i++) {
            const base = i * 6
            const posBase = i * 3

            interleaved[base + 0] = positions[posBase + 0]
            interleaved[base + 1] = positions[posBase + 1]
            interleaved[base + 2] = positions[posBase + 2]
            interleaved[base + 3] = normals[posBase + 0]
            interleaved[base + 4] = normals[posBase + 1]
            interleaved[base + 5] = normals[posBase + 2]
        }

        this.sphereVao = this.gl.createBuffer()
        this.gl.bindBuffer(this.gl.ARRAY_BUFFER, this.sphereVao)
        this.gl.bufferData(this.gl.ARRAY_BUFFER, interleaved, this.gl.STATIC_DRAW)

        this.sphereIndexBuffer = this.gl.createBuffer()
        this.gl.bindBuffer(this.gl.ELEMENT_ARRAY_BUFFER, this.sphereIndexBuffer)
        this.gl.bufferData(this.gl.ELEMENT_ARRAY_BUFFER, indices, this.gl.STATIC_DRAW)
        this.sphereIndexCount = indices.length
        this.sphereIndexType = indices instanceof Uint32Array ? this.gl.UNSIGNED_INT : this.gl.UNSIGNED_SHORT
    }

    removeFromEngine(): this {
        if(this.gl) {
            if(this.shader) this.gl.deleteProgram(this.shader.program)
            if(this.sphereVao) this.gl.deleteBuffer(this.sphereVao)
            if(this.sphereIndexBuffer) this.gl.deleteBuffer(this.sphereIndexBuffer)
            if(this.instanceBuffer) this.gl.deleteBuffer(this.instanceBuffer)
        }
        return super.removeFromEngine()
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
    updateSurfaceIntegrationCache(): void {
        this._transmittanceApproxByEntity.clear()
        if(!this.pendingInstances.length) {
            this._cachedTransmittance = 1.0
            this._cachedSkyColor = [1.0, 1.0, 1.0]
            this._cachedHeight = 0.0
            this._skyColorByEntity.clear()
            return
        }

        // Store skyColor and transmittance per entity
        this._skyColorByEntity.clear()
        for(const instance of this.pendingInstances) {
            const offset = instance.offset
            const pool = this.sphereInstancePool!
            const entityId = instance.entityId
            const skyColor = [pool[offset + 35], pool[offset + 36], pool[offset + 37]] as [number, number, number]
            this._skyColorByEntity.set(entityId, skyColor)
            
            // Compute per-entity transmittance approximation
            // Atmosphere params: thickness, planetRadius, rayleigh, scaleHeight at offset 31
            const thickness = pool[offset + 31]
            const scaleHeight = pool[offset + 34] || thickness * 0.35
            const rayleigh = Math.max(0, pool[offset + 33])
            const verticalOpticalDepth = (thickness / scaleHeight) * rayleigh
            const transmittanceApprox = Math.exp(-verticalOpticalDepth)
            this._transmittanceApproxByEntity.set(entityId, transmittanceApprox)
        }

        // Average transmittance approximation across all atmosphere instances (for backward compat)
        // For simplicity, use the first instance
        const firstInstance = this.pendingInstances[0]
        if(firstInstance) {
            const offset = firstInstance.offset
            const pool = this.sphereInstancePool!
            const thickness = pool[offset + 31]
            const scaleHeight = pool[offset + 34] || thickness * 0.35
            const rayleigh = Math.max(0, pool[offset + 33])
            this._cachedSkyColor = [pool[offset + 35], pool[offset + 36], pool[offset + 37]]
            this._cachedHeight = scaleHeight
            const verticalOpticalDepth = (thickness / scaleHeight) * rayleigh
            this._cachedTransmittance = Math.exp(-verticalOpticalDepth)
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
