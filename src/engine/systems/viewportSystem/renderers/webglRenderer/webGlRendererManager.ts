import { Engine } from "@/engine/core/engine";
import { ViewportSystem } from "../../viewportSystem";
import { WebGLRectRenderer } from "./webglRectRenderer";
import { WebGLSphereRenderer } from "./webglSphereRenderer";
import { WebGLAtmosphereRenderer } from "./webglAtmosphereRenderer";
import { WebGLOrbitRenderer } from "./webglOrbitRenderer";
import { WebGLDiskRenderer } from "./webglDiskRenderer";
import { createToneMapBloomShaderProgram } from "./webglSphereShaders";

export class WebglRenderManager {
    private readonly sphereRenderer: WebGLSphereRenderer
    private readonly rectRenderer: WebGLRectRenderer
    private readonly atmosphereRenderer: WebGLAtmosphereRenderer
    private readonly orbitRenderer: WebGLOrbitRenderer
    private readonly diskRenderer: WebGLDiskRenderer
    private engine: Engine | null = null

    private hdrFramebuffer: WebGLFramebuffer | null = null
    private hdrTexture: WebGLTexture | null = null
    private hdrDepthBuffer: WebGLRenderbuffer | null = null
    private hdrWidth = 0
    private hdrHeight = 0
    private toneMapBloomShader: ReturnType<typeof createToneMapBloomShaderProgram> | null = null
    private toneMapQuadBuffer: WebGLBuffer | null = null
    private toneMapQuadIndexBuffer: WebGLBuffer | null = null
    private toneMapQuadIndexCount = 0
    private toneMapQuadVao: WebGLVertexArrayObject | null = null

    constructor(private viewport: ViewportSystem) {
        this.sphereRenderer = new WebGLSphereRenderer(this.viewport)
        this.rectRenderer = new WebGLRectRenderer(this.viewport)
        this.atmosphereRenderer = new WebGLAtmosphereRenderer(this.viewport)
        this.orbitRenderer = new WebGLOrbitRenderer(this.viewport)
        this.diskRenderer = new WebGLDiskRenderer(this.viewport)
        
        // Set up cross-renderer references for surface-atmosphere integration
        this.sphereRenderer.atmosphereRenderer = this.atmosphereRenderer
    }

    addToEngine(engine: Engine) {
        this.engine = engine

        const gl = this.engine.getCanvas("webgl2")!.getContext("webgl2")!

        // HDR pipeline requires EXT_color_buffer_float for RGBA16F render targets
        const hdrSupported = !!gl.getExtension("EXT_color_buffer_float")
        if(!hdrSupported) {
            throw new Error("HDR rendering requires EXT_color_buffer_float extension which is not supported")
        }

        this.sphereRenderer.addToEngine(engine).init()
        this.rectRenderer.addToEngine(engine).init()
        this.atmosphereRenderer.addToEngine(engine).init()
        this.orbitRenderer.addToEngine(engine).init()
        this.diskRenderer.addToEngine(engine).init()

        this.ensureHdrFramebuffer(gl)
        this.toneMapBloomShader = createToneMapBloomShaderProgram(gl)
        this.initToneMapQuad(gl)

        this.sphereRenderer.setHdrFramebuffer(this.hdrFramebuffer)
        this.sphereRenderer.setHdrTexture(this.hdrTexture)
        this.atmosphereRenderer.setHdrFramebuffer(this.hdrFramebuffer)
    }

    removeFromEngine() {
        this.sphereRenderer.removeFromEngine()
        this.rectRenderer.removeFromEngine()
        this.atmosphereRenderer.removeFromEngine()
        this.orbitRenderer.removeFromEngine()
        this.diskRenderer.removeFromEngine()

        const gl = this.engine?.getCanvas("webgl2")?.getContext("webgl2")
        if(gl) {
            if(this.toneMapBloomShader) gl.deleteProgram(this.toneMapBloomShader.program)
            if(this.hdrFramebuffer) gl.deleteFramebuffer(this.hdrFramebuffer)
            if(this.hdrTexture) gl.deleteTexture(this.hdrTexture)
            if(this.hdrDepthBuffer) gl.deleteRenderbuffer(this.hdrDepthBuffer)
            if(this.toneMapQuadBuffer) gl.deleteBuffer(this.toneMapQuadBuffer)
            if(this.toneMapQuadIndexBuffer) gl.deleteBuffer(this.toneMapQuadIndexBuffer)
            if(this.toneMapQuadVao) gl.deleteVertexArray(this.toneMapQuadVao)
        }

        this.engine = null
    }

