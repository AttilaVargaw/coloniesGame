import { createSphereMesh, createAsteroidMeshPool } from "./webglSphereGeometry"
import { createShaderProgram } from "./webglShaders"
import { createBlurShaderProgram, createExtractBloomShaderProgram, type BlurAttribs, type BlurUniforms } from "./webglSphereShaders"
import type { ShaderProgram } from "./ShaderProgram"
import { PositionComponent } from "@/engine/components/position"
import { ColorComponent } from "@/engine/components/colorComponent"
import { RadiusComponent } from "@/engine/components/radiusComponent"
import { TextureComponent } from "@/engine/components/textureComponent"
import { WebGLBaseRenderer, sortGroupsByDepth } from "./webglBaseRenderer"
import { AtlasEntry, WebGLTextureAtlas, createCheckerPatternCanvas } from "./webglTextureAtlas"
import { getPlatform } from "@/engine/lib/platform"
import { Entity } from "@/engine/entities/entity"
import { getAbsolute } from "@/engine/lib/getAbsolute"
import { ViewportSystem } from "../../viewportSystem"
import { RenderableNode } from "../renderableNode"
import Camera from "@/lib/camera"
import { ProjectedPoint } from "@/lib/camera"
import { vec3, mat4, mat3 } from "gl-matrix"
import chroma from "chroma-js"
import { WebGLAtmosphereRenderer } from "./webglAtmosphereRenderer"
import {
    setupInstancedAttrib,
    bindPageTexture,
    growFloatPool,
    PersistentInstanceBuffer,
} from "./webglRendererUtils"

type SortedGroups = [string, Group[]][]

type Group = {
    depth: number;
    offset: number;
    nightPage: number;
    roughnessPage: number;
    cloudPage: number;
    normalPage: number;
    heightPage: number;
    paletteR: number;
    paletteG: number;
    paletteB: number;
    page?: number;
    meshIndex: number;
    entityId: string;
}

export class WebGLSphereNode extends RenderableNode {
    constructor(
        entity: Entity,
        public position: PositionComponent,
        public radius: RadiusComponent,
        public texture: TextureComponent,
        public color: ColorComponent
    ) {
        super(color, entity)
    }

    get emitLight(): boolean {
        return this.color.emitLight
    }
}

export class WebGLSphereRenderer extends WebGLBaseRenderer<WebGLSphereNode> {
    private shader: ShaderProgram | null = null
    private sphereMeshData: Array<{
        vertexBuffer: WebGLBuffer
        indexBuffer: WebGLBuffer
        indexCount: number
        indexType: number
        vao: WebGLVertexArrayObject
    }> = []
    private atlas!: WebGLTextureAtlas
    private nightAtlas!: WebGLTextureAtlas
    private roughnessAtlas!: WebGLTextureAtlas
    private cloudAtlas!: WebGLTextureAtlas
    private normalAtlas!: WebGLTextureAtlas
    private heightAtlas!: WebGLTextureAtlas
    private readonly MAX_SPHERE_INSTANCES = 256
    private sphereInstancePool: Float32Array | null = null
    private sphereBatchBuffer: Float32Array | null = null
    private persistentInstanceBuffer: PersistentInstanceBuffer | null = null
    private pendingInstances: Group[] = []
    private groupsMap = new Map<string, Group[]>()
    private cellIndexCache = new Map<string, number>()
    private _blackCanvas: HTMLCanvasElement | undefined
    private _midGrayCanvas: HTMLCanvasElement | undefined
    private _lastShowCheckerPattern = false
    private bloomResultTexture: WebGLTexture | null = null
    public bloomFramebuffer: WebGLFramebuffer | null = null
    public bloomTexture: WebGLTexture | null = null
    public extractBloomShader: ShaderProgram | null = null
    public bloomWidth = 0
    public bloomHeight = 0
    public blurFramebufferA: WebGLFramebuffer | null = null
    public blurTextureA: WebGLTexture | null = null
    public blurFramebufferB: WebGLFramebuffer | null = null
    public blurTextureB: WebGLTexture | null = null
    public blurShader: ShaderProgram<BlurAttribs, BlurUniforms> | null = null
    public quadVao: WebGLVertexArrayObject | null = null
    public quadIndexBuffer: WebGLBuffer | null = null
    public quadIndexCount = 0
    public hdrFramebuffer: WebGLFramebuffer | null = null
    public hdrTexture: WebGLTexture | null = null
    // Reference to atmosphere renderer for surface-atmosphere integration
    public atmosphereRenderer: WebGLAtmosphereRenderer | null = null
    private view = mat4.create()
    private projection = mat4.create()
    private static readonly MAX_BLOOM_DIMENSION = 1024

