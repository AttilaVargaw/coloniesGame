export function setupInstancedAttrib(
    gl: WebGL2RenderingContext,
    loc: number,
    size: number,
    offset: number,
    stride: number
): void {
    if(loc < 0) return
    gl.enableVertexAttribArray(loc)
    gl.vertexAttribPointer(loc, size, gl.FLOAT, false, stride, offset)
    gl.vertexAttribDivisor(loc, 1)
}

export function bindPageTexture(
    gl: WebGL2RenderingContext,
    textures: WebGLTexture[],
    page: number,
    unit: number,
    uniform: WebGLUniformLocation | null,
    lastPage: number
): number {
    // Validate page index; fall back to page 0 for out-of-range values
    const effectivePage =
        Number.isInteger(page) && page >= 0 && page < textures.length
            ? page
            : 0

    const texture = textures[effectivePage]
    if(!texture) throw new Error("No fallback texture available")

    if(effectivePage !== lastPage) {
        gl.activeTexture(gl.TEXTURE0 + unit)
        gl.bindTexture(gl.TEXTURE_2D, texture)
    }

    // Sampler uniform belongs to the active shader program; update even if page didn't change
    // (e.g., after shader switch)
    if(uniform) gl.uniform1i(uniform, unit)

    return effectivePage
}

export function growFloatPool(
    pool: Float32Array | null,
    needed: number,
    minCapacity: number,
    maxCapacity?: number
): Float32Array {
    validateGrowFloatPoolParams(needed, minCapacity, maxCapacity)

    if(pool && pool.length >= needed) return pool
    const currentLength = pool?.length ?? 0
    const targetSize = Math.max(needed, currentLength * 2, minCapacity)
    const newSize = maxCapacity === undefined ? targetSize : Math.min(targetSize, maxCapacity)
    const newPool = new Float32Array(newSize)
    if(pool) newPool.set(pool)
    return newPool
}

function validateGrowFloatPoolParams(needed: number, minCapacity: number, maxCapacity?: number): void {
    if(!Number.isFinite(needed) || needed < 0 || !Number.isSafeInteger(needed)) {
        throw new Error(`Invalid needed size: ${needed}`)
    }
    if(!Number.isFinite(minCapacity) || minCapacity < 0 || !Number.isSafeInteger(minCapacity)) {
        throw new Error(`Invalid minCapacity: ${minCapacity}`)
    }
    if(maxCapacity !== undefined && (!Number.isFinite(maxCapacity) || maxCapacity < 0 || !Number.isSafeInteger(maxCapacity))) {
        throw new Error(`Invalid maxCapacity: ${maxCapacity}`)
    }
    if(maxCapacity !== undefined && minCapacity > maxCapacity) {
        throw new Error(`minCapacity (${minCapacity}) exceeds maxCapacity (${maxCapacity})`)
    }
    if(maxCapacity !== undefined && needed > maxCapacity) {
        throw new Error(`Requested size ${needed} exceeds maximum capacity ${maxCapacity}`)
    }
}

export function uploadInstanceBatch(
    gl: WebGL2RenderingContext,
    buffer: WebGLBuffer | null,
    batch: Float32Array,
    capacity: number
): { buffer: WebGLBuffer; capacity: number } {
    if(!Number.isSafeInteger(capacity) || capacity < 0) {
        throw new Error(`Invalid buffer capacity: ${capacity}`)
    }

    const byteLength = batch.byteLength
    let newCapacity = capacity

    let buf = buffer
    const created = !buf

    if(!buf) {
        buf = gl.createBuffer()
        if(!buf) throw new Error("Failed to create instance buffer")
    }

    const previousArrayBuffer = gl.getParameter(gl.ARRAY_BUFFER_BINDING)

    try {
        gl.bindBuffer(gl.ARRAY_BUFFER, buf)

        if(byteLength > newCapacity) {
            // Need to allocate/grow - upload data and allocate in one call
            gl.bufferData(gl.ARRAY_BUFFER, batch, gl.STREAM_DRAW)
            // Verify the buffer was allocated to at least the requested size
            const allocatedSize = gl.getBufferParameter(gl.ARRAY_BUFFER, gl.BUFFER_SIZE)
            if(allocatedSize < byteLength) {
                throw new Error(`Buffer allocation failed: requested ${byteLength} bytes, got ${allocatedSize}`)
            }

            newCapacity = allocatedSize
        } else if(byteLength > 0) {
            // Buffer has enough capacity - use bufferSubData to preserve allocation
            gl.bufferSubData(gl.ARRAY_BUFFER, 0, batch)
        }

        return { buffer: buf, capacity: newCapacity }
    } catch(error) {
        if(created) gl.deleteBuffer(buf)
        throw error
    } finally {
        gl.bindBuffer(gl.ARRAY_BUFFER, previousArrayBuffer)
    }
}

export function groupInstancesByPage<K>(
    instances: Array<{ page: K; depth: number; offset: number }>
): Map<K, Array<{ depth: number; offset: number }>> {
    const groups = new Map<K, Array<{ depth: number; offset: number }>>()
    for(const inst of instances) {
        let group = groups.get(inst.page)
        if(!group) {
            group = []
            groups.set(inst.page, group)
        }
        group.push({ depth: inst.depth, offset: inst.offset })
    }
    for(const group of groups.values()) {
        group.sort((a, b) => b.depth - a.depth)
    }
    return groups
}

// Persistent mapped instance buffer for zero-copy CPU→GPU uploads
// Uses MAP_PERSISTENT_BIT | MAP_COHERENT_BIT | MAP_WRITE_BIT when available
// Falls back to bufferData/bufferSubData when persistent mapping isn't supported
export class PersistentInstanceBuffer {
    private buffer: WebGLBuffer | null = null
    private mappedView: Float32Array | null = null
    private capacity: number = 0
    private gl: WebGL2RenderingContext | null = null
    private usePersistentMapping: boolean = false

