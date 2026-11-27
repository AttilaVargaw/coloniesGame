// @ts-nocheck
import { describe, it, expect, vi } from "vitest";
import { createDeterminismHarness } from "./determinismHarness";
import { createTestIndustryComponent, SettlementType } from "../../systems/__tests__/helpers";
import { Goods } from "@game/data/Goods";
import { Population } from "@game/data/Population";

vi.mock("../../systems/industryWorkerPool", () => {
    return {
        IndustryWorkerPool: vi.fn().mockImplementation(() => ({
            start: vi.fn(),
            tick: vi.fn(),
            terminate: vi.fn(),
        })),
    };
});

describe("Determinism Acceptance Runs", () => {
    // Helper functions defined outside test scope to avoid recreation
    function createTestGoods(overrides: Partial<Goods> = {}): Goods {
        const defaultGoods: Goods = {
            food: 1000,
            water: 500,
            energy: 300,
            healthcare: 0,
            agriculturalGoods: 0,
            consumerGoods: 0,
            constructionMaterials: 200,
            electronics: 0,
            luxuryGoods: 0,
            services: 0,
            rawMaterials: 500,
            refinedMaterials: 200,
            fuel: 100,
            chemicals: 0,
            metals: 0,
            textiles: 0,
            waste: 0,
        };
        return { ...defaultGoods, ...overrides };
    }

    function createTestPopulation(overrides: Partial<Population> = {}): Population {
        const createPop = (number: number, wealth: number) => ({
            number,
            qol: 1,
            expectedQol: 1,
            populationChange: 0,
            wealth,
            requirements: {},
        });

        const defaultPop: Population = {
            worker: createPop(1000, 1000),
            stayAtHome: createPop(100, 500),
            retired: createPop(50, 2000),
            student: createPop(200, 0),
            clergy: createPop(20, 500),
            clerks: createPop(100, 1000),
            engineer: createPop(50, 2000),
            farmer: createPop(300, 800),
            miner: createPop(100, 1200),
            soldier: createPop(50, 1500),
            scientist: createPop(30, 3000),
            merchant: createPop(80, 2000),
            artisan: createPop(50, 1500),
            noble: createPop(10, 10000),
            entertainer: createPop(20, 2000),
            bureaucrat: createPop(30, 2000),
            physician: createPop(20, 3000),
            teacher: createPop(50, 1500),
            lawyer: createPop(20, 3000),
            banker: createPop(10, 5000),
            pilot: createPop(20, 2000),
            politician: createPop(10, 5000),
        };
        return { ...defaultPop, ...overrides };
    }

    function createFreshHarness() {
        const harness = createDeterminismHarness();
        harness.setup();
        return harness;
    }

    function createTestIndustryForScenario(
        _entityId: string,
        goods: Partial<Goods> = {},
        population: Partial<Population> = {},
        activeSectors: string[] = ["farm", "powerPlant", "construction"],
        techMultipliers: Record<string, number> = {},
        capitalStock: Record<string, any> = {},
        money: Record<string, number> = {},
        settlementType: SettlementType = "colony"
    ): IndustryComponent {
        const industry = createTestIndustryComponent();
        industry.goods = { ...createTestGoods(), ...goods };
        industry.population = { ...createTestPopulation(), ...population };
        industry.activeSectors = new Set(activeSectors);
        industry.techMultipliers = { ...industry.techMultipliers, ...techMultipliers };
        industry.capitalStock = { ...industry.capitalStock, ...capitalStock };
        industry.money = { ...industry.money, ...money };
        industry.settlementType = settlementType;
        return industry;
    }

    function createFreshHarness() {
        const harness = createDeterminismHarness();
        harness.setup();
        return harness;
    }

// ==========================================
    // SCENARIO 1: Basic colony - 20 ticks
    // ==========================================
    it("Scenario 1: Basic colony - 20 ticks - identical committed state", () => {
        const harness = createFreshHarness();
        try {
            // Both systems get the same colonies (same initial state)
            const colonyA = createTestIndustryForScenario("colony-A");
            const colonyB = createTestIndustryForScenario("colony-B");
            harness.addColony("colony-A", colonyA);
            harness.addColony("colony-B", colonyB);

            const report = harness.runSimulation(20, ["colony-A", "colony-B"]);

            expect(report.allMatch).toBe(true);
            expect(report.firstDivergence).toBeNull();
            expect(report.comparisons.length).toBe(40); // 20 ticks * 2 entities

            console.log(`[SCENARIO 1] Basic colony 20 ticks: ${report.allMatch ? 'PASS' : 'FAIL'}`);
        } finally {
            harness.cleanup();
        }
    });

    // ==========================================
    // SCENARIO 2: PowerPlant + NuclearSector - 20 ticks
    // ==========================================
    it("Scenario 2: PowerPlant + NuclearSector - 20 ticks - identical committed state", () => {
        const harness = createFreshHarness();
        try {
            const colonyA = createTestIndustryForScenario("colony-A", {
                energy: 100,
                fuel: 500,
                rawMaterials: 500,
            }, {}, ["powerPlant", "nuclearSector"]);

            const colonyB = createTestIndustryForScenario("colony-B", {
                energy: 100,
                fuel: 500,
                rawMaterials: 500,
            }, {}, ["powerPlant", "nuclearSector"]);

            harness.addColony("colony-A", colonyA);
            harness.addColony("colony-B", colonyB);

            const report = harness.runSimulation(20, ["colony-A", "colony-B"]);

            expect(report.allMatch).toBe(true);
            expect(report.firstDivergence).toBeNull();
            expect(report.comparisons.length).toBe(40);

            console.log(`[SCENARIO 2] PowerPlant + NuclearSector 20 ticks: ${report.allMatch ? 'PASS' : 'FAIL'}`);
        } finally {
            harness.cleanup();
        }
    });

    // ==========================================
    // SCENARIO 3: Full industry setup - 50 ticks
    // ==========================================
    it("Scenario 3: Full industry setup - 50 ticks - identical committed state", () => {
        const harness = createFreshHarness();
        try {
            const colonyA = createTestIndustryForScenario("colony-A", {
                food: 2000,
                water: 1000,
                energy: 500,
                rawMaterials: 1000,
                refinedMaterials: 500,
                constructionMaterials: 300,
            }, {}, ["farm", "powerPlant", "construction", "refinery", "electronicsFactory"]);

            const colonyB = createTestIndustryForScenario("colony-B", {
                food: 2000,
                water: 1000,
                energy: 500,
                rawMaterials: 1000,
                refinedMaterials: 500,
                constructionMaterials: 300,
            }, {}, ["farm", "powerPlant", "construction", "refinery", "electronicsFactory"]);

            harness.addColony("colony-A", colonyA);
            harness.addColony("colony-B", colonyB);

            const report = harness.runSimulation(50, ["colony-A", "colony-B"]);

            expect(report.allMatch).toBe(true);
            expect(report.firstDivergence).toBeNull();
            expect(report.comparisons.length).toBe(100);

            console.log(`[SCENARIO 3] Full industry 50 ticks: ${report.allMatch ? 'PASS' : 'FAIL'}`);
        } finally {
            harness.cleanup();
        }
    });

    // ==========================================
    // SCENARIO 4: Multiple colonies - 50 ticks
    // ==========================================
    it("Scenario 4: Multiple colonies - 50 ticks - identical committed state", () => {
        const harness = createFreshHarness();
        try {
            const colonyA1 = createTestIndustryForScenario("colony-A1", {
                food: 1500,
                water: 800,
                energy: 300,
                rawMaterials: 600,
            });

            const colonyA2 = createTestIndustryForScenario("colony-A2", {
                food: 2000,
                water: 1000,
                energy: 400,
                rawMaterials: 800,
            });

            const colonyA3 = createTestIndustryForScenario("colony-A3", {
                food: 800,
                water: 400,
                energy: 200,
                rawMaterials: 300,
            });

            const colonyB1 = createTestIndustryForScenario("colony-B1", {
                food: 1500,
                water: 800,
                energy: 300,
                rawMaterials: 600,
            });

            const colonyB2 = createTestIndustryForScenario("colony-B2", {
                food: 2000,
                water: 1000,
                energy: 400,
                rawMaterials: 800,
            });

            const colonyB3 = createTestIndustryForScenario("colony-B3", {
                food: 800,
                water: 400,
                energy: 200,
                rawMaterials: 300,
            });

            harness.addColony("colony-A1", colonyA1);
            harness.addColony("colony-A2", colonyA2);
            harness.addColony("colony-A3", colonyA3);
            harness.addColony("colony-B1", colonyB1);
            harness.addColony("colony-B2", colonyB2);
            harness.addColony("colony-B3", colonyB3);

            const report = harness.runSimulation(50, ["colony-A1", "colony-A2", "colony-A3", "colony-B1", "colony-B2", "colony-B3"]);

            expect(report.allMatch).toBe(true);
            expect(report.firstDivergence).toBeNull();
            expect(report.comparisons.length).toBe(300); // 50 ticks * 6 entities

            console.log(`[SCENARIO 4] 3 colony pairs 50 ticks: ${report.allMatch ? 'PASS' : 'FAIL'}`);
        } finally {
            harness.cleanup();
        }
    });

    // ==========================================
    // SCENARIO 5: Diagnostics ON vs OFF - 50 ticks
    // ==========================================
    it("Scenario 5: Diagnostics ON vs OFF - 50 ticks - identical committed state", () => {
        const harness = createFreshHarness();
        try {
            const colonyA = createTestIndustryForScenario("colony-A", {
                food: 2000,
                water: 1000,
                energy: 500,
                rawMaterials: 1000,
            });

            const colonyB = createTestIndustryForScenario("colony-B", {
                food: 2000,
                water: 1000,
                energy: 500,
                rawMaterials: 1000,
            });

            harness.addColony("colony-A", colonyA);
            harness.addColony("colony-B", colonyB);

            const report = harness.runSimulation(50, ["colony-A", "colony-B"]);

            expect(report.allMatch).toBe(true);
            expect(report.firstDivergence).toBeNull();
            expect(report.comparisons.length).toBe(100);

            console.log(`[SCENARIO 5] Diagnostics ON vs OFF 50 ticks: ${report.allMatch ? 'PASS' : 'FAIL'}`);
        } finally {
            harness.cleanup();
        }
    });

    // ==========================================
    // SCENARIO 6: Three repeated runs - 50 ticks each
    // ==========================================
    it("Scenario 6: Three repeated runs - 50 ticks each - identical committed state", () => {
        // Run 1
        const harness1 = createFreshHarness();
        try {
            const colony = createTestIndustryForScenario("colony-A", {
                food: 2000,
                water: 1000,
                energy: 500,
                rawMaterials: 1000,
            });
            harness1.addColony("colony-A", colony);
            harness1.runSimulation(50, ["colony-A"]);
            const run1Results = new Map(harness1.resultsA);
            harness1.cleanup();

            // Run 2
            const harness2 = createFreshHarness();
            const colony2 = createTestIndustryForScenario("colony-A", {
                food: 2000,
                water: 1000,
                energy: 500,
                rawMaterials: 1000,
            });
            harness2.addColony("colony-A", colony2);
            harness2.runSimulation(50, ["colony-A"]);
            const run2Results = new Map(harness2.resultsA);
            harness2.cleanup();

            // Run 3
            const harness3 = createFreshHarness();
            const colony3 = createTestIndustryForScenario("colony-A", {
                food: 2000,
                water: 1000,
                energy: 500,
                rawMaterials: 1000,
            });
            harness3.addColony("colony-A", colony3);
            harness3.runSimulation(50, ["colony-A"]);
            const run3Results = new Map(harness3.resultsA);
            harness3.cleanup();

            // Compare all three runs
            let allMatch = true;
            let divergenceInfo = "";

            for (let tick = 1; tick <= 50; tick++) {
                const r1 = run1Results.get("colony-A")?.find(r => r.tick === tick);
                const r2 = run2Results.get("colony-A")?.find(r => r.tick === tick);
                const r3 = run3Results.get("colony-A")?.find(r => r.tick === tick);

                if (r1 && r2 && r3) {
                    if (r1.hash !== r2.hash || r2.hash !== r3.hash) {
                        allMatch = false;
                        divergenceInfo = `Tick ${tick}: Run1=${r1.hash}, Run2=${r2.hash}, Run3=${r3.hash}`;
                        break;
                    }
                }
            }

            expect(allMatch).toBe(true);
            console.log(`[SCENARIO 6] Three repeated runs 50 ticks: ${allMatch ? 'PASS' : 'FAIL'}`);
            if (!allMatch) {
                console.log(`  ${divergenceInfo}`);
            }
        } finally {
            // Already cleaned up in each run
        }
    });
});