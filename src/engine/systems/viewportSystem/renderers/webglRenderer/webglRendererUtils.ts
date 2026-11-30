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

export function resetInstancedAttrib(gl: WebGL2RenderingContext, loc: number): void {
    if(loc >= 0) {
        gl.disableVertexAttribArray(loc)
        gl.vertexAttribDivisor(loc, 0)
    }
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
        if(uniform) gl.uniform1i(uniform, unit)
    }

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

            newCapacity = byteLength
        } else if(byteLength > 0) {
            // Buffer has enough capacity - always use bufferData for reliability
            // (bufferSubData can fail with INVALID_OPERATION if buffer was created differently)
            gl.bufferData(gl.ARRAY_BUFFER, batch, gl.STREAM_DRAW)
            // Verify the buffer was allocated to at least the requested size
            const allocatedSize = gl.getBufferParameter(gl.ARRAY_BUFFER, gl.BUFFER_SIZE)
            if(allocatedSize < byteLength) {
                throw new Error(`Buffer upload failed: requested ${byteLength} bytes, got ${allocatedSize}`)
            }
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