    getRectRenderer(): WebGLRectRenderer {
        return this.rectRenderer
    }

    render() {
        const glCanvas = this.engine?.getCanvas("webgl2")
        const canvas = this.engine?.getCanvas("2d")
        if (!glCanvas || !canvas) return

        const gl = glCanvas.getContext("webgl2")!
        const ctx = canvas.getContext("2d")!

        if(glCanvas.width !== canvas.width || glCanvas.height !== canvas.height) {
            glCanvas.width = canvas.width
            glCanvas.height = canvas.height
            glCanvas.style.width = canvas.style.width
            glCanvas.style.height = canvas.style.height
        }

        // Ensure HDR framebuffer matches canvas size
        const hdrRecreated = this.ensureHdrFramebuffer(gl)

        // If HDR framebuffer was recreated, update renderer references
        if(hdrRecreated) {
            this.sphereRenderer.setHdrFramebuffer(this.hdrFramebuffer)
            this.sphereRenderer.setHdrTexture(this.hdrTexture)
            this.atmosphereRenderer.setHdrFramebuffer(this.hdrFramebuffer)
        }

        // Bloom is mandatory - always run extraction and blur
        // Settings come from debug manager
        const settings = this.engine?.getDebugManager()?.bloomSettings ?? { 
            brightness: 3.5, contrast: 2.2, iterations: 4, alpha: 1, 
            threshold: 0.22, thresholdStars: 0.06, knee: 0.1, sigma: 2.0, clamp: 10.0 
        }

        // Bind HDR framebuffer and clear
        gl.bindFramebuffer(gl.FRAMEBUFFER, this.hdrFramebuffer)
        gl.viewport(0, 0, gl.canvas.width, gl.canvas.height)
        gl.clearColor(0, 0, 0, 0)
        gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT)

        this.projectNodes()

        // Everything renders into the same HDR depth buffer so spheres
        // (drawn last) correctly occlude rects/orbits where they overlap,
        // matching the LDR draw order: orbit → rect → sphere → atmosphere.
        this.orbitRenderer.drawNodes()
        this.rectRenderer.drawNodes()
        this.sphereRenderer.drawNodes()
        this.atmosphereRenderer.drawNodes()
        this.diskRenderer.drawNodes()

        // Extract bloom from completed HDR scene (after all renderers)
        const bloomTexture = this.extractBloom(gl, settings)

        // Tone map pass (includes bloom composition)
        gl.bindFramebuffer(gl.FRAMEBUFFER, null)
        gl.viewport(0, 0, gl.canvas.width, gl.canvas.height)
        this.toneMapPass(gl, bloomTexture, { 
            bloomIntensity: settings.alpha, 
            exposure: 1.15 
        })

        const { cssHeight, cssWidth } = this.viewport.camera!

