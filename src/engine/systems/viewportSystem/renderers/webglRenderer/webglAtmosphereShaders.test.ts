import { describe, it, expect, beforeAll, vi } from "vitest"
import { AtmosphereComponent } from "@/engine/components/atmosphereComponent"
import { createAtmosphereShaderProgram } from "@/engine/systems/viewportSystem/renderers/webglRenderer/webglAtmosphereShaders"

// Minimal WebGL2 mock for Node.js environment
class MockWebGL2RenderingContext {
    canvas = { width: 800, height: 600 }
    VERTEX_SHADER = 0x8B31
    FRAGMENT_SHADER = 0x8B30
    COMPILE_STATUS = 0x8B81
    LINK_STATUS = 0x8B82
    VALIDATE_STATUS = 0x8B83
    FLOAT = 0x1406
    FLOAT_VEC2 = 0x8B50
    FLOAT_VEC3 = 0x8B51
    FLOAT_VEC4 = 0x8B52
    INT = 0x1404
    BOOL = 0x8B56
    FLOAT_MAT2 = 0x8B5A
    FLOAT_MAT3 = 0x8B5B
    FLOAT_MAT4 = 0x8B5C
    SAMPLER_2D = 0x8B5E
    ARRAY_BUFFER = 0x8892
    ELEMENT_ARRAY_BUFFER = 0x8893
    STATIC_DRAW = 0x88E4
    DYNAMIC_DRAW = 0x88E8
    FRAMEBUFFER = 0x8D40
    RENDERBUFFER = 0x8D41
    RGBA = 0x1908
    RGB = 0x1907
    RGBA8 = 0x8058
    RGBA16F = 0x881A
    DEPTH_COMPONENT = 0x1902
    DEPTH_COMPONENT24 = 0x81A6
    COLOR_ATTACHMENT0 = 0x8CE0
    DEPTH_ATTACHMENT = 0x8D00
    FRAMEBUFFER_COMPLETE = 0x8CD5
    TEXTURE_2D = 0x0DE1
    TEXTURE_MIN_FILTER = 0x2801
    TEXTURE_MAG_FILTER = 0x2800
    TEXTURE_WRAP_S = 0x2802
    TEXTURE_WRAP_T = 0x2803
    CLAMP_TO_EDGE = 0x812F
    LINEAR = 0x2601
    NEAREST = 0x2600
    UNSIGNED_BYTE = 0x1401
    HALF_FLOAT = 0x140B
    DEPTH_TEST = 0x0B71
    BLEND = 0x0BE2
    SRC_ALPHA = 0x0302
    ONE_MINUS_SRC_ALPHA = 0x0303
    ONE = 1
    DEPTH_WRITEMASK = 0x0B72
    CURRENT_PROGRAM = 0x8B8D
    FRAMEBUFFER_BINDING = 0x8CA6
    ACTIVE_TEXTURE = 0x84E0
    TEXTURE_BINDING_2D = 0x8069

    private shaders = new Map<number, { source: string; type: number; compiled: boolean }>()
    private programs = new Map<number, { vert: number; frag: number; linked: boolean }>()
    private nextShaderId = 1
    private nextProgramId = 1
    private currentProgram: number | null = null
    private framebuffer: any = null
    private _viewport = [0, 0, 800, 600]
    private activeTexture = 0
    private textureBinding = null
    private attribLocations = new Map<string, number>()
    private uniformLocations = new Map<string, any>()

    createShader(_type: number): any {
        const id = this.nextShaderId++
        this.shaders.set(id, { source: "", type: _type, compiled: false })
        return id
    }

    shaderSource(_shader: number, source: string): void {
        const s = this.shaders.get(_shader)
        if (s) s.source = source
    }

    compileShader(_shader: number): void {
        const s = this.shaders.get(_shader)
        if (s) {
            s.compiled = true
        }
    }

