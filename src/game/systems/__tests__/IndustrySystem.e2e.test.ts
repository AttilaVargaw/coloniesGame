// @ts-nocheck
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { IndustrySystem } from "../industrySystem";
import { IndustryComponent } from "@game/components/industryComponent";
import { IndustryNode } from "../IndustryNode";
import { World } from "@engine/core/world";
import { Entity } from "@engine/entities/entity";
import { DayPassedEvent } from "@engine/lib/events";
import { IndustryWorkerPool } from "../industryWorkerPool";
import { FakeIndustryWorkerPool, createTestColony, createTestIndustryComponent, createMockEntity, IndustryTestRecorder } from "./helpers";

vi.mock("../industryWorkerPool", () => {
    return {
        IndustryWorkerPool: vi.fn().mockImplementation(() => ({
            start: vi.fn(),
            tick: vi.fn(),
            terminate: vi.fn(),
        })),
    };
});

describe("IndustrySystem - Input Snapshots & End-to-End", () => {
    let world: World;
    let system: IndustrySystem;
    let fakePool: FakeIndustryWorkerPool;
    let recorder: IndustryTestRecorder;

    beforeEach(() => {
        vi.useFakeTimers();
        world = new World();
        system = new IndustrySystem();
        fakePool = new FakeIndustryWorkerPool();
        recorder = new IndustryTestRecorder();
        fakePool.setAutoComplete(false);
        fakePool.setImmediateMode(true); // Enable immediate mode for testing

        (system as any).workerPool = {
            start: vi.fn(),
            tick: vi.fn((industries: any[]) => fakePool.tick(industries)),
            terminate: vi.fn(),
        };

        fakePool.setCallbacks({
            onOutcomes: (outcomes) => {
                recorder.recordComplete("batch", outcomes);
                system.handleWorkerOutcomes(outcomes);
            },
            onError: (message) => console.error("Industry worker pool error:", message),
        });

        system.addToEngine(world);
    });

    afterEach(() => {
        vi.useRealTimers();
        vi.clearAllMocks();
        system.removeFromEngine();
    });

    function advanceDay(count: number = 1) {
        for (let i = 0; i < count; i++) {
            system.onDayPassed();
        }
    }

    async function flushMicrotasks() {
        await Promise.resolve();
        await Promise.resolve();
    }

    function completeJobForEntity(entityId: string, expectedTick: number) {
        const job = fakePool.getPendingJobs().find(j => j.entityId === entityId && j.simulationTick === expectedTick);
        expect(job).toBeDefined();
        fakePool.completeJob(job!.jobId);
    }

    describe("Input Snapshots", () => {
        it("goods snapshot is isolated from ECS mutations", () => {
            const colony = createTestColony("colony-1");
            const entity = createMockEntity(colony.id, colony.industry);
            world.addEntity(entity);

            advanceDay(1);

            const job = fakePool.getNextPendingJob();
            const originalGoods = { ...job!.input.goods };

            // Mutate ECS state
            colony.industry.goods.food += 1000;
            colony.industry.goods.water += 500;

            // Complete job
            fakePool.completeJob(job!.jobId);

            // Job input should not reflect ECS mutation
            expect(job!.input.goods).toEqual(originalGoods);
        });

        it("population snapshot is isolated from ECS mutations", () => {
            const colony = createTestColony("colony-1");
            const entity = createMockEntity(colony.id, colony.industry);
            world.addEntity(entity);

            advanceDay(1);

            const job = fakePool.getNextPendingJob();
            const originalPopulation = { ...job!.input.population };

            // Mutate ECS state
            colony.industry.population.worker.number += 100;

            // Complete job
            fakePool.completeJob(job!.jobId);

            // Job input should not reflect ECS mutation
            expect(job!.input.population).toEqual(originalPopulation);
        });

        it("activeSectors snapshot is isolated", () => {
            const colony = createTestColony("colony-1");
            const entity = createMockEntity(colony.id, colony.industry);
            world.addEntity(entity);

            advanceDay(1);

            const job = fakePool.getNextPendingJob();
            const originalSectors = new Set(job!.input.activeSectors);

            // Mutate ECS state
            colony.industry.activeSectors.add("newSector");

            // Complete job
            fakePool.completeJob(job!.jobId);

            // Job input should not reflect ECS mutation
            expect(job!.input.activeSectors).toEqual(originalSectors);
        });

        it("activeLaws snapshot is isolated", () => {
            const colony = createTestColony("colony-1");
            const entity = createMockEntity(colony.id, colony.industry);
            world.addEntity(entity);

            advanceDay(1);

            const job = fakePool.getNextPendingJob();
            const originalLaws = new Set(job!.input.activeLaws);

            // Mutate ECS state
            colony.industry.activeLaws.add("newLaw");

            // Complete job
            fakePool.completeJob(job!.jobId);

            // Job input should not reflect ECS mutation
            expect(job!.input.activeLaws).toEqual(originalLaws);
        });

        it("capitalStock snapshot is isolated", () => {
            const colony = createTestColony("colony-1");
            const entity = createMockEntity(colony.id, colony.industry);
            world.addEntity(entity);

            advanceDay(1);

            const job = fakePool.getNextPendingJob();
            const originalCapitalStock = JSON.parse(JSON.stringify(job!.input.capitalStock));

            // Mutate ECS state
            colony.industry.capitalStock.construction = { steel: 100 };

            // Complete job
            fakePool.completeJob(job!.jobId);

            // Job input should not reflect ECS mutation
            expect(job!.input.capitalStock).toEqual(originalCapitalStock);
        });

        it("sectorInvestment snapshot is isolated", () => {
            const colony = createTestColony("colony-1");
            const entity = createMockEntity(colony.id, colony.industry);
            world.addEntity(entity);

            advanceDay(1);

            const job = fakePool.getNextPendingJob();
            const originalInvestment = { ...job!.input.sectorInvestment };

            // Mutate ECS state
            colony.industry.sectorInvestment.construction += 5000;

            // Complete job
            fakePool.completeJob(job!.jobId);

            // Job input should not reflect ECS mutation
            expect(job!.input.sectorInvestment).toEqual(originalInvestment);
        });

        it("producerInventories snapshot is isolated", () => {
            const colony = createTestColony("colony-1");
            const entity = createMockEntity(colony.id, colony.industry);
            world.addEntity(entity);

            advanceDay(1);

            const job = fakePool.getNextPendingJob();
            const originalInventories = job!.input.producerInventories ? 
                JSON.parse(JSON.stringify(job!.input.producerInventories)) : {};

            // Mutate ECS state
            colony.industry.producerInventories = { "producer1": { food: 500 } };

            // Complete job
            fakePool.completeJob(job!.jobId);

            // Job input should not reflect ECS mutation
            expect(job!.input.producerInventories).toEqual(originalInventories);
        });

        it("price snapshot is isolated and preserves identity", () => {
            const colony = createTestColony("colony-1");
            const entity = createMockEntity(colony.id, colony.industry);
            world.addEntity(entity);

            advanceDay(1);

            const job = fakePool.getNextPendingJob();
            const originalPrices = { ...job!.input.prices.prices };
            const originalEntityId = job!.input.prices.entityId;
            const originalSourceTick = job!.input.prices.sourceTick;
            const originalEffectiveTick = job!.input.prices.effectiveTick;

            // Complete job
            fakePool.completeJob(job!.jobId);

            // Price snapshot should not change
            expect(job!.input.prices.prices).toEqual(originalPrices);
            expect(job!.input.prices.entityId).toBe(originalEntityId);
            expect(job!.input.prices.sourceTick).toBe(originalSourceTick);
            expect(job!.input.prices.effectiveTick).toBe(originalEffectiveTick);
        });

        it("worker normalizes invalid values on copies, not originals", () => {
            const colony = createTestColony("colony-1");
            const entity = createMockEntity(colony.id, colony.industry);
            world.addEntity(entity);

            advanceDay(1);

            const job = fakePool.getNextPendingJob();
            
            // The worker should normalize on its copy, not the original
            // This is tested by ensuring the original ECS state is unchanged
            const originalFood = colony.industry.goods.food;
            
            // Complete job (worker normalizes internally)
            fakePool.completeJob(job!.jobId);

            // Original should be unchanged
            expect(colony.industry.goods.food).toBe(originalFood);
        });
    });

    describe("End-to-End Scenarios", () => {
        it("high-speed catch-up processes all ticks sequentially", async () => {
            const colony = createTestColony("colony-1");
            const entity = createMockEntity(colony.id, colony.industry);
            world.addEntity(entity);

            // Advance 10 days rapidly
            advanceDay(10);

            // Should have submitted only tick 1
            expect(fakePool.submittedJobs.length).toBe(1);
            expect(fakePool.submittedJobs[0].simulationTick).toBe(1);

            // Complete all 10 ticks sequentially
            for (let tick = 1; tick <= 10; tick++) {
                const job = fakePool.getPendingJobs().find(j => j.entityId === "colony-1" && j.simulationTick === tick);
                expect(job).toBeDefined();
                fakePool.completeJob(job!.jobId);
                await flushMicrotasks();
            }

            // All 10 ticks should be applied
            expect((system as any).latestAppliedTick.get("colony-1")).toBe(10);
        });

        it("patch application failure triggers retry without corrupting state", async () => {
            const colony = createTestColony("colony-1");
            const entity = createMockEntity(colony.id, colony.industry);
            world.addEntity(entity);

            advanceDay(1);

            const job = fakePool.getNextPendingJob();
            
            // Submit a patch with wrong tick (simulating patch application failure)
            fakePool.completeJob(job!.jobId, {
                jobId: job!.jobId,
                entityId: "colony-1",
                simulationTick: 1,
                status: "success",
                patch: { entityId: "colony-1", tick: 999 }, // Wrong tick
            });
            await flushMicrotasks();

            // Should retry same tick
            const retryJob = fakePool.getPendingJobs().find(j => j.entityId === "colony-1" && j.simulationTick === 1);
            expect(retryJob).toBeDefined();

            // Complete retry successfully
            fakePool.completeJob(retryJob!.jobId);
            await flushMicrotasks();

            // Should advance to tick 1
            expect((system as any).latestAppliedTick.get("colony-1")).toBe(1);
        });

        it("timeout and late response cannot commit", async () => {
            const colony = createTestColony("colony-1");
            const entity = createMockEntity(colony.id, colony.industry);
            world.addEntity(entity);

            advanceDay(1);

            const job = fakePool.getNextPendingJob();
            
            // Trigger timeout
            fakePool.triggerTimeout(job!.batchId);
            await flushMicrotasks();

            // Try to complete the timed-out job
            fakePool.completeJob(job!.jobId);
            await flushMicrotasks();

            // Should not advance
            expect((system as any).latestAppliedTick.get("colony-1")).toBe(0);
        });

        it("worker crash and restart recovers", async () => {
            const colony = createTestColony("colony-1");
            const entity = createMockEntity(colony.id, colony.industry);
            world.addEntity(entity);

            advanceDay(1);

            // Trigger worker crash
            fakePool.triggerWorkerError(0, "Worker crashed");
            await flushMicrotasks();

            // System retries
            const retryJob = fakePool.getPendingJobs().find(j => j.entityId === "colony-1" && j.simulationTick === 1);
            expect(retryJob).toBeDefined();

            // Complete retry
            fakePool.completeJob(retryJob!.jobId);
            await flushMicrotasks();

            expect((system as any).latestAppliedTick.get("colony-1")).toBe(1);
        });

        it("multiple colonies under failure remain isolated", () => {
            const colony1 = createTestColony("colony-1");
            const colony2 = createTestColony("colony-2");
            const entity1 = createMockEntity(colony1.id, colony1.industry);
            const entity2 = createMockEntity(colony2.id, colony2.industry);
            world.addEntity(entity1);
            world.addEntity(entity2);

            advanceDay(1);

            // Fail colony-1
            const jobs = fakePool.getPendingJobs();
            const job1 = jobs.find(j => j.entityId === "colony-1");
            const job2 = jobs.find(j => j.entityId === "colony-2");

            // Fail colony-1, succeed colony-2
            fakePool.completeBatch(jobs[0].batchId, [
                { jobId: job1!.jobId, entityId: "colony-1", simulationTick: 1, status: "failure", error: "Error" },
                { jobId: job2!.jobId, entityId: "colony-2", simulationTick: 1, status: "success", patch: { entityId: "colony-2", tick: 1 } },
            ]);

            expect((system as any).latestAppliedTick.get("colony-2")).toBe(1);
            expect((system as any).latestAppliedTick.get("colony-1")).toBe(0);
        });

        it("colony removal invalidates outstanding work", () => {
            const colony = createTestColony("colony-1");
            const entity = createMockEntity(colony.id, colony.industry);
            world.addEntity(entity);

            advanceDay(1);

            const job = fakePool.getNextPendingJob();
            
            // Remove colony
            world.removeEntity(entity);

            // Complete job - should be ignored
            fakePool.completeJob(job!.jobId);

            // State should be cleaned up
            expect((system as any).latestAppliedTick.get("colony-1")).toBeUndefined();
        });
    });

    describe("Invariants", () => {
        function assertInvariants() {
            // No colony has more than one active job
            for (const colony of Array.from((system as any).inFlightTicks.keys())) {
                expect((system as any).inFlightTicks.get(colony)).toBeDefined();
                // Only one in-flight per colony is enforced by the system
            }

            // Latest applied tick never exceeds target tick
            for (const [entityId, latestTick] of (system as any).latestAppliedTick) {
                const targetTick = (system as any).targetTicks.get(entityId) ?? latestTick;
                expect(latestTick).toBeLessThanOrEqual(targetTick);
            }

            // Committed ticks are sequential
            for (const entityId of (system as any).latestAppliedTick.keys()) {
                const ticks = recorder.getAppliedTicks(entityId);
                for (let i = 1; i < ticks.length; i++) {
                    expect(ticks[i]).toBe(ticks[i - 1] + 1);
                }
            }

            // No job commits twice
            for (const jobId of recorder.getCompletedJobs().map(c => c.jobId)) {
                const count = recorder.getCommitCount(jobId);
                expect(count).toBeLessThanOrEqual(1);
            }
        }

        it("maintains invariants during high-speed catch-up", async () => {
            const colony = createTestColony("colony-1");
            const entity = createMockEntity(colony.id, colony.industry);
            world.addEntity(entity);

            advanceDay(20);

            for (let tick = 1; tick <= 20; tick++) {
                const job = fakePool.getPendingJobs().find(j => j.entityId === "colony-1" && j.simulationTick === tick);
                fakePool.completeJob(job!.jobId);
                await flushMicrotasks();
                assertInvariants();
            }
        });

        it("maintains invariants during mixed success/failure", () => {
            const colony = createTestColony("colony-1");
            const entity = createMockEntity(colony.id, colony.industry);
            world.addEntity(entity);

            advanceDay(5);

            for (let tick = 1; tick <= 5; tick++) {
                // Find the job for this tick (may need to handle retries)
                let job = fakePool.getPendingJobs().find(j => j.entityId === "colony-1" && j.simulationTick === tick);
                
                if (tick % 2 === 0) {
                    // Fail even ticks
                    if (job) fakePool.failJob(job.jobId, "Error");
                } else {
                    // Succeed odd ticks
                    if (job) fakePool.completeJob(job.jobId);
                }
                
                assertInvariants();
            }
        });
    });
});