    drawNodes(): void {
        if(!this.engine || !this.gl || !this.shader || !this.viewportSystem.camera) {
            return
        }

        // Lazy initialize atlases if not yet created
        if(!this.atlas) {
            // const gl = this.gl
            this.atlas = new WebGLTextureAtlas(1024, 512)
            this.nightAtlas = new WebGLTextureAtlas(1024, 512)
            // Roughness atlas uses LINEAR filtering without mipmaps to prevent
            // incorrect roughness interpolation in mipmaps
            // 0x2601 = gl.LINEAR
            this.roughnessAtlas = new WebGLTextureAtlas(1024, 512, 0x2601)
            this.cloudAtlas = new WebGLTextureAtlas(1024, 512)
            this.normalAtlas = new WebGLTextureAtlas(1024, 512)
            this.heightAtlas = new WebGLTextureAtlas(1024, 512)
            this.cellIndexCache.clear()
            const whiteCanvas = getPlatform().createCanvas()
            whiteCanvas.width = 1
            whiteCanvas.height = 1
            const whiteCtx = whiteCanvas.getContext("2d")!
            whiteCtx.fillStyle = "#ffffff"
            whiteCtx.fillRect(0, 0, 1, 1)
            this.nightAtlas.addTexture("__white__", whiteCanvas)
            this.nightAtlas.addTexture("__black__", this.getBlackCanvas())
            const midGray = getPlatform().createCanvas()
            midGray.width = 1
            midGray.height = 1
            const midCtx = midGray.getContext("2d")!
            midCtx.fillStyle = "#808080"
            midCtx.fillRect(0, 0, 1, 1)
            this.roughnessAtlas.addTexture("__mid__", midGray)
            const flatNormal = getPlatform().createCanvas()
            flatNormal.width = 1
            flatNormal.height = 1
            const flatCtx = flatNormal.getContext("2d")!
            flatCtx.fillStyle = "#8080ff"
            flatCtx.fillRect(0, 0, 1, 1)
            this.normalAtlas.addTexture("__flat__", flatNormal)
            const flatHeight = getPlatform().createCanvas()
            flatHeight.width = 1
            flatHeight.height = 1
            const flatHeightCtx = flatHeight.getContext("2d")!
            flatHeightCtx.fillStyle = "#800000"
            flatHeightCtx.fillRect(0, 0, 1, 1)
            this.heightAtlas.addTexture("__flat__", flatHeight)
        }

        this.pendingInstances.length = 0
        this.groupsMap.clear()
        const gl = this.gl

        const showCheckerPattern = this.engine?.getDebugManager().debugflags.showCheckerPattern
        if(showCheckerPattern !== undefined && showCheckerPattern !== this._lastShowCheckerPattern) {
            this._lastShowCheckerPattern = showCheckerPattern

            if(gl) {
                this.atlas?.dispose(gl)
                this.nightAtlas?.dispose(gl)
                this.roughnessAtlas?.dispose(gl)
                this.cloudAtlas?.dispose(gl)
                this.normalAtlas?.dispose(gl)
                this.heightAtlas?.dispose(gl)
            }

            this.atlas = new WebGLTextureAtlas(1024, 512)
            this.nightAtlas = new WebGLTextureAtlas(1024, 512)
            // Roughness atlas uses LINEAR filtering without mipmaps to prevent
            // incorrect roughness interpolation in mipmaps
            // 0x2601 = gl.LINEAR
            this.roughnessAtlas = new WebGLTextureAtlas(1024, 512, 0x2601)
            this.cloudAtlas = new WebGLTextureAtlas(1024, 512)
            this.normalAtlas = new WebGLTextureAtlas(1024, 512)
            this.heightAtlas = new WebGLTextureAtlas(1024, 512)
            this.cellIndexCache.clear()
            const whiteCanvas = getPlatform().createCanvas()
            whiteCanvas.width = 1
            whiteCanvas.height = 1
            const whiteCtx = whiteCanvas.getContext("2d")!
            whiteCtx.fillStyle = "#ffffff"
            whiteCtx.fillRect(0, 0, 1, 1)
            this.nightAtlas.addTexture("__white__", whiteCanvas)
            this.nightAtlas.addTexture("__black__", this.getBlackCanvas())
            const midGray = getPlatform().createCanvas()
            midGray.width = 1
            midGray.height = 1
            const midCtx = midGray.getContext("2d")!
            midCtx.fillStyle = "#808080"
            midCtx.fillRect(0, 0, 1, 1)
            this.roughnessAtlas.addTexture("__mid__", midGray)
            const flatNormal = getPlatform().createCanvas()
            flatNormal.width = 1
            flatNormal.height = 1
            const flatCtx = flatNormal.getContext("2d")!
            flatCtx.fillStyle = "#8080ff"
            flatCtx.fillRect(0, 0, 1, 1)
            this.normalAtlas.addTexture("__flat__", flatNormal)
            const flatHeight = getPlatform().createCanvas()
            flatHeight.width = 1
            flatHeight.height = 1
            const flatHeightCtx = flatHeight.getContext("2d")!
            flatHeightCtx.fillStyle = "#800000"
            flatHeightCtx.fillRect(0, 0, 1, 1)
            this.heightAtlas.addTexture("__flat__", flatHeight)
        }


        const { camera } = this.viewportSystem

        for(const { node, projected } of this.getProjectedCacheEntries()) {
            const textureSource = node.texture.day
            const nightTextureSource = node.texture.night

            if(!textureSource) {
                if(showCheckerPattern) {
                    this.atlas.getOrCreateEntry("__checker__", createCheckerPatternCanvas())
                }
                continue
            }

            let cellIndex: number | undefined
            if(!showCheckerPattern) {
                let cached = this.cellIndexCache.get(node.entity.id)
                if(cached === undefined) {
                    cached = this.atlas.entryCount
                    this.cellIndexCache.set(node.entity.id, cached)
                }
                cellIndex = cached
            }

            const atlasEntry = showCheckerPattern
                ? this.atlas.getOrCreateEntry("__checker__", createCheckerPatternCanvas())
                : this.atlas.getOrCreateEntry(node.entity.id, textureSource, cellIndex)

            let nightAtlasEntry: AtlasEntry | undefined

            if(showCheckerPattern) {
                nightAtlasEntry = this.nightAtlas.getOrCreateEntry("__checker__", createCheckerPatternCanvas())
            } else if(nightTextureSource) {
                const nightKey = `${node.entity.id}_night`
                nightAtlasEntry = this.nightAtlas.getOrCreateEntry(nightKey, nightTextureSource, cellIndex)
            } else {
                // Draw __black__ at this body's cell so nightTexCoord (= texCoord) samples black
                // for bodies without a night texture.
                nightAtlasEntry = this.nightAtlas.addTexture("__black__", this.getBlackCanvas(), cellIndex)
            }

            const roughnessSource = node.texture.roughness
            let roughnessAtlasEntry: AtlasEntry | undefined
            if(showCheckerPattern) {
                roughnessAtlasEntry = this.roughnessAtlas.getOrCreateEntry("__checker__", createCheckerPatternCanvas())
            } else if(roughnessSource) {
                const roughnessKey = `${node.entity.id}_roughness`
                roughnessAtlasEntry = this.roughnessAtlas.getOrCreateEntry(roughnessKey, roughnessSource)
            } else {
                roughnessAtlasEntry = this.roughnessAtlas.getOrCreateEntry("__mid__", this.getMidGrayCanvas())
            }

            const cloudSource = node.texture.cloud
            let cloudAtlasEntry: AtlasEntry | undefined
            let cloudPage = -1
            if(showCheckerPattern) {
                cloudAtlasEntry = this.cloudAtlas.getOrCreateEntry("__checker__", createCheckerPatternCanvas())
                cloudPage = cloudAtlasEntry.page
            } else if(cloudSource) {
                const cloudKey = `${node.entity.id}_cloud`
                cloudAtlasEntry = this.cloudAtlas.getOrCreateEntry(cloudKey, cloudSource)
                cloudPage = cloudAtlasEntry.page
            }

            const normalSource = node.texture.normal
            let normalAtlasEntry: AtlasEntry | undefined
            let normalPage = 0
            if(showCheckerPattern) {
                normalAtlasEntry = this.normalAtlas.getOrCreateEntry("__checker__", createCheckerPatternCanvas())
                normalPage = normalAtlasEntry.page
            } else if(normalSource) {
                const normalKey = `${node.entity.id}_normal`
                normalAtlasEntry = this.normalAtlas.getOrCreateEntry(normalKey, normalSource)
                normalPage = normalAtlasEntry.page
            }

            const heightSource = node.texture.height
            let heightAtlasEntry: AtlasEntry | undefined
            let heightPage = 0
            if(showCheckerPattern) {
                heightAtlasEntry = this.heightAtlas.getOrCreateEntry("__checker__", createCheckerPatternCanvas())
                heightPage = heightAtlasEntry.page
            } else if(heightSource) {
                const heightKey = `${node.entity.id}_height`
                heightAtlasEntry = this.heightAtlas.getOrCreateEntry(heightKey, heightSource)
                heightPage = heightAtlasEntry.page
            } else {
                // Fallback to flat height map (no terrain variation)
                heightAtlasEntry = this.heightAtlas.getOrCreateEntry("__flat__", this.getBlackCanvas())
                heightPage = heightAtlasEntry.page
            }

            const { worldPos } = this.getProjected(node)
            const screenRadius = node.radius.radius * projected.scale
            if(
                projected.x + screenRadius < 0 ||
                projected.x - screenRadius > camera.cssWidth ||
                projected.y + screenRadius < 0 ||
                projected.y - screenRadius > camera.cssHeight
            ) {
                continue
            }

            const starEntity = this.findStarEntityForPlanet(node.entity)

            let lightDirRaw: vec3
            let starColorComponent: ColorComponent | undefined
            if(starEntity) {
                lightDirRaw = vec3.sub(vec3.create(), getAbsolute(starEntity, this.engine!), worldPos)
                starColorComponent = starEntity.getComponent(ColorComponent)
            } else {
                lightDirRaw = vec3.fromValues(0, 1, 0)
                starColorComponent = undefined
            }

            const lightDirLength = vec3.length(lightDirRaw)
            const lightDir = lightDirLength > 0
                ? vec3.normalize(vec3.create(), lightDirRaw)
                : vec3.fromValues(0, 1, 0)

            const attenuation = lightDirLength > 0 ? Math.min(1.0, 150.0 / lightDirLength) : 1.0

            let parsed: { r: number; g: number; b: number } = { r: 255, g: 255, b: 255 }
            if(starColorComponent?.fill) {
                const [r, g, b] = chroma(starColorComponent.fill).rgb()
                parsed = { r, g, b }
            }
            const starColor = [parsed.r / 255 * attenuation, parsed.g / 255 * attenuation, parsed.b / 255 * attenuation]

            const [pr, pg, pb] = chroma(node.color.fill || "#808080").rgb()
            const paletteRgb = { r: pr, g: pg, b: pb }

            const model = mat4.create()
            mat4.identity(model)
            mat4.translate(model, model, worldPos)

            // Apply tilt rotation to model matrix before scaling
            const tilt = node.texture.tilt ?? 0
            const tiltAxis = node.texture.tiltAxis ?? [0, 1, 0]
            if(tilt !== 0) {
                mat4.rotate(model, model, tilt, tiltAxis)
            }

            const scale = node.radius.radius

            mat4.scale(model, model, [scale, scale, scale])

            const normalMatrix = mat3.create()
            mat3.normalFromMat4(normalMatrix, model)

            const poolOffset = this.pendingInstances.length * 43
            if(poolOffset + 43 > this.sphereInstancePool!.length) {
                const newSize = Math.max(this.sphereInstancePool!.length * 2, poolOffset + 43 + this.MAX_SPHERE_INSTANCES * 43)
                const newPool = new Float32Array(newSize)
                newPool.set(this.sphereInstancePool!)
                this.sphereInstancePool = newPool
            }
            const pool = this.sphereInstancePool!
            pool.set(model, poolOffset)
            pool.set(normalMatrix, poolOffset + 16)
            pool.set(lightDir, poolOffset + 25)
            pool.set(starColor, poolOffset + 28)
            // texTransform: u0, v0, u1-u0, v1-v0 (vec4)
            pool.set([atlasEntry.u0, atlasEntry.v0, atlasEntry.u1 - atlasEntry.u0, atlasEntry.v1 - atlasEntry.v0], poolOffset + 31)
            // emissiveCloudRotation: emitLight, cloudPage, rotation, unused (vec4)
            pool.set([node.color.emitLight ? 1.0 : 0.0, cloudPage, node.texture.rotation ?? 0, 0], poolOffset + 35)
            // shadowParams: planetRadius, terrainReliefScale, shadowQuality, shadowStrength (vec4)
            // Get planet radius from transform scale (assuming uniform scale)
            const planetRadius = scale
            const terrainReliefScale = 0.05 // Default, could be per-planet
            const shadowQuality = 6 // Medium quality default
            const shadowStrength = 0.45 // Default shadow strength
            pool.set([planetRadius, terrainReliefScale, shadowQuality, shadowStrength], poolOffset + 39)

            this.pendingInstances.push({
                page: atlasEntry.page,
                depth: projected.depth,
                offset: poolOffset,
                nightPage: nightAtlasEntry?.page ?? 0,
                roughnessPage: roughnessAtlasEntry?.page ?? 0,
                cloudPage,
                normalPage,
                heightPage,
                meshIndex: node.texture.meshIndex ?? 0,
                paletteR: paletteRgb.r / 255,
                paletteG: paletteRgb.g / 255,
                paletteB: paletteRgb.b / 255,
                entityId: node.entity.id
            })
        }

        this.resetGLState(gl)

        const { fx, fy, fz } = camera.viewBasis
        const cam = camera.cameraPosition
        mat4.lookAt(this.view, cam, [cam[0] + fx, cam[1] + fy, cam[2] + fz], [0, 1, 0])

        const aspectRatio = camera.context.canvas.width / camera.context.canvas.height
        mat4.perspective(this.projection, camera.fieldOfView, aspectRatio, camera.minDistance * 0.1, camera.maxDistance * 2)

        const groups = this.groupsMap
        groups.clear()
        for(const inst of this.pendingInstances) {
            const key = `${inst.meshIndex}:${inst.page}:${inst.nightPage}:${inst.roughnessPage}:${inst.cloudPage}:${inst.normalPage}:${inst.heightPage}`
            let group = groups.get(key)
            if(!group) {
                group = []
                groups.set(key, group)
            }

            group.push({ ...inst })
        }

        const sortedGroups = sortGroupsByDepth(this.groupsMap)

        this.renderPass(gl, this.shader, this.hdrFramebuffer, gl.canvas.width, gl.canvas.height, sortedGroups, camera)
    }
    protected getCullMargin(node: WebGLSphereNode): number {
        return node.radius.radius
    }
    protected shouldCullNode(_node: WebGLSphereNode, _projected: ProjectedPoint, _worldPos: vec3): boolean {
        return false
    }
    protected shouldSkipProjection(_node: WebGLSphereNode, _cameraDistance: number, _cameraScale: number): boolean {
        return false
    }

