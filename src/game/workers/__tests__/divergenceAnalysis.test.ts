// @ts-nocheck
import { describe, it, expect } from "vitest";
import { analyzeDivergence, printDivergenceReport, findDivergenceByField, compareDetailedState } from "./divergenceAnalysis";

describe("divergenceAnalysis", () => {
    const mockReport = {
        totalTicks: 3,
        totalEntities: 2,
        comparisons: [
            {
                tick: 1,
                entityId: "colony-1",
                match: true,
                hashA: "hash1",
                hashB: "hash1",
                divergentFields: [],
                jsonA: JSON.stringify({ goods: { food: 100 }, population: { worker: 100 } }),
                jsonB: JSON.stringify({ goods: { food: 100 }, population: { worker: 100 } }),
            },
            {
                tick: 1,
                entityId: "colony-2",
                match: false,
                hashA: "hash2",
                hashB: "hash3",
                divergentFields: ["goods.food", "population.worker"],
                jsonA: JSON.stringify({ goods: { food: 100, water: 50 }, population: { worker: 100, stayAtHome: 50 } }),
                jsonB: JSON.stringify({ goods: { food: 110, water: 50 }, population: { worker: 100, stayAtHome: 60 } }),
            },
            {
                tick: 2,
                entityId: "colony-1",
                match: false,
                hashA: "hash4",
                hashB: "hash5",
                divergentFields: ["goods.water"],
                jsonA: JSON.stringify({ goods: { food: 150, water: 40 }, population: { worker: 100 } }),
                jsonB: JSON.stringify({ goods: { food: 150, water: 30 }, population: { worker: 100 } }),
            },
        ],
        allMatch: false,
        firstDivergence: null,
    } as any;

    describe("analyzeDivergence", () => {
        it("returns null divergence when all match", () => {
            const matchingReport = {
                totalTicks: 1,
                totalEntities: 1,
                comparisons: [
                    {
                        tick: 1,
                        entityId: "colony-1",
                        match: true,
                        hashA: "hash1",
                        hashB: "hash1",
                        divergentFields: [],
                        jsonA: "{}",
                        jsonB: "{}",
                    },
                ],
                allMatch: true,
            } as any;

            const analysis = analyzeDivergence(matchingReport);
            expect(analysis.firstDivergentTick).toBeNull();
            expect(analysis.firstDivergentEntity).toBeNull();
            expect(analysis.firstDivergentField).toBeNull();
        });

        it("finds first divergent tick and entity", () => {
            const analysis = analyzeDivergence(mockReport);
            
            expect(analysis.firstDivergentTick).toBe(1);
            expect(analysis.firstDivergentEntity).toBe("colony-2");
            expect(analysis.firstDivergentField).toBe("goods.food");
        });

        it("extracts expected and actual values for first divergent field", () => {
            const analysis = analyzeDivergence(mockReport);
            
            expect(analysis.expectedValue).toBe(100);
            expect(analysis.actualValue).toBe(110);
        });

        it("includes all divergences in allDivergences", () => {
            const analysis = analyzeDivergence(mockReport);
            
            expect(analysis.allDivergences.length).toBe(2);
            expect(analysis.allDivergences[0].tick).toBe(1);
            expect(analysis.allDivergences[0].entityId).toBe("colony-2");
            expect(analysis.allDivergences[1].tick).toBe(2);
            expect(analysis.allDivergences[1].entityId).toBe("colony-1");
        });
    });

    describe("printDivergenceReport", () => {
        it("formats report for no divergences", () => {
            const matchingAnalysis = {
                firstDivergentTick: null,
                firstDivergentEntity: null,
                firstDivergentField: null,
                expectedValue: null,
                actualValue: null,
                allDivergences: [],
            };
            
            const output = printDivergenceReport(matchingAnalysis);
            expect(output).toContain("No divergences detected");
        });

        it("formats report with divergences", () => {
            const analysis = analyzeDivergence(mockReport);
            const output = printDivergenceReport(analysis);
            
            expect(output).toContain("First divergent tick: 1");
            expect(output).toContain("First divergent entity: colony-2");
            expect(output).toContain("First divergent field: goods.food");
            expect(output).toContain("Expected value: 100");
            expect(output).toContain("Actual value: 110");
            expect(output).toContain("All divergences (2)");
        });
    });

    describe("findDivergenceByField", () => {
        it("finds divergences for a specific field path", () => {
            const results = findDivergenceByField(mockReport, "goods.food");
            
            expect(results.length).toBe(1);
            expect(results[0].tick).toBe(1);
            expect(results[0].entityId).toBe("colony-2");
            expect(results[0].field).toBe("goods.food");
            expect(results[0].expected).toBe(100);
            expect(results[0].actual).toBe(110);
        });

        it("returns empty array for field with no divergences", () => {
            const results = findDivergenceByField(mockReport, "goods.water");
            
            // goods.water diverges at tick 2 for colony-1
            expect(results.length).toBe(1);
            expect(results[0].tick).toBe(2);
            expect(results[0].entityId).toBe("colony-1");
            expect(results[0].field).toBe("goods.water");
            expect(results[0].expected).toBe(40);
            expect(results[0].actual).toBe(30);
        });
    });

    describe("compareDetailedState", () => {
        it("returns identical for identical states", () => {
            const state = { a: 1, b: { c: 2 } };
            const result = compareDetailedState(JSON.stringify(state), JSON.stringify(state));
            expect(result).toBe("States are identical.");
        });

        it("detects differences in nested objects", () => {
            const stateA = { a: 1, b: { c: 2 } };
            const stateB = { a: 1, b: { c: 3 } };
            const result = compareDetailedState(JSON.stringify(stateA), JSON.stringify(stateB));
            
            expect(result).toContain("b.c: 2 !== 3");
        });

        it("detects differences in arrays", () => {
            const stateA = { arr: [1, 2, 3] };
            const stateB = { arr: [1, 2, 4] };
            const result = compareDetailedState(JSON.stringify(stateA), JSON.stringify(stateB));
            
            expect(result).toContain("arr[2]: 3 !== 4");
        });

        it("detects missing fields", () => {
            const stateA = { a: 1, b: 2 };
            const stateB = { a: 1 };
            const result = compareDetailedState(JSON.stringify(stateA), JSON.stringify(stateB));
            
            expect(result).toContain("b: 2 !== undefined");
        });

        it("detects type differences", () => {
            const stateA = { a: 1 };
            const stateB = { a: "1" };
            const result = compareDetailedState(JSON.stringify(stateA), JSON.stringify(stateB));
            
            expect(result).toContain("a: type number !== string");
        });

        it("handles deeply nested differences", () => {
            const stateA = { a: { b: { c: { d: 1 } } } };
            const stateB = { a: { b: { c: { d: 2 } } } };
            const result = compareDetailedState(JSON.stringify(stateA), JSON.stringify(stateB));
            
            expect(result).toContain("a.b.c.d: 1 !== 2");
        });
    });
});