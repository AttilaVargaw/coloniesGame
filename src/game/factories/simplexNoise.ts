import { makeNoise3D } from "fast-simplex-noise"
import { mulberry32 } from "@engine/systems/viewportSystem/mulberry32"

export interface Perm {
    noise3D: (x: number, y: number, z: number) => number
    seed: number
    next: () => number
}

export function buildPerm(seed: number): Perm {
    const noise3D = makeNoise3D(mulberry32(seed))
    return {
        noise3D,
        seed,
        next: () => noise3D(Math.random(), Math.random(), Math.random()),
    }
}

export function perlin3d(x: number, y: number, z: number, perm: ReturnType<typeof buildPerm>): number {
    return perm.noise3D(x, y, z)
}

export function fbm3d(x: number, y: number, z: number, perm: ReturnType<typeof buildPerm>, octaves = 6): number {
    let value = 0
    let amplitude = 1
    let frequency = 1
    let maxValue = 0
    for(let i = 0; i < octaves; i++) {
        value += perm.noise3D(x * frequency, y * frequency, z * frequency) * amplitude
        maxValue += amplitude
        amplitude *= 0.5
        frequency *= 2
    }
    return value / maxValue
}

export function sampleFbm3d(x: number, y: number, z: number, perm: ReturnType<typeof buildPerm>, warp = 0.35, octaves = 5): number {
    const qx = fbm3d(x + 1.7, y + 9.2, z + 2.3, perm, octaves)
    const qy = fbm3d(x + 8.3, y + 2.8, z + 7.1, perm, octaves)
    return fbm3d(x + warp * qx, y + warp * qy, z + warp * 0.3 * (qx + qy), perm, octaves)
}

export function seedFrom(base: string, archetype: string, extra?: string): number {
    let h = 0
    for(let i = 0; i < base.length; i++) {
        h = ((h << 5) - h + base.charCodeAt(i)) | 0
    }
    for(let i = 0; i < archetype.length; i++) {
        h = ((h << 5) - h + archetype.charCodeAt(i)) | 0
    }
    if(extra) {
        for(let i = 0; i < extra.length; i++) {
            h = ((h << 5) - h + extra.charCodeAt(i)) | 0
        }
    }
    return Math.abs(h) || 1
}