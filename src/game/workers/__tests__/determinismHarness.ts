import { IndustrySystem } from "../../systems/industrySystem";
import { IndustryComponent } from "@game/components/industryComponent";
import { World } from "@engine/core/world";
import { FakeIndustryWorkerPool, createMockEntity, IndustryTestRecorder } from "../../systems/__tests__/helpers";
import { compareStateHashes, extractDivergentFields, computeDetailedStateHash } from "../tickStateHash";

export interface DeterminismRunResult {
    entityId: string;
    tick: number;
    hash: string;
    json: string;
}

export interface DeterminismComparison {
    tick: number;
    entityId: string;
    match: boolean;
    hashA: string;
    hashB: string;
    divergentFields: string[];
    jsonA: string;
    jsonB: string;
}

export interface DeterminismReport {
    runName: string;
    totalTicks: number;
    totalEntities: number;
    comparisons: DeterminismComparison[];
    allMatch: boolean;
    firstDivergence: DeterminismComparison | null;
}

export class DeterminismHarness {
    private systemA: IndustrySystem;
    private systemB: IndustrySystem;
    private worldA: World;
    private worldB: World;
    private fakePoolA: FakeIndustryWorkerPool;
    private fakePoolB: FakeIndustryWorkerPool;
    private recorderA: IndustryTestRecorder;
    private recorderB: IndustryTestRecorder;

    private resultsA: Map<string, DeterminismRunResult[]> = new Map();
    private resultsB: Map<string, DeterminismRunResult[]> = new Map();

    constructor() {
        this.systemA = new IndustrySystem();
        this.systemB = new IndustrySystem();
        this.worldA = new World();
        this.worldB = new World();
        this.fakePoolA = new FakeIndustryWorkerPool();
        this.fakePoolB = new FakeIndustryWorkerPool();
        this.recorderA = new IndustryTestRecorder();
        this.recorderB = new IndustryTestRecorder();
        
        this.fakePoolA.setAutoComplete(false);
        this.fakePoolA.setImmediateMode(false);
        this.fakePoolB.setAutoComplete(false);
        this.fakePoolB.setImmediateMode(false);
    }

    setup() {
        // System A - Diagnostics OFF
        (this.systemA as any).workerPool = {
            start: vi.fn(),
            tick: vi.fn((industries: any[]) => this.fakePoolA.tick(industries)),
            terminate: vi.fn(),
        };
        this.fakePoolA.setCallbacks({
            onOutcomes: (outcomes) => {
                this.recorderA.recordComplete("batch", outcomes);
                this.systemA.handleWorkerOutcomes(outcomes);
            },
            onError: (message) => console.error("Industry worker pool A error:", message),
        });
        this.systemA.addToEngine(this.worldA);

        // System B - Diagnostics ON
        (this.systemB as any).workerPool = {
            start: vi.fn(),
            tick: vi.fn((industries: any[]) => this.fakePoolB.tick(industries)),
            terminate: vi.fn(),
        };
        this.fakePoolB.setCallbacks({
            onOutcomes: (outcomes) => {
                this.recorderB.recordComplete("batch", outcomes);
                this.systemB.handleWorkerOutcomes(outcomes);
            },
            onError: (message) => console.error("Industry worker pool B error:", message),
        })
        this.systemB.addToEngine(this.worldB);
    }

    addColony(entityId: string, industry: IndustryComponent) {
        const entityA = createMockEntity(entityId, industry);
        const entityB = createMockEntity(entityId, industry);
        this.worldA.addEntity(entityA);
        this.worldB.addEntity(entityB);
    }

    advanceDay(count: number = 1) {
        for (let i = 0; i < count; i++) {
            // Advance System A
            this.systemA.onDayPassed();
            // Complete System A's jobs immediately
            this.completeJobsForSystem(this.fakePoolA);
            
            // Advance System B
            this.systemB.onDayPassed();
            // Complete System B's jobs immediately
            this.completeJobsForSystem(this.fakePoolB);
        }
    }

    private completeJobsForSystem(fakePool: FakeIndustryWorkerPool) {
        // Complete all pending batches, including any recursively scheduled during callbacks
        while (true) {
            const batchIds = fakePool.getPendingBatchIds();
            if (batchIds.length === 0) break;
            for (const batchId of batchIds) {
                fakePool.completeBatch(batchId);
            }
        }
    }

    completeJobsForTick(_tick: number) {
        // Deprecated - jobs are now completed immediately in advanceDay
    }

    collectHashes(system: IndustrySystem, results: Map<string, DeterminismRunResult[]>, tick: number) {
        for (const node of (system as any).nodes) {
            const entity = node.entity;
            const entityId = entity.id;
            const industry = node.industry;
            
            const latestTick = (system as any).latestAppliedTick.get(entityId);
            if (latestTick === tick) {
                const committedState = (system as any).extractCommittedState(entity, industry);
                const { hash, json } = computeDetailedStateHash(committedState);
                
                if (!results.has(entityId)) {
                    results.set(entityId, []);
                }
                results.get(entityId)!.push({
                    entityId,
                    tick,
                    hash,
                    json,
                });
            }
        }
    }

    runSimulation(ticks: number, entityIds: string[]): DeterminismReport {
        const comparisons: DeterminismComparison[] = [];
        let allMatch = true;
        let firstDivergence: DeterminismComparison | null = null;

        for (let tick = 1; tick <= ticks; tick++) {
            // Advance System A and collect its hashes
            this.systemA.onDayPassed();
            this.completeJobsForSystem(this.fakePoolA);
            this.collectHashes(this.systemA, this.resultsA, tick);

            // Advance System B and collect its hashes
            this.systemB.onDayPassed();
            this.completeJobsForSystem(this.fakePoolB);
            this.collectHashes(this.systemB, this.resultsB, tick);

            // Compare hashes for each entity
            for (const entityId of entityIds) {
                const resultsA = this.resultsA.get(entityId);
                const resultsB = this.resultsB.get(entityId);
                
                if (resultsA && resultsB) {
                    const resultA = resultsA.find(r => r.tick === tick);
                    const resultB = resultsB.find(r => r.tick === tick);
                    
                    if (resultA && resultB) {
                        const match = compareStateHashes(resultA.hash, resultB.hash);
                        const divergentFields = match ? [] : extractDivergentFields(resultA.json, resultB.json);
                        
                        const comparison: DeterminismComparison = {
                            tick,
                            entityId,
                            match,
                            hashA: resultA.hash,
                            hashB: resultB.hash,
                            divergentFields,
                            jsonA: resultA.json,
                            jsonB: resultB.json,
                        };
                        
                        comparisons.push(comparison);
                        
                        if (!match && allMatch) {
                            allMatch = false;
                            firstDivergence = comparison;
                        }
                    }
                }
            }
        }

        return {
            runName: `determinism-test-${Date.now()}`,
            totalTicks: ticks,
            totalEntities: entityIds.length,
            comparisons,
            allMatch,
            firstDivergence,
        };
    }

    cleanup() {
        this.systemA.removeFromEngine();
        this.systemB.removeFromEngine();
        this.fakePoolA.clear();
        this.fakePoolB.clear();
    }
}

export function createDeterminismHarness(): DeterminismHarness {
    return new DeterminismHarness();
}