    getShaderParameter(_shader: number, _pname: number): boolean {
        const s = this.shaders.get(_shader)
        if (_pname === this.COMPILE_STATUS) {
            return s?.compiled ?? false
        }
        return false
    }

    getShaderInfoLog(_shader: number): string {
        return ""
    }

    createProgram(): number {
        const id = this.nextProgramId++
        this.programs.set(id, { vert: 0, frag: 0, linked: false })
        return id
    }

    attachShader(program: number, shader: number): void {
        const p = this.programs.get(program)
        const s = this.shaders.get(shader)
        if (p && s) {
            if (s.type === this.VERTEX_SHADER) p.vert = shader
            else if (s.type === this.FRAGMENT_SHADER) p.frag = shader
        }
    }

    linkProgram(_program: number): void {
        const p = this.programs.get(_program)
        if (p && p.vert && p.frag) {
            p.linked = true
        }
    }

    getProgramParameter(_program: number, pname: number): boolean {
        const p = this.programs.get(_program)
        if (pname === this.LINK_STATUS) {
            return p?.linked ?? false
        }
        if (pname === this.VALIDATE_STATUS) {
            return p?.linked ?? false
        }
        return false
    }

    getProgramInfoLog(_program: number): string {
        return ""
    }

    deleteShader(_shader: number): void {
        this.shaders.delete(_shader)
    }

    deleteProgram(_program: number): void {
        this.programs.delete(_program)
    }

    getAttribLocation(_program: number, name: string): number {
        const key = `${_program}:${name}`
        if (!this.attribLocations.has(key)) {
            this.attribLocations.set(key, this.attribLocations.size)
        }
        return this.attribLocations.get(key)!
    }

    getUniformLocation(_program: number, name: string): any {
        const key = `${_program}:${name}`
        if (!this.uniformLocations.has(key)) {
            this.uniformLocations.set(key, { location: key })
        }
        return this.uniformLocations.get(key)!
    }

    useProgram(program: number | null): void {
        this.currentProgram = program
    }

    bindFramebuffer(_target: number, framebuffer: any): void {
        this.framebuffer = framebuffer
    }

    framebufferTexture2D(_target: number, _attachment: number, _textarget: number, _texture: any, _level: number): void {
    }

    checkFramebufferStatus(_target: number): number {
        return this.FRAMEBUFFER_COMPLETE
    }

    viewport(_x: number, _y: number, _width: number, _height: number): void {
    }

    clearColor(_r: number, _g: number, _b: number, _a: number): void {}
    clear(_mask: number): void {}

    enable(_cap: number): void {}
    disable(_cap: number): void {}
    blendFunc(_sfactor: number, _dfactor: number): void {}
    depthMask(_flag: boolean): void {}
    depthFunc(_func: number): void {}
    clearDepth(_depth: number): void {}

    createBuffer(): any {
        return {}
    }
    bindBuffer(_target: number, _buffer: any): void {}
    bufferData(_target: number, _data: any, _usage: number): void {}

    createTexture(): any {
        return {}
    }
    bindTexture(_target: number, _texture: any): void {}
    texImage2D(_target: number, _level: number, _internalformat: number, _width: number, _height: number, _border: number, _format: number, _type: number, _pixels: any): void {}
    texParameteri(_target: number, _pname: number, _param: number): void {}

    createFramebuffer(): any {
        return {}
    }
    deleteFramebuffer(_framebuffer: any): void {}
    deleteTexture(_texture: any): void {}
    deleteBuffer(_buffer: any): void {}

    getParameter(pname: number): any {
        if (pname === this.CURRENT_PROGRAM) return this.currentProgram
        if (pname === this.FRAMEBUFFER_BINDING) return this.framebuffer
        if (pname === this.ACTIVE_TEXTURE) return this.activeTexture
        if (pname === this.TEXTURE_BINDING_2D) return this.textureBinding
        if (pname === 0x0BA2) return this._viewport // VIEWPORT constant
        return null
    }

    validateProgram(_program: number): void {}