    // WebGL2 buffer mapping constants (not in TS types)
    private static readonly MAP_WRITE_BIT = 0x0002
    private static readonly MAP_PERSISTENT_BIT = 0x0040
    private static readonly MAP_COHERENT_BIT = 0x0080

    constructor(gl: WebGL2RenderingContext, initialCapacityBytes: number) {
        this.gl = gl
        this.checkPersistentMappingSupport()
        this.ensureCapacity(initialCapacityBytes)
    }

    private checkPersistentMappingSupport(): void {
        const gl = this.gl!
        // Check if persistent mapping is supported
        this.usePersistentMapping = typeof (gl as any).mapBufferRange === 'function' && 
                                   typeof (gl as any).unmapBuffer === 'function' &&
                                   typeof (gl as any).MAP_PERSISTENT_BIT === 'number' &&
                                   typeof (gl as any).MAP_COHERENT_BIT === 'number' &&
                                   typeof (gl as any).MAP_WRITE_BIT === 'number'
        
        if(!this.usePersistentMapping) {
            console.warn("[PersistentInstanceBuffer] Persistent mapping not supported, falling back to bufferData/bufferSubData")
        }
    }

    private ensureCapacity(requiredBytes: number): void {
        const gl = this.gl!
        const align = 256 // WebGL2 buffer alignment requirement
        const alignedBytes = Math.ceil(requiredBytes / align) * align

        if(this.buffer && this.capacity >= alignedBytes) return

        // Create new buffer
        const newBuffer = gl.createBuffer()
        if(!newBuffer) throw new Error("Failed to create instance buffer")

        gl.bindBuffer(gl.ARRAY_BUFFER, newBuffer)
        gl.bufferData(gl.ARRAY_BUFFER, alignedBytes, gl.DYNAMIC_DRAW)

        if(this.usePersistentMapping) {
            // Map persistently with COHERENT flag (no manual flush needed)
            const mapFlags = 
                (gl as any).MAP_WRITE_BIT | 
                (gl as any).MAP_PERSISTENT_BIT | 
                (gl as any).MAP_COHERENT_BIT
            const mappedPtr = (gl as any).mapBufferRange(gl.ARRAY_BUFFER, 0, alignedBytes, mapFlags)
            if(!mappedPtr) {
                gl.deleteBuffer(newBuffer)
                throw new Error("Failed to map persistent instance buffer")
            }
            this.mappedView = new Float32Array(mappedPtr)
        } else {
            // No persistent mapping - will use bufferSubData for uploads
            this.mappedView = null
        }

        // Cleanup old buffer
        if(this.buffer) {
            if(this.mappedView && this.usePersistentMapping) {
                (gl as any).unmapBuffer(gl.ARRAY_BUFFER)
            }
            gl.deleteBuffer(this.buffer)
        }

        this.buffer = newBuffer
        this.capacity = alignedBytes

        gl.bindBuffer(gl.ARRAY_BUFFER, null)
    }

    // Write data directly to mapped memory (zero-copy) or queue for bufferSubData
    write(data: Float32Array, offsetBytes: number = 0): void {
        const requiredBytes = offsetBytes + data.byteLength
        if(requiredBytes > this.capacity) {
            this.ensureCapacity(requiredBytes)
        }
        
        if(this.usePersistentMapping) {
            if(!this.mappedView) throw new Error("Buffer not mapped")
            const view = new Uint8Array(this.mappedView!.buffer)
            view.set(new Uint8Array(data.buffer), offsetBytes)
        } else {
            // Fallback: store data for later upload via bufferSubData
            if(!this._pendingUploads) this._pendingUploads = []
            this._pendingUploads.push({ data, offsetBytes })
        }
    }

    private _pendingUploads: Array<{ data: Float32Array; offsetBytes: number }> | null = null

    // Flush pending uploads (call before draw)
    // Flush pending uploads (call before draw)
    flush(gl: WebGL2RenderingContext): void {
        if(!this.usePersistentMapping && this._pendingUploads && this._pendingUploads.length > 0) {
            // Ensure buffer is large enough for all pending uploads
            let maxRequired = 0
            for(const upload of this._pendingUploads) {
                const required = upload.offsetBytes + upload.data.byteLength
                if(required > maxRequired) maxRequired = required
            }
            if(maxRequired > this.capacity) {
                this.ensureCapacity(maxRequired)
            }
            
            gl.bindBuffer(gl.ARRAY_BUFFER, this.buffer)
            for(const upload of this._pendingUploads) {
                gl.bufferSubData(gl.ARRAY_BUFFER, upload.offsetBytes, upload.data)
            }
            this._pendingUploads = []
            gl.bindBuffer(gl.ARRAY_BUFFER, null)
        }
    }

    // Get the WebGL buffer for binding
    getBuffer(): WebGLBuffer {
        if(!this.buffer) throw new Error("Buffer not initialized")
        return this.buffer
    }

    // Get current capacity in bytes
    getCapacity(): number {
        return this.capacity
    }

    // Explicitly grow if needed
    grow(requiredBytes: number): void {
        this.ensureCapacity(requiredBytes)
    }

    // Cleanup
    destroy(): void {
        if(this.gl && this.buffer) {
            if(this.mappedView && this.usePersistentMapping) {
                (this.gl as any).unmapBuffer(this.gl.ARRAY_BUFFER)
                this.mappedView = null
            }
            this.gl.deleteBuffer(this.buffer)
            this.buffer = null
            this.capacity = 0
        }
    }
}
