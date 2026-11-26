// @ts-nocheck
import { describe, it, expect } from "vitest";
import { computeTickStateHash, computeDetailedStateHash, compareStateHashes, extractDivergentFields, normalizeValue } from "../tickStateHash";

describe("tickStateHash", () => {
    describe("normalizeValue", () => {
        it("handles primitives", () => {
            expect(normalizeValue(null)).toBeNull();
            expect(normalizeValue(undefined)).toBeUndefined();
            expect(normalizeValue(42)).toBe(42);
            expect(normalizeValue("hello")).toBe("hello");
            expect(normalizeValue(true)).toBe(true);
        });

        it("normalizes numbers", () => {
            expect(normalizeValue(0)).toBe(0);
            expect(normalizeValue(-0)).toBe(0);
            expect(normalizeValue(1.000000000001)).toBe(1);
            expect(normalizeValue(1.0000000000001)).toBe(1); // toPrecision(12) rounds to 1
        });

        it("handles non-finite numbers", () => {
            expect(normalizeValue(NaN)).toBe("NaN");
            expect(normalizeValue(Infinity)).toBe("Infinity");
            expect(normalizeValue(-Infinity)).toBe("-Infinity");
        });

        it("sorts object keys", () => {
            const input = { z: 1, a: 2, m: 3 };
            const normalized = normalizeValue(input);
            expect(Object.keys(normalized)).toEqual(['a', 'm', 'z']);
        });

        it("preserves array order (does not sort arrays)", () => {
            const input = [3, 1, 2];
            const normalized = normalizeValue(input);
            expect(normalized).toEqual([3, 1, 2]);
        });

        it("sorts Map entries by key", () => {
            const map = new Map([['z', 1], ['a', 2]]);
            const normalized = normalizeValue(map);
            expect(normalized.__type).toBe('Map');
            expect(normalized.entries[0][0]).toBe('a');
            expect(normalized.entries[1][0]).toBe('z');
        });

        it("sorts Set values", () => {
            const set = new Set([3, 1, 2]);
            const normalized = normalizeValue(set);
            expect(normalized.__type).toBe('Set');
            expect(normalized.values).toEqual([1, 2, 3]);
        });

        it("handles nested objects", () => {
            const input = { a: { z: 1, a: 2 }, b: [3, 1, 2] };
            const normalized = normalizeValue(input);
            expect(Object.keys(normalized)).toEqual(['a', 'b']);
            expect(Object.keys(normalized.a)).toEqual(['a', 'z']);
            expect(normalized.b).toEqual([3, 1, 2]);
        });
    });

    describe("computeTickStateHash", () => {
        it("produces identical hashes for identical states", () => {
            const state1 = { goods: { food: 100, water: 50 }, population: { worker: 100 } };
            const state2 = { goods: { food: 100, water: 50 }, population: { worker: 100 } };
            expect(computeTickStateHash(state1)).toBe(computeTickStateHash(state2));
        });

        it("produces different hashes for different states", () => {
            const state1 = { goods: { food: 100 } };
            const state2 = { goods: { food: 200 } };
            expect(computeTickStateHash(state1)).not.toBe(computeTickStateHash(state2));
        });

        it("ignores key order", () => {
            const state1 = { a: 1, b: 2 };
            const state2 = { b: 2, a: 1 };
            expect(computeTickStateHash(state1)).toBe(computeTickStateHash(state2));
        });

        it("handles Maps deterministically", () => {
            const state1 = { map: new Map([['a', 1], ['b', 2]]) };
            const state2 = { map: new Map([['b', 2], ['a', 1]]) };
            expect(computeTickStateHash(state1)).toBe(computeTickStateHash(state2));
        });

        it("handles Sets deterministically", () => {
            const state1 = { set: new Set([1, 2, 3]) };
            const state2 = { set: new Set([3, 1, 2]) };
            expect(computeTickStateHash(state1)).toBe(computeTickStateHash(state2));
        });

        it("normalizes non-finite numbers", () => {
            const state1 = { value: Infinity };
            const state2 = { value: Infinity };
            expect(computeTickStateHash(state1)).toBe(computeTickStateHash(state2));
        });

        it("treats NaN as equal", () => {
            const state1 = { value: NaN };
            const state2 = { value: NaN };
            expect(computeTickStateHash(state1)).toBe(computeTickStateHash(state2));
        });

        it("handles nested objects with key order", () => {
            const state1 = { outer: { inner: { z: 1, a: 2 } } };
            const state2 = { outer: { inner: { a: 2, z: 1 } } };
            expect(computeTickStateHash(state1)).toBe(computeTickStateHash(state2));
        });
    });

    describe("compareStateHashes", () => {
        it("returns true for equal hashes", () => {
            expect(compareStateHashes('abc', 'abc')).toBe(true);
        });

        it("returns false for different hashes", () => {
            expect(compareStateHashes('abc', 'def')).toBe(false);
        });
    });

    describe("extractDivergentFields", () => {
        it("finds divergent fields in objects", () => {
            const jsonA = JSON.stringify({ a: 1, b: { c: 2 } });
            const jsonB = JSON.stringify({ a: 1, b: { c: 3 } });
            const divergent = extractDivergentFields(jsonA, jsonB);
            expect(divergent).toContain('b.c');
        });

        it("finds divergent fields in arrays", () => {
            const jsonA = JSON.stringify({ arr: [1, 2, 3] });
            const jsonB = JSON.stringify({ arr: [1, 2, 4] });
            const divergent = extractDivergentFields(jsonA, jsonB);
            expect(divergent).toContain('arr[2]');
        });

        it("detects missing fields", () => {
            const jsonA = JSON.stringify({ a: 1, b: 2 });
            const jsonB = JSON.stringify({ a: 1 });
            const divergent = extractDivergentFields(jsonA, jsonB);
            expect(divergent).toContain('b');
        });

        it("detects type differences", () => {
            const jsonA = JSON.stringify({ a: 1 });
            const jsonB = JSON.stringify({ a: "1" });
            const divergent = extractDivergentFields(jsonA, jsonB);
            expect(divergent).toContain('a');
        });
    });

    describe("computeDetailedStateHash", () => {
        it("returns both hash and JSON", () => {
            const state = { a: 1, b: 2 };
            const result = computeDetailedStateHash(state);
            expect(result.hash).toBeDefined();
            expect(result.json).toBeDefined();
            expect(typeof result.hash).toBe('string');
            expect(typeof result.json).toBe('string');
        });

        it("JSON is normalized", () => {
            const state = { z: 1, a: 2 };
            const result = computeDetailedStateHash(state);
            const parsed = JSON.parse(result.json);
            expect(Object.keys(parsed)).toEqual(['a', 'z']);
        });
    });
});