    uniform1f(_location: any, _v: number): void {}
    uniform1i(_location: any, _v: number): void {}
    uniform3f(_location: any, _v0: number, _v1: number, _v2: number): void {}
    uniformMatrix4fv(_location: any, _transpose: boolean, _value: any): void {}
}

beforeAll(() => {
    vi.stubGlobal("document", {
        createElement: () => ({ width: 800, height: 600, getContext: () => new MockWebGL2RenderingContext() }),
        body: { style: {} },
    } as unknown as Document)
    vi.stubGlobal("window", {
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
    } as unknown as Window)
})

describe("AtmosphereComponent", () => {
    it("creates with default values", () => {
        const comp = new AtmosphereComponent()
        expect(comp.thickness).toBe(0)
        expect(comp.skyColor).toBe("#ffffff")
        expect(comp.rayleigh).toBe(1.0)
        expect(comp.scaleHeight).toBe(0.0)
        expect(comp.mieStrength).toBe(0.02)
        expect(comp.mieAnisotropy).toBe(0.76)
        expect(comp.multipleScatterStrength).toBe(0.03)
        expect(comp.limbBrightening).toBe(1.0)
        expect(comp.enabled).toBe(true)
    })

    it("creates with custom values", () => {
        const comp = new AtmosphereComponent({
            thickness: 100,
            skyColor: "#ff0000",
            rayleigh: 2.0,
            scaleHeight: 10,
            mieStrength: 0.05,
            mieAnisotropy: 0.8,
            multipleScatterStrength: 0.05,
            limbBrightening: 0.5,
            enabled: false,
        })
        expect(comp.thickness).toBe(100)
        expect(comp.skyColor).toBe("#ff0000")
        expect(comp.rayleigh).toBe(2.0)
        expect(comp.scaleHeight).toBe(10)
        expect(comp.mieStrength).toBe(0.05)
        expect(comp.mieAnisotropy).toBe(0.8)
        expect(comp.multipleScatterStrength).toBe(0.05)
        expect(comp.limbBrightening).toBe(0.5)
        expect(comp.enabled).toBe(false)
    })

    it("uses defaults for partial options", () => {
        const comp = new AtmosphereComponent({ thickness: 50, rayleigh: 1.5 })
        expect(comp.thickness).toBe(50)
        expect(comp.rayleigh).toBe(1.5)
        expect(comp.skyColor).toBe("#ffffff")
        expect(comp.mieStrength).toBe(0.02)
    })
})

describe("AtmosphereShaderProgram", () => {
    it("compiles without errors", () => {
        const gl = new MockWebGL2RenderingContext() as unknown as WebGL2RenderingContext
        expect(() => createAtmosphereShaderProgram(gl)).not.toThrow()
    })

    it("has required attributes", () => {
        const gl = new MockWebGL2RenderingContext() as unknown as WebGL2RenderingContext
        const program = createAtmosphereShaderProgram(gl)
        
        expect(program.attribs.position).toBeDefined()
        expect(program.attribs.normal).toBeDefined()
        expect(program.attribs.instanceModel).toBeDefined()
        expect(program.attribs.instanceNormalMatrix).toBeDefined()
        expect(program.attribs.instanceLightDir).toBeDefined()
        expect(program.attribs.instanceLightColor).toBeDefined()
        expect(program.attribs.instanceAtmosParams).toBeDefined()
        expect(program.attribs.instanceSkyColor).toBeDefined()
        expect(program.attribs.instanceMieParams).toBeDefined()
        expect(program.attribs.instancePlanetCenter).toBeDefined()
    })

    it("has required uniforms", () => {
        const gl = new MockWebGL2RenderingContext() as unknown as WebGL2RenderingContext
        const program = createAtmosphereShaderProgram(gl)
        
        expect(program.uniforms.view).toBeDefined()
        expect(program.uniforms.projection).toBeDefined()
        expect(program.uniforms.cameraPosition).toBeDefined()
        expect(program.uniforms.qualityLevel).toBeDefined()
    })
})