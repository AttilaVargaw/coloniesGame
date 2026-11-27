export const TOLERANCE = {
    ABS: 1e-6,
    REL: 1e-9,
    KEPLER: 1e-6,
    KEPLER_TIGHT: 1e-10,
    FLOAT_EPSILON: 1e-9,
} as const;

export function nearlyEqual(
    actual: number,
    expected: number,
    absTol: number = TOLERANCE.ABS,
    relTol: number = TOLERANCE.REL
): boolean {
    if (!Number.isFinite(actual) || !Number.isFinite(expected)) {
        return false;
    }
    if (!Number.isFinite(absTol) || absTol < 0) {
        return false;
    }
    if (!Number.isFinite(relTol) || relTol < 0) {
        return false;
    }
    const tolerance = Math.max(absTol, relTol * Math.max(1, Math.abs(actual), Math.abs(expected)));
    return Math.abs(actual - expected) <= tolerance;
}

export function tol(maxAbs: number = TOLERANCE.ABS, relTol: number = TOLERANCE.REL): number {
    return Math.max(maxAbs, relTol * Math.max(1, Math.abs(maxAbs)));
}

export function tolOf(value: number, absTol: number = TOLERANCE.ABS, relTol: number = TOLERANCE.REL): number {
    return Math.max(absTol, relTol * Math.max(1, Math.abs(value)));
}

export function isFiniteAndNonNegative(value: number, absTol: number = TOLERANCE.ABS): boolean {
    return Number.isFinite(value) && value >= -absTol;
}