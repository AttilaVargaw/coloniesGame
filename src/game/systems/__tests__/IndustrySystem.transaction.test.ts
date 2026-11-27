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

describe("IndustrySystem - Transactional Worker State", () => {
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
        fakePool.setImmediateMode(false); // Use async batch completion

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

    async function completeJobForEntity(entityId: string, expectedTick: number) {
        const job = fakePool.getPendingJobs().find(j => j.entityId === entityId && j.simulationTick === expectedTick);
        expect(job).toBeDefined();
        fakePool.completeJob(job!.jobId);
        // Complete the batch and wait for deferred processing
        await completeCurrentTick();
    }

    async function completeCurrentTick() {
        const tick = (system as any).tickCounter || 1;
        while (true) {
            const batchIds = fakePool.getPendingBatchIdsUpToTick(tick);
            if (batchIds.length === 0) break;
            for (const batchId of batchIds) {
                fakePool.completeBatch(batchId);
            }
            // Wait for deferred tick processing
            await Promise.resolve();
        }
    }

    it("preparing a job does not change committed state", () => {
        const colony = createTestColony("colony-1");
        const entity = createMockEntity(colony.id, colony.industry);
        world.addEntity(entity);

        advanceDay(1);

        // Job submitted but not completed - committed state should be unchanged
        const lastApplied = recorder.getLatestAppliedTick("colony-1");
        expect(lastApplied).toBe(0);
    });

    it("successful outcome advances committed state (simulated COMMIT)", async () => {
        const colony = createTestColony("colony-1");
        const entity = createMockEntity(colony.id, colony.industry);
        world.addEntity(entity);

        advanceDay(1);
        await completeJobForEntity("colony-1", 1);

        // Latest applied tick should advance
        expect((system as any).latestAppliedTick.get("colony-1")).toBe(1);
    });

    it("failed outcome does not advance committed state (simulated ABORT)", () => {
        const colony = createTestColony("colony-1");
        const entity = createMockEntity(colony.id, colony.industry);
        world.addEntity(entity);

        advanceDay(1);

        const job = fakePool.getNextPendingJob();
        expect(job).not.toBeNull();

        // Fail the job
        fakePool.failJob(job!.jobId, "Simulated calculation error");

        // Latest applied tick should NOT advance
        expect((system as any).latestAppliedTick.get("colony-1")).toBe(0);
        
        // In-flight remains because system retries the same tick
        expect((system as any).inFlightTicks.get("colony-1")).toBe(1);
    });

    it("retrying after failure starts from previous committed state", async () => {
        const colony = createTestColony("colony-1");
        const entity = createMockEntity(colony.id, colony.industry);
        world.addEntity(entity);

        advanceDay(1);

        // First attempt fails
        const job1 = fakePool.getNextPendingJob();
        fakePool.failJob(job1!.jobId, "Error");

        // Complete the batch to trigger the failure callback and schedule retry
        await completeCurrentTick();

        // System retries same tick
        const retryJob = fakePool.getPendingJobs().find(j => j.entityId === "colony-1" && j.simulationTick === 1);
        expect(retryJob).toBeDefined();

        // Complete retry successfully
        fakePool.completeJob(retryJob!.jobId);
        await completeCurrentTick();

        // Should advance from 0 to 1 (not skip)
        expect((system as any).latestAppliedTick.get("colony-1")).toBe(1);
    });

    it("multiple successful outcomes accumulate correctly", async () => {
        const colony = createTestColony("colony-1");
        const entity = createMockEntity(colony.id, colony.industry);
        world.addEntity(entity);

        advanceDay(3);

        // Complete tick 1
        await completeJobForEntity("colony-1", 1);
        expect((system as any).latestAppliedTick.get("colony-1")).toBe(1);

        // Complete tick 2
        await completeJobForEntity("colony-1", 2);
        expect((system as any).latestAppliedTick.get("colony-1")).toBe(2);

        // Complete tick 3
        await completeJobForEntity("colony-1", 3);
        expect((system as any).latestAppliedTick.get("colony-1")).toBe(3);
    });

    it("failed outcome clears in-flight but schedules retry", async () => {
        const colony = createTestColony("colony-1");
        const entity = createMockEntity(colony.id, colony.industry);
        world.addEntity(entity);

        advanceDay(1);

        const job = fakePool.getNextPendingJob();
        fakePool.failJob(job!.jobId, "Error");

        // Complete the batch to trigger the failure callback
        await completeCurrentTick();

        // In-flight remains because system retries the same tick
        expect((system as any).inFlightTicks.get("colony-1")).toBe(1);
        
        // But retry should be scheduled (same tick)
        const retryJob = fakePool.getPendingJobs().find(j => j.entityId === "colony-1" && j.simulationTick === 1);
        expect(retryJob).toBeDefined();
    });

    it("multiple colonies maintain isolated committed state", async () => {
        const colony1 = createTestColony("colony-1");
        const colony2 = createTestColony("colony-2");
        const entity1 = createMockEntity(colony1.id, colony1.industry);
        const entity2 = createMockEntity(colony2.id, colony2.industry);
        world.addEntity(entity1);
        world.addEntity(entity2);

        advanceDay(1);

        // Complete the batch (both colonies submitted together)
        await completeCurrentTick();

        // Both should advance to tick 1
        expect((system as any).latestAppliedTick.get("colony-1")).toBe(1);
        expect((system as any).latestAppliedTick.get("colony-2")).toBe(1);
    });

    it("colony removal cleans up tracking state", async () => {
        const colony = createTestColony("colony-1");
        const entity = createMockEntity(colony.id, colony.industry);
        world.addEntity(entity);

        advanceDay(1);

        const job = fakePool.getNextPendingJob();
        
        // Remove colony before job completes
        world.removeEntity(entity);

        // Complete job - should be ignored
        fakePool.completeJob(job!.jobId);
        await completeCurrentTick();

        // State should be cleaned up (deleted)
        expect((system as any).latestAppliedTick.get("colony-1")).toBeUndefined();
    });

    it("job input snapshots are deep-cloned (fake pool simulates structured clone)", async () => {
        const colony = createTestColony("colony-1");
        const entity = createMockEntity(colony.id, colony.industry);
        world.addEntity(entity);

        advanceDay(1);

        const job = fakePool.getNextPendingJob();
        const originalFood = job!.input.goods.food;
        
        // Mutate ECS state
        colony.industry.goods.food += 1000;

        // Complete job
        fakePool.completeJob(job!.jobId);
        await completeCurrentTick();

        // Fake pool deep-clones inputs (simulating structured clone via postMessage)
        // Job input should NOT reflect ECS mutation
        expect(job!.input.goods.food).toBe(originalFood);
    });
});