    setHdrFramebuffer(framebuffer: WebGLFramebuffer | null) {
        this.hdrFramebuffer = framebuffer
    }

    setHdrTexture(texture: WebGLTexture | null) {
        this.hdrTexture = texture
    }

    public createBloomFramebuffer(gl: WebGL2RenderingContext): void {
        if(this.bloomFramebuffer) {
            gl.deleteFramebuffer(this.bloomFramebuffer)
            this.bloomFramebuffer = null
        }
        if(this.bloomTexture) {
            gl.deleteTexture(this.bloomTexture)
            this.bloomTexture = null
        }

        const width = Math.min(
            WebGLSphereRenderer.MAX_BLOOM_DIMENSION,
            Math.max(1, Math.floor(gl.canvas.width / 2))
        )
        const height = Math.min(
            WebGLSphereRenderer.MAX_BLOOM_DIMENSION,
            Math.max(1, Math.floor(gl.canvas.height / 2))
        )
        this.bloomWidth = width
        this.bloomHeight = height

        this.bloomFramebuffer = gl.createFramebuffer()
        this.bloomTexture = gl.createTexture()

        gl.bindTexture(gl.TEXTURE_2D, this.bloomTexture)
        // Use RGBA16F for HDR bloom (mandatory HDR pipeline)
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, width, height, 0, gl.RGBA, gl.HALF_FLOAT, null)
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)

        gl.bindFramebuffer(gl.FRAMEBUFFER, this.bloomFramebuffer)
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.bloomTexture, 0)

        const status = gl.checkFramebufferStatus(gl.FRAMEBUFFER)
        if(status !== gl.FRAMEBUFFER_COMPLETE) {
            throw new Error(`Bloom framebuffer incomplete: ${status}`)
        }

        gl.bindFramebuffer(gl.FRAMEBUFFER, null)
    }

    private renderPass(
        gl: WebGL2RenderingContext,
        shader: ShaderProgram,
        targetFramebuffer: WebGLFramebuffer | null,
        width: number,
        height: number,
        sortedGroups: SortedGroups,
        camera: Camera
    ): void {
        // Save GL state
        const depthTestWasEnabled = gl.isEnabled(gl.DEPTH_TEST)
        const cullFaceWasEnabled = gl.isEnabled(gl.CULL_FACE)
        const previousCullFaceMode = gl.getParameter(gl.CULL_FACE_MODE)

        gl.bindFramebuffer(gl.FRAMEBUFFER, targetFramebuffer)
        if(targetFramebuffer) {
            gl.viewport(0, 0, width, height)
        } else {
            gl.viewport(0, 0, gl.canvas.width, gl.canvas.height)
        }

        gl.useProgram(shader.program)

        gl.uniformMatrix4fv(shader.uniforms.view, false, this.view)
        gl.uniformMatrix4fv(shader.uniforms.projection, false, this.projection)
        gl.uniform3f(shader.uniforms.ambientColor, 0.15, 0.15, 0.2)

        const [camX, camY, camZ] = camera.cameraPosition
        gl.uniform3f(shader.uniforms.cameraPosition, camX, camY, camZ)
        gl.uniform3f(shader.uniforms.tintColor, 1, 1, 1)
        gl.uniform1f(shader.uniforms.tintAlpha, 0)
        gl.uniform1f(shader.uniforms.time, performance.now() / 1000.0)

        let lastDayPage = -1
        let lastNightPage = -1
        let lastRoughnessPage = -1
        let lastCloudPage = -1
        let lastNormalPage = -1
        let lastHeightPage = -1

        gl.enable(gl.DEPTH_TEST)
        gl.enable(gl.CULL_FACE)
        gl.cullFace(gl.BACK)

        const modelLoc = shader.attribs.instanceModel
        const normalMatrixLoc = shader.attribs.instanceNormalMatrix

        for(const [key, instances] of sortedGroups) {
            instances.sort((a, b) => b.depth - a.depth)

            const [meshIndex, dayPage, nightPage, roughnessPage, cloudPage, normalPage, heightPage] = key.split(':').map(Number)
            const mesh = this.sphereMeshData[meshIndex]
            if(!mesh) continue

            // Bind mesh VAO (contains vertex/index buffers and position/normal attributes)
            gl.bindVertexArray(mesh.vao)

            const totalFloats = instances.length * 43
            this.sphereBatchBuffer = growFloatPool(this.sphereBatchBuffer, totalFloats, this.MAX_SPHERE_INSTANCES * 43)
            const batch = this.sphereBatchBuffer!.subarray(0, totalFloats)
            for(let i = 0; i < instances.length; i++) {
                batch.set(this.sphereInstancePool!.subarray(instances[i].offset, instances[i].offset + 43), i * 43)
            }

            // Write directly to persistent mapped buffer (zero-copy)
            const byteOffset = 0
            this.persistentInstanceBuffer!.write(batch, byteOffset)
            // Flush pending uploads if using fallback mode
            this.persistentInstanceBuffer!.flush(gl)

            // Bind instance buffer for instance attribute setup (VAO is bound, captures this)
            gl.bindBuffer(gl.ARRAY_BUFFER, this.persistentInstanceBuffer!.getBuffer())

            const instanceStride = 43 * 4
            setupInstancedAttrib(gl, modelLoc, 4, 0, instanceStride)
            setupInstancedAttrib(gl, modelLoc + 1, 4, 16, instanceStride)
            setupInstancedAttrib(gl, modelLoc + 2, 4, 32, instanceStride)
            setupInstancedAttrib(gl, modelLoc + 3, 4, 48, instanceStride)
            setupInstancedAttrib(gl, normalMatrixLoc, 3, 16 * 4, instanceStride)
            setupInstancedAttrib(gl, normalMatrixLoc + 1, 3, 19 * 4, instanceStride)
            setupInstancedAttrib(gl, normalMatrixLoc + 2, 3, 22 * 4, instanceStride)
            setupInstancedAttrib(gl, shader.attribs.instanceLightDir, 3, 25 * 4, instanceStride)
            setupInstancedAttrib(gl, shader.attribs.instanceLightColor, 3, 28 * 4, instanceStride)
            setupInstancedAttrib(gl, shader.attribs.instanceTexTransform, 4, 31 * 4, instanceStride)
            setupInstancedAttrib(gl, shader.attribs.instanceEmissiveCloudRotation, 4, 35 * 4, instanceStride)
            setupInstancedAttrib(gl, shader.attribs.instanceShadowParams, 4, 39 * 4, instanceStride)

            // Update atmosphere uniforms per group (per planet)
            // Use first instance in group to get atmosphere parameters
            if(instances.length > 0) {
                const entityId = instances[0].entityId
                const atmosphereTransmittance = this.atmosphereRenderer?.getAtmosphereTransmittanceApproxForEntity?.(entityId) ?? 1.0
                gl.uniform1f(shader.uniforms.atmosphereTransmittance, atmosphereTransmittance)

                // Terrain shadows debug flag
                const terrainShadowsEnabled = this.engine?.getDebugManager().debugflags.showTerrainShadows ?? false
                gl.uniform1f(shader.uniforms.terrainShadowsEnabled, terrainShadowsEnabled ? 1.0 : 0.0)

                // Terminator diagnostic debug flag
                const terminatorDiagnostic = this.engine?.getDebugManager().debugflags.showTerminatorDiagnostic ?? false
                gl.uniform1f(shader.uniforms.terminatorDiagnostic, terminatorDiagnostic ? 1.0 : 0.0)

                // Normal map debug flag
                const showNormalMap = this.engine?.getDebugManager().debugflags.showNormalMap ?? true
                gl.uniform1f(shader.uniforms.showNormalMap, showNormalMap ? 1.0 : 0.0)
            }

            lastDayPage = bindPageTexture(gl, this.atlas.getTextures(gl), dayPage, 0, shader.uniforms.texture, lastDayPage)
            lastNightPage = bindPageTexture(gl, this.nightAtlas.getTextures(gl), nightPage, 1, shader.uniforms.nightTexture, lastNightPage)
            lastRoughnessPage = bindPageTexture(gl, this.roughnessAtlas.getTextures(gl), roughnessPage, 2, shader.uniforms.roughness, lastRoughnessPage)
            lastCloudPage = bindPageTexture(gl, this.cloudAtlas.getTextures(gl), cloudPage, 3, shader.uniforms.cloudTexture, lastCloudPage)
            lastNormalPage = bindPageTexture(gl, this.normalAtlas.getTextures(gl), normalPage, 4, shader.uniforms.normalMap, lastNormalPage)
            lastHeightPage = bindPageTexture(gl, this.heightAtlas.getTextures(gl), heightPage, 5, shader.uniforms.heightMap, lastHeightPage)

            // Drain any pre-existing GL errors before this specific draw
            let preError = gl.getError()
            while(preError !== gl.NO_ERROR) {
                console.warn("[Sphere pre-draw GL error]", preError)
                preError = gl.getError()
            }

            gl.drawElementsInstanced(gl.TRIANGLES, mesh.indexCount, mesh.indexType, 0, instances.length)
        }

        gl.disable(gl.DEPTH_TEST)
        gl.disable(gl.CULL_FACE)

        // Unbind VAO (instance attribute state stays in VAO)
        gl.bindVertexArray(null)

        // Restore GL state
        if(depthTestWasEnabled) gl.enable(gl.DEPTH_TEST)
        else gl.disable(gl.DEPTH_TEST)
        if(cullFaceWasEnabled) gl.enable(gl.CULL_FACE)
        else gl.disable(gl.CULL_FACE)
        gl.cullFace(previousCullFaceMode)
    }

    private renderGpuBloom(
        gl: WebGL2RenderingContext
    ): WebGLTexture | null {
        if(!this.bloomFramebuffer || !this.extractBloomShader || !this.blurFramebufferA || !this.blurFramebufferB || !this.blurShader || !this.bloomTexture || !this.blurTextureA || !this.blurTextureB || !this.hdrTexture) {
            return null
        }

        const settings = this.engine?.getDebugManager()?.bloomSettings ?? { brightness: 1.2, contrast: 2, iterations: 3, alpha: 0.9 }
        const passes = Math.max(1, Math.round(settings.iterations))
        // intensity is now applied in tone mapping pass via uBloomIntensity

        const bw = Math.min(WebGLSphereRenderer.MAX_BLOOM_DIMENSION, Math.max(1, Math.floor(gl.canvas.width / 2)))
        const bh = Math.min(WebGLSphereRenderer.MAX_BLOOM_DIMENSION, Math.max(1, Math.floor(gl.canvas.height / 2)))
        if(bw !== this.bloomWidth || bh !== this.bloomHeight) {
            this.createBloomFramebuffer(gl)
            this.createBlurFramebuffers(gl)
        }

        // Extract bright pixels from HDR buffer via fullscreen quad instead of re-drawing all sphere geometry
        gl.bindFramebuffer(gl.FRAMEBUFFER, this.bloomFramebuffer)
        gl.viewport(0, 0, this.bloomWidth, this.bloomHeight)
        gl.clearColor(0, 0, 0, 1)
        gl.clear(gl.COLOR_BUFFER_BIT)

        gl.useProgram(this.extractBloomShader.program)
        gl.uniform1f(this.extractBloomShader.uniforms.bloomThreshold, this.engine?.getDebugManager()?.bloomSettings?.threshold ?? 0.3)
        gl.uniform1f(this.extractBloomShader.uniforms.bloomKnee, this.engine?.getDebugManager()?.bloomSettings?.knee ?? 0.1)
        gl.uniform1f(this.extractBloomShader.uniforms.bloomClamp, this.engine?.getDebugManager()?.bloomSettings?.clamp ?? 10.0)
        gl.activeTexture(gl.TEXTURE0)
        gl.bindTexture(gl.TEXTURE_2D, this.hdrTexture)
        gl.uniform1i(this.extractBloomShader.uniforms.texture, 0)

        // Bind VAO (contains vertex/index buffers and attribute config)
        gl.bindVertexArray(this.quadVao)

        gl.drawElements(gl.TRIANGLES, this.quadIndexCount, gl.UNSIGNED_SHORT, 0)

        // Unbind VAO
        gl.bindVertexArray(null)

        gl.bindFramebuffer(gl.FRAMEBUFFER, null)
        gl.viewport(0, 0, gl.canvas.width, gl.canvas.height)

        let readTexture = this.bloomTexture
        // Use sigma from bloom settings or default
        const sigma = this.engine?.getDebugManager()?.bloomSettings?.sigma ?? 2.0
        for(let i = 0; i < passes; i++) {
            this.renderBlurPass(gl, readTexture, this.blurFramebufferA, [1.0 / this.bloomWidth, 0.0], this.bloomWidth, this.bloomHeight, sigma)
            this.renderBlurPass(gl, this.blurTextureA, this.blurFramebufferB, [0.0, 1.0 / this.bloomHeight], this.bloomWidth, this.bloomHeight, sigma)
            readTexture = this.blurTextureB
        }

        this.bloomResultTexture = readTexture
        return readTexture
    }

    getBloomResultTexture(): WebGLTexture | null {
        return this.bloomResultTexture
    }

    public createBlurFramebuffers(gl: WebGL2RenderingContext): void {
        if(this.blurFramebufferA) {
            gl.deleteFramebuffer(this.blurFramebufferA)
            this.blurFramebufferA = null
        }
        if(this.blurTextureA) {
            gl.deleteTexture(this.blurTextureA)
            this.blurTextureA = null
        }
        if(this.blurFramebufferB) {
            gl.deleteFramebuffer(this.blurFramebufferB)
            this.blurFramebufferB = null
        }
        if(this.blurTextureB) {
            gl.deleteTexture(this.blurTextureB)
            this.blurTextureB = null
        }

        const width = this.bloomWidth
        const height = this.bloomHeight

        this.blurFramebufferA = gl.createFramebuffer()
        this.blurTextureA = gl.createTexture()
        gl.bindTexture(gl.TEXTURE_2D, this.blurTextureA)
        // Use RGBA16F for HDR blur (mandatory HDR pipeline)
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, width, height, 0, gl.RGBA, gl.HALF_FLOAT, null)
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
        gl.bindFramebuffer(gl.FRAMEBUFFER, this.blurFramebufferA)
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.blurTextureA, 0)

        this.blurFramebufferB = gl.createFramebuffer()
        this.blurTextureB = gl.createTexture()
        gl.bindTexture(gl.TEXTURE_2D, this.blurTextureB)
        // Use RGBA16F for HDR blur (mandatory HDR pipeline)
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, width, height, 0, gl.RGBA, gl.HALF_FLOAT, null)
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
        gl.bindFramebuffer(gl.FRAMEBUFFER, this.blurFramebufferB)
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.blurTextureB, 0)

        gl.bindFramebuffer(gl.FRAMEBUFFER, null)
    }

    private initQuadBuffer(gl: WebGL2RenderingContext): void {
        const vertices = new Float32Array([
            -1, -1, 0, 0,
            1, -1, 1, 0,
            -1, 1, 0, 1,
            1, 1, 1, 1,
        ])
        const indices = new Uint16Array([0, 1, 2, 2, 1, 3])

        const vertexBuffer = gl.createBuffer()
        if(!vertexBuffer) throw new Error("Failed to create quad vertex buffer")
        gl.bindBuffer(gl.ARRAY_BUFFER, vertexBuffer)
        gl.bufferData(gl.ARRAY_BUFFER, vertices, gl.STATIC_DRAW)

        const indexBuffer = gl.createBuffer()
        if(!indexBuffer) throw new Error("Failed to create quad index buffer")
        gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, indexBuffer)
        gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, indices, gl.STATIC_DRAW)
        this.quadIndexCount = indices.length

        // Create and configure VAO
        const vao = gl.createVertexArray()
        if(!vao) throw new Error("Failed to create quad VAO")
        gl.bindVertexArray(vao)

        // Bind vertex buffer and configure position/texCoord attributes
        gl.bindBuffer(gl.ARRAY_BUFFER, vertexBuffer)
        const stride = 4 * 4
        gl.enableVertexAttribArray(0) // position
        gl.vertexAttribPointer(0, 2, gl.FLOAT, false, stride, 0)
        gl.enableVertexAttribArray(1) // texCoord
        gl.vertexAttribPointer(1, 2, gl.FLOAT, false, stride, 2 * 4)

        // Bind index buffer (captured in VAO)
        gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, indexBuffer)

        // Unbind VAO
        gl.bindVertexArray(null)
        gl.bindBuffer(gl.ARRAY_BUFFER, null)
        gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, null)

        this.quadVao = vao
        this.quadIndexBuffer = indexBuffer
        this.quadIndexCount = indices.length
    }

    public renderBlurPass(
        gl: WebGL2RenderingContext,
        sourceTexture: WebGLTexture,
        targetFbo: WebGLFramebuffer | null,
        direction: [number, number],
        width: number,
        height: number,
        sigma: number
    ): void {
        if(!this.blurShader || !this.quadVao || !this.quadIndexBuffer) {
            return
        }

        // Save GL state
        const depthTestWasEnabled = gl.isEnabled(gl.DEPTH_TEST)
        const blendWasEnabled = gl.isEnabled(gl.BLEND)
        const cullFaceWasEnabled = gl.isEnabled(gl.CULL_FACE)
        const depthMaskWasEnabled = gl.getParameter(gl.DEPTH_WRITEMASK)
        const currentProgram = gl.getParameter(gl.CURRENT_PROGRAM)
        const currentFBO = gl.getParameter(gl.FRAMEBUFFER_BINDING)
        const currentViewport = gl.getParameter(gl.VIEWPORT)
        const activeTexture = gl.getParameter(gl.ACTIVE_TEXTURE)
        const texture0Binding = gl.getParameter(gl.TEXTURE_BINDING_2D)

        try {
            gl.bindFramebuffer(gl.FRAMEBUFFER, targetFbo)
            if(targetFbo) {
                gl.viewport(0, 0, width, height)
            } else {
                gl.viewport(0, 0, gl.canvas.width, gl.canvas.height)
            }

            gl.disable(gl.DEPTH_TEST)
            gl.disable(gl.BLEND)
            gl.disable(gl.CULL_FACE)
            gl.depthMask(false)

            gl.useProgram(this.blurShader.program)
            gl.uniform2f(this.blurShader.uniforms.direction, direction[0], direction[1])
            gl.uniform1f(this.blurShader.uniforms.sigma, sigma)

            gl.activeTexture(gl.TEXTURE0)
            gl.bindTexture(gl.TEXTURE_2D, sourceTexture)
            gl.uniform1i(this.blurShader.uniforms.texture, 0)

            // Bind VAO (contains vertex/index buffers and attribute config)
            gl.bindVertexArray(this.quadVao)

            gl.drawElements(gl.TRIANGLES, this.quadIndexCount, gl.UNSIGNED_SHORT, 0)

            // Unbind VAO
            gl.bindVertexArray(null)
        } finally {
            // Restore GL state
            gl.depthMask(depthMaskWasEnabled)
            if(depthTestWasEnabled) gl.enable(gl.DEPTH_TEST); else gl.disable(gl.DEPTH_TEST)
            if(blendWasEnabled) gl.enable(gl.BLEND); else gl.disable(gl.BLEND)
            if(cullFaceWasEnabled) gl.enable(gl.CULL_FACE); else gl.disable(gl.CULL_FACE)
            gl.useProgram(currentProgram)
            gl.bindFramebuffer(gl.FRAMEBUFFER, currentFBO)
            gl.viewport(currentViewport[0], currentViewport[1], currentViewport[2], currentViewport[3])
            gl.activeTexture(activeTexture)
            gl.bindTexture(gl.TEXTURE_2D, texture0Binding)
        }
    }


    init() {
        if(!this.engine) {
            throw new Error("WebGL not available")
        }

        this.initCanvases()
        const gl = this.initContext()

        this.shader = createShaderProgram(gl)
        this.extractBloomShader = createExtractBloomShaderProgram(gl)
        this.blurShader = createBlurShaderProgram(gl)

        this.createBloomFramebuffer(gl)
        this.createBlurFramebuffers(gl)
        this.initQuadBuffer(gl)

        this.glCanvas.style.position = "absolute"
        this.glCanvas.style.top = "0"
        this.glCanvas.style.left = "0"
        this.glCanvas.style.zIndex = "0"
        this.glCanvas.width = this.glCanvas.width
        this.glCanvas.height = this.glCanvas.height
        this.glCanvas.style.pointerEvents = "none"
        this.atlas = new WebGLTextureAtlas(1024, 512)
        this.nightAtlas = new WebGLTextureAtlas(1024, 512)
        // Roughness atlas uses LINEAR filtering without mipmaps to prevent
        // incorrect roughness interpolation in mipmaps
        // 0x2601 = gl.LINEAR
        this.roughnessAtlas = new WebGLTextureAtlas(1024, 512, 0x2601)
        this.cloudAtlas = new WebGLTextureAtlas(1024, 512)
        this.normalAtlas = new WebGLTextureAtlas(1024, 512)
        this.heightAtlas = new WebGLTextureAtlas(1024, 512)

        const whiteCanvas = document.createElement("canvas")
        whiteCanvas.width = 1
        whiteCanvas.height = 1
        const whiteCtx = whiteCanvas.getContext("2d")!
        whiteCtx.fillStyle = "#ffffff"
        whiteCtx.fillRect(0, 0, 1, 1)
        this.nightAtlas.addTexture("__white__", whiteCanvas)
        this.nightAtlas.addTexture("__black__", this.getBlackCanvas())
        const midGray = document.createElement("canvas")
        midGray.width = 1
        midGray.height = 1
        const midCtx = midGray.getContext("2d")!
        midCtx.fillStyle = "#808080"
        midCtx.fillRect(0, 0, 1, 1)
        this.roughnessAtlas.addTexture("__mid__", midGray)
        const flatNormal = document.createElement("canvas")
        flatNormal.width = 1
        flatNormal.height = 1
        const flatCtx = flatNormal.getContext("2d")!
        flatCtx.fillStyle = "#8080ff"
        flatCtx.fillRect(0, 0, 1, 1)
        this.normalAtlas.addTexture("__flat__", flatNormal)
        // Flat height map (mid-gray = no terrain variation)
        const flatHeight = document.createElement("canvas")
        flatHeight.width = 1
        flatHeight.height = 1
        const flatHeightCtx = flatHeight.getContext("2d")!
        flatHeightCtx.fillStyle = "#800000"
        flatHeightCtx.fillRect(0, 0, 1, 1)
        this.heightAtlas.addTexture("__flat__", flatHeight)

        this.initBuffers()

        // Initialize persistent instance buffer (zero-copy CPU→GPU uploads)
        // 256 instances * 43 floats * 4 bytes = 43,008 bytes initial capacity
        this.persistentInstanceBuffer = new PersistentInstanceBuffer(this.gl!, this.MAX_SPHERE_INSTANCES * 43 * 4)

        this.sphereInstancePool = new Float32Array(this.MAX_SPHERE_INSTANCES * 43)
        this.sphereBatchBuffer = new Float32Array(this.MAX_SPHERE_INSTANCES * 43)
    }

    private initBuffers() {
        if(!this.gl) {
            return
        }

        const gl = this.gl

        const meshes = [createSphereMesh(4), ...createAsteroidMeshPool(8, 3)]

        for(const mesh of meshes) {
            const vertexCount = mesh.positions.length / 3
            const interleaved = new Float32Array(vertexCount * 6)
            for(let i = 0; i < vertexCount; i++) {
                const base = i * 6
                const posBase = i * 3

                interleaved[base + 0] = mesh.positions[posBase + 0]
                interleaved[base + 1] = mesh.positions[posBase + 1]
                interleaved[base + 2] = mesh.positions[posBase + 2]
                interleaved[base + 3] = mesh.normals[posBase + 0]
                interleaved[base + 4] = mesh.normals[posBase + 1]
                interleaved[base + 5] = mesh.normals[posBase + 2]
            }

            const vertexBuffer = gl.createBuffer()
            if(!vertexBuffer) throw new Error("Failed to create sphere vertex buffer")
            gl.bindBuffer(gl.ARRAY_BUFFER, vertexBuffer)
            gl.bufferData(gl.ARRAY_BUFFER, interleaved, gl.STATIC_DRAW)

            const indexBuffer = gl.createBuffer()
            if(!indexBuffer) throw new Error("Failed to create sphere index buffer")
            gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, indexBuffer)
            gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, mesh.indices, gl.STATIC_DRAW)
            const indexType = mesh.indices instanceof Uint32Array ? gl.UNSIGNED_INT : gl.UNSIGNED_SHORT

            // Create and configure VAO
            const vao = gl.createVertexArray()
            if(!vao) throw new Error("Failed to create sphere VAO")
            gl.bindVertexArray(vao)

            // Bind vertex buffer and configure position/normal attributes
            gl.bindBuffer(gl.ARRAY_BUFFER, vertexBuffer)
            const stride = 6 * 4
            gl.enableVertexAttribArray(this.shader!.attribs.position)
            gl.vertexAttribPointer(this.shader!.attribs.position, 3, gl.FLOAT, false, stride, 0)
            gl.enableVertexAttribArray(this.shader!.attribs.normal)
            gl.vertexAttribPointer(this.shader!.attribs.normal, 3, gl.FLOAT, false, stride, 3 * 4)

            // Bind index buffer (captured in VAO)
            gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, indexBuffer)

            // Unbind VAO
            gl.bindVertexArray(null)
            gl.bindBuffer(gl.ARRAY_BUFFER, null)
            gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, null)

            this.sphereMeshData.push({
                vertexBuffer,
                indexBuffer,
                indexCount: mesh.indices.length,
                indexType,
                vao
            })
        }
    }

    constructor(viewport: ViewportSystem) {
        super(
            viewport,
            [
                PositionComponent, RadiusComponent, TextureComponent, ColorComponent
            ],
            (entity) => {
                const pos = entity.getComponent(PositionComponent)!
                const radius = entity.getComponent(RadiusComponent)!
                const texture = entity.getComponent(TextureComponent)!
                const color = entity.getComponent(ColorComponent)!

                return new WebGLSphereNode(entity, pos, radius, texture, color)
            })
    }

    private getMidGrayCanvas(): HTMLCanvasElement {
        if(!this._midGrayCanvas) {
            const canvas = getPlatform().createCanvas()
            canvas.width = 1
            canvas.height = 1
            const ctx = canvas.getContext("2d")!
            ctx.fillStyle = "#808080"
            ctx.fillRect(0, 0, 1, 1)
            this._midGrayCanvas = canvas
        }
        return this._midGrayCanvas
    }

    private getBlackCanvas(): HTMLCanvasElement {
        if(!this._blackCanvas) {
            const canvas = getPlatform().createCanvas()
            canvas.width = 1
            canvas.height = 1
            const ctx = canvas.getContext("2d")!
            ctx.fillStyle = "#000000"
            ctx.fillRect(0, 0, 1, 1)
            this._blackCanvas = canvas
        }
        return this._blackCanvas
    }

    removeFromEngine(): this {
        if(this.gl) {
            if(this.shader) this.gl.deleteProgram(this.shader.program)
            if(this.extractBloomShader) this.gl.deleteProgram(this.extractBloomShader.program)
            if(this.blurShader) this.gl.deleteProgram(this.blurShader.program)
            for(const mesh of this.sphereMeshData) {
                if(mesh.vertexBuffer) this.gl.deleteBuffer(mesh.vertexBuffer)
                if(mesh.indexBuffer) this.gl.deleteBuffer(mesh.indexBuffer)
                if(mesh.vao) this.gl.deleteVertexArray(mesh.vao)
            }
            if(this.bloomFramebuffer) this.gl.deleteFramebuffer(this.bloomFramebuffer)
            if(this.bloomTexture) this.gl.deleteTexture(this.bloomTexture)
            if(this.blurFramebufferA) this.gl.deleteFramebuffer(this.blurFramebufferA)
            if(this.blurTextureA) this.gl.deleteTexture(this.blurTextureA)
            if(this.blurFramebufferB) this.gl.deleteFramebuffer(this.blurFramebufferB)
            if(this.blurTextureB) this.gl.deleteTexture(this.blurTextureB)
            if(this.quadVao) this.gl.deleteVertexArray(this.quadVao)
            if(this.quadIndexBuffer) this.gl.deleteBuffer(this.quadIndexBuffer)
            // Persistent instance buffer
            if(this.persistentInstanceBuffer) {
                this.persistentInstanceBuffer.destroy()
                this.persistentInstanceBuffer = null
            }
            // Texture atlases
            this.atlas?.dispose(this.gl)
            this.nightAtlas?.dispose(this.gl)
            this.roughnessAtlas?.dispose(this.gl)
            this.cloudAtlas?.dispose(this.gl)
            this.normalAtlas?.dispose(this.gl)
        }
        return super.removeFromEngine()
    }
}