        ctx.drawImage(glCanvas, 0, 0, cssWidth, cssHeight)
    }

    private initToneMapQuad(gl: WebGL2RenderingContext): void {
        const vertices = new Float32Array([
            -1, -1, 0, 0,
            1, -1, 1, 0,
            -1, 1, 0, 1,
            1, 1, 1, 1,
        ])
        const indices = new Uint16Array([0, 1, 2, 2, 1, 3])

        const vertexBuffer = gl.createBuffer()
        if(!vertexBuffer) throw new Error("Failed to create tone map quad vertex buffer")
        gl.bindBuffer(gl.ARRAY_BUFFER, vertexBuffer)
        gl.bufferData(gl.ARRAY_BUFFER, vertices, gl.STATIC_DRAW)

        const indexBuffer = gl.createBuffer()
        if(!indexBuffer) throw new Error("Failed to create tone map quad index buffer")
        gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, indexBuffer)
        gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, indices, gl.STATIC_DRAW)

        this.toneMapQuadIndexCount = indices.length

        // Create and configure VAO
        const vao = gl.createVertexArray()
        if(!vao) throw new Error("Failed to create tone map quad VAO")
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

        this.toneMapQuadBuffer = vertexBuffer
        this.toneMapQuadIndexBuffer = indexBuffer
        this.toneMapQuadIndexCount = indices.length
        this.toneMapQuadVao = vao
    }

    private ensureHdrFramebuffer(gl: WebGL2RenderingContext): boolean {
        const width = gl.canvas.width
        const height = gl.canvas.height
        if(this.hdrFramebuffer && this.hdrWidth === width && this.hdrHeight === height) {
            return false
        }
        if(this.hdrFramebuffer) {
            gl.deleteFramebuffer(this.hdrFramebuffer)
            this.hdrFramebuffer = null
        }
        if(this.hdrTexture) {
            gl.deleteTexture(this.hdrTexture)
            this.hdrTexture = null
        }
        if(this.hdrDepthBuffer) {
            gl.deleteRenderbuffer(this.hdrDepthBuffer)
            this.hdrDepthBuffer = null
        }

        this.hdrFramebuffer = gl.createFramebuffer()!
        this.hdrTexture = gl.createTexture()!
        gl.bindTexture(gl.TEXTURE_2D, this.hdrTexture)
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, width, height, 0, gl.RGBA, gl.HALF_FLOAT, null)
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)

        this.hdrDepthBuffer = gl.createRenderbuffer()!
        gl.bindRenderbuffer(gl.RENDERBUFFER, this.hdrDepthBuffer)
        gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH_COMPONENT24, width, height)

        gl.bindFramebuffer(gl.FRAMEBUFFER, this.hdrFramebuffer)
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.hdrTexture, 0)
        gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, this.hdrDepthBuffer)

        const status = gl.checkFramebufferStatus(gl.FRAMEBUFFER)
        if(status !== gl.FRAMEBUFFER_COMPLETE) {
            throw new Error(`HDR framebuffer incomplete: ${status}`)
        }

        gl.bindFramebuffer(gl.FRAMEBUFFER, null)
        this.hdrWidth = width
        this.hdrHeight = height
        return true
    }

    private extractBloom(
        gl: WebGL2RenderingContext,
        settings: { threshold: number; knee: number; clamp: number; sigma: number; iterations: number }
    ): WebGLTexture | null {
        if(!this.sphereRenderer.bloomFramebuffer || !this.sphereRenderer.extractBloomShader || 
           !this.sphereRenderer.blurFramebufferA || !this.sphereRenderer.blurFramebufferB || 
           !this.sphereRenderer.blurShader || !this.sphereRenderer.bloomTexture || 
           !this.sphereRenderer.blurTextureA || !this.sphereRenderer.blurTextureB || !this.hdrTexture) {
            return null
        }

        const passes = Math.max(1, Math.round(settings.iterations))
        const bw = Math.min(this.sphereRenderer.bloomWidth || 0, Math.max(1, Math.floor(gl.canvas.width / 2)))
        const bh = Math.min(this.sphereRenderer.bloomHeight || 0, Math.max(1, Math.floor(gl.canvas.height / 2)))
        
        // Ensure bloom framebuffers match canvas size
        if(bw !== this.sphereRenderer.bloomWidth || bh !== this.sphereRenderer.bloomHeight) {
            this.sphereRenderer.createBloomFramebuffer(gl)
            this.sphereRenderer.createBlurFramebuffers(gl)
        }

        // Extract bright pixels from HDR buffer via fullscreen quad
        gl.bindFramebuffer(gl.FRAMEBUFFER, this.sphereRenderer.bloomFramebuffer)
        gl.viewport(0, 0, this.sphereRenderer.bloomWidth, this.sphereRenderer.bloomHeight)
        gl.clearColor(0, 0, 0, 1)
        gl.clear(gl.COLOR_BUFFER_BIT)

        gl.useProgram(this.sphereRenderer.extractBloomShader!.program)
        gl.uniform1f(this.sphereRenderer.extractBloomShader!.uniforms.bloomThreshold, settings.threshold)
        gl.uniform1f(this.sphereRenderer.extractBloomShader!.uniforms.bloomKnee, settings.knee)
        gl.uniform1f(this.sphereRenderer.extractBloomShader!.uniforms.bloomClamp, settings.clamp)
        gl.activeTexture(gl.TEXTURE0)
        gl.bindTexture(gl.TEXTURE_2D, this.hdrTexture)
        gl.uniform1i(this.sphereRenderer.extractBloomShader!.uniforms.texture, 0)

        // Bind VAO (contains vertex/index buffers and attribute config)
        gl.bindVertexArray(this.sphereRenderer.quadVao)

        gl.drawElements(gl.TRIANGLES, this.sphereRenderer.quadIndexCount, gl.UNSIGNED_SHORT, 0)

        // Unbind VAO
        gl.bindVertexArray(null)

        gl.bindFramebuffer(gl.FRAMEBUFFER, null)

        gl.bindFramebuffer(gl.FRAMEBUFFER, null)
        gl.viewport(0, 0, gl.canvas.width, gl.canvas.height)

        let readTexture = this.sphereRenderer.bloomTexture
        for(let i = 0; i < passes; i++) {
            this.sphereRenderer.renderBlurPass(gl, readTexture, this.sphereRenderer.blurFramebufferA, [1.0 / this.sphereRenderer.bloomWidth, 0.0], this.sphereRenderer.bloomWidth, this.sphereRenderer.bloomHeight, settings.sigma)
            this.sphereRenderer.renderBlurPass(gl, this.sphereRenderer.blurTextureA, this.sphereRenderer.blurFramebufferB, [0.0, 1.0 / this.sphereRenderer.bloomHeight], this.sphereRenderer.bloomWidth, this.sphereRenderer.bloomHeight, settings.sigma)
            readTexture = this.sphereRenderer.blurTextureB
        }

        return readTexture
    }

    private toneMapPass(gl: WebGL2RenderingContext, bloomTexture: WebGLTexture | null, settings: { bloomIntensity: number; exposure: number }): void {
        if(!this.toneMapBloomShader || !this.hdrTexture || !this.toneMapQuadBuffer || !this.toneMapQuadIndexBuffer) {
            return
        }

        // Save GL state
        const depthTestEnabled = gl.isEnabled(gl.DEPTH_TEST);
        const blendEnabled = gl.isEnabled(gl.BLEND);
        const depthMaskEnabled = gl.getParameter(gl.DEPTH_WRITEMASK);
        const currentProgram = gl.getParameter(gl.CURRENT_PROGRAM);
        const currentFBO = gl.getParameter(gl.FRAMEBUFFER_BINDING);
        const currentViewport = gl.getParameter(gl.VIEWPORT);
        const activeTexture = gl.getParameter(gl.ACTIVE_TEXTURE);
        
        // Save texture bindings for both units
        gl.activeTexture(gl.TEXTURE0);
        const texture0Binding = gl.getParameter(gl.TEXTURE_BINDING_2D);
        gl.activeTexture(gl.TEXTURE1);
        const texture1Binding = gl.getParameter(gl.TEXTURE_BINDING_2D);

        gl.bindFramebuffer(gl.FRAMEBUFFER, null)
        gl.viewport(0, 0, gl.canvas.width, gl.canvas.height)
        gl.disable(gl.DEPTH_TEST)
        gl.disable(gl.BLEND)
        gl.depthMask(false)

        gl.useProgram(this.toneMapBloomShader.program)
        gl.uniform1i(this.toneMapBloomShader.uniforms.hdrTexture, 0)
        gl.uniform1i(this.toneMapBloomShader.uniforms.bloomTexture, 1)
        gl.uniform1f(this.toneMapBloomShader.uniforms.exposure, settings.exposure)
        gl.uniform1f(this.toneMapBloomShader.uniforms.bloomIntensity, settings.bloomIntensity)

        gl.activeTexture(gl.TEXTURE0)
        gl.bindTexture(gl.TEXTURE_2D, this.hdrTexture)
        gl.activeTexture(gl.TEXTURE1)
        gl.bindTexture(gl.TEXTURE_2D, bloomTexture ?? this.hdrTexture)

        // Tone-mapped quad must not write depth
        // Bind VAO (contains vertex/index buffers and attribute config)
        gl.bindVertexArray(this.toneMapQuadVao)

        gl.drawElements(gl.TRIANGLES, this.toneMapQuadIndexCount, gl.UNSIGNED_SHORT, 0)

        // Unbind VAO
        gl.bindVertexArray(null)

        // Restore GL state
        gl.depthMask(depthMaskEnabled);
        if (depthTestEnabled) gl.enable(gl.DEPTH_TEST); else gl.disable(gl.DEPTH_TEST);
        if (blendEnabled) gl.enable(gl.BLEND); else gl.disable(gl.BLEND);
        gl.useProgram(currentProgram);
        gl.bindFramebuffer(gl.FRAMEBUFFER, currentFBO);
        gl.viewport(currentViewport[0], currentViewport[1], currentViewport[2], currentViewport[3]);
        
        // Restore texture bindings for both units
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, texture0Binding);
        gl.activeTexture(gl.TEXTURE1);
        gl.bindTexture(gl.TEXTURE_2D, texture1Binding);
        gl.activeTexture(activeTexture);
    }

    projectNodes() {
        this.sphereRenderer.projectNodes()
        this.rectRenderer.projectNodes()
        this.atmosphereRenderer.projectNodes()
        this.orbitRenderer.projectNodes()
        this.diskRenderer.projectNodes()
    }
}
