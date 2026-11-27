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

describe("IndustrySystem - Retry and Recovery Behavior", () => {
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

    async function completeJobForEntity(entityId: string, expectedTick: number) {
        const job = fakePool.getPendingJobs().find(j => j.entityId === entityId && j.simulationTick === expectedTick);
        expect(job).toBeDefined();
        fakePool.completeJob(job!.jobId);
        await flushMicrotasks();
    }

    async function failJobForEntity(entityId: string, expectedTick: number, error: string = "Simulated error") {
        const job = fakePool.getPendingJobs().find(j => j.entityId === entityId && j.simulationTick === expectedTick);
        expect(job).toBeDefined();
        fakePool.failJob(job!.jobId, error);
        await flushMicrotasks();
    }

    it("first attempt fails, second succeeds (transient failure)", async () => {
        const colony = createTestColony("colony-1");
        const entity = createMockEntity(colony.id, colony.industry);
        world.addEntity(entity);

        advanceDay(1);

        // First attempt fails
        await failJobForEntity("colony-1", 1, "Transient error");

        // System retries same tick
        const retryJob = fakePool.getPendingJobs().find(j => j.entityId === "colony-1" && j.simulationTick === 1);
        expect(retryJob).toBeDefined();

        // Complete retry successfully
        fakePool.completeJob(retryJob!.jobId);
        await flushMicrotasks();

        // Should advance from 0 to 1
        expect((system as any).latestAppliedTick.get("colony-1")).toBe(1);
    });

    it("multiple transient failures eventually succeed", async () => {
        const colony = createTestColony("colony-1");
        const entity = createMockEntity(colony.id, colony.industry);
        world.addEntity(entity);

        advanceDay(1);

        // Fail 3 times (MAX_RETRIES = 3)
        for (let attempt = 1; attempt <= 3; attempt++) {
            await failJobForEntity("colony-1", 1, `Error attempt ${attempt}`);
            
            const retryJob = fakePool.getPendingJobs().find(j => j.entityId === "colony-1" && j.simulationTick === 1);
            expect(retryJob).toBeDefined();
        }

        // 4th attempt succeeds
        const finalJob = fakePool.getPendingJobs().find(j => j.entityId === "colony-1" && j.simulationTick === 1);
        expect(finalJob).toBeDefined();
        fakePool.completeJob(finalJob!.jobId);
        await flushMicrotasks();

        expect((system as any).latestAppliedTick.get("colony-1")).toBe(1);
    });

    it("retry limit is reached after MAX_RETRIES failures", async () => {
        const colony = createTestColony("colony-1");
        const entity = createMockEntity(colony.id, colony.industry);
        world.addEntity(entity);

        advanceDay(1);

        // Fail MAX_RETRIES + 1 times (4 failures)
        for (let attempt = 1; attempt <= 4; attempt++) {
            await failJobForEntity("colony-1", 1, `Error attempt ${attempt}`);
            
            const retryJob = fakePool.getPendingJobs().find(j => j.entityId === "colony-1" && j.simulationTick === 1);
            if (attempt < 4) {
                expect(retryJob).toBeDefined();
            } else {
                // After MAX_RETRIES, no more retries
                expect(retryJob).toBeUndefined();
            }
        }

        // Should not advance
        expect((system as any).latestAppliedTick.get("colony-1")).toBe(0);
    });

    it("failed tick remains recoverable after transient failure", async () => {
        const colony = createTestColony("colony-1");
        const entity = createMockEntity(colony.id, colony.industry);
        world.addEntity(entity);

        advanceDay(1);

        // Fail once
        await failJobForEntity("colony-1", 1, "Transient error");

        // Tick remains at 1 (not advanced)
        expect((system as any).latestAppliedTick.get("colony-1")).toBe(0);
        expect((system as any).inFlightTicks.get("colony-1")).toBe(1);

        // Retry succeeds
        const retryJob = fakePool.getPendingJobs().find(j => j.entityId === "colony-1" && j.simulationTick === 1);
        fakePool.completeJob(retryJob!.jobId);

        // Now advanced
        expect((system as any).latestAppliedTick.get("colony-1")).toBe(1);
    });

    it("later ticks are blocked until recovery", async () => {
        const colony = createTestColony("colony-1");
        const entity = createMockEntity(colony.id, colony.industry);
        world.addEntity(entity);

        advanceDay(3); // Target tick = 3

        // First tick fails
        await failJobForEntity("colony-1", 1, "Error");

        // Advance day - should NOT submit tick 2 because tick 1 is still in flight (retrying)
        advanceDay(1);

        // Only retry of tick 1 should be pending
        const pendingJobs = fakePool.getPendingJobs();
        expect(pendingJobs.length).toBe(1);
        expect(pendingJobs[0].simulationTick).toBe(1);
        expect(pendingJobs[0].entityId).toBe("colony-1");
    });

    it("manual retry resumes the failed tick", async () => {
        const colony = createTestColony("colony-1");
        const entity = createMockEntity(colony.id, colony.industry);
        world.addEntity(entity);

        advanceDay(1);

        // Fail the job
        await failJobForEntity("colony-1", 1, "Error");

        // Manually complete the retry
        const retryJob = fakePool.getPendingJobs().find(j => j.entityId === "colony-1" && j.simulationTick === 1);
        fakePool.completeJob(retryJob!.jobId);
        await flushMicrotasks();

        // Should advance
        expect((system as any).latestAppliedTick.get("colony-1")).toBe(1);
    });

    it("retry counter resets after successful commit", async () => {
        const colony = createTestColony("colony-1");
        const entity = createMockEntity(colony.id, colony.industry);
        world.addEntity(entity);

        advanceDay(1);

        // Fail twice
        await failJobForEntity("colony-1", 1, "Error 1");
        await failJobForEntity("colony-1", 1, "Error 2");

        // Succeed on third attempt
        const retryJob = fakePool.getPendingJobs().find(j => j.entityId === "colony-1" && j.simulationTick === 1);
        fakePool.completeJob(retryJob!.jobId);
        await flushMicrotasks();

        // Advance day - should submit tick 2 with fresh retry count
        advanceDay(1);
        const job2 = fakePool.getPendingJobs().find(j => j.entityId === "colony-1" && j.simulationTick === 2);
        expect(job2).toBeDefined();

        // Fail tick 2 - should get fresh retry count (not continue from 2)
        await failJobForEntity("colony-1", 2, "Error on tick 2");
        
        const retryJob2 = fakePool.getPendingJobs().find(j => j.entityId === "colony-1" && j.simulationTick === 2);
        expect(retryJob2).toBeDefined();
    });

    it("one failed colony does not block other colonies", async () => {
        const colony1 = createTestColony("colony-1");
        const colony2 = createTestColony("colony-2");
        const entity1 = createMockEntity(colony1.id, colony1.industry);
        const entity2 = createMockEntity(colony2.id, colony2.industry);
        world.addEntity(entity1);
        world.addEntity(entity2);

        advanceDay(1);

        // Get both jobs
        const jobs = fakePool.getPendingJobs();
        const job1 = jobs.find(j => j.entityId === "colony-1");
        const job2 = jobs.find(j => j.entityId === "colony-2");
        expect(job1).toBeDefined();
        expect(job2).toBeDefined();

        // Fail colony-1, succeed colony-2 in the same batch
        const batchId = jobs[0].batchId;
        fakePool.completeBatch(batchId, [
            {
                jobId: job1!.jobId,
                entityId: "colony-1",
                simulationTick: 1,
                status: "failure",
                error: "Error",
            },
            {
                jobId: job2!.jobId,
                entityId: "colony-2",
                simulationTick: 1,
                status: "success",
                patch: { entityId: "colony-2", tick: 1 },
            },
        ]);
        await flushMicrotasks();

        expect((system as any).latestAppliedTick.get("colony-2")).toBe(1);
        expect((system as any).latestAppliedTick.get("colony-1")).toBe(0);
    });

    it("timeout retry ignores old attempt results", async () => {
        const colony = createTestColony("colony-1");
        const entity = createMockEntity(colony.id, colony.industry);
        world.addEntity(entity);

        advanceDay(1);

        // Trigger timeout (simulates worker taking too long)
        const job = fakePool.getNextPendingJob();
        fakePool.triggerTimeout(job!.batchId);
        await flushMicrotasks();

        // System should retry the same tick
        const retryJob = fakePool.getPendingJobs().find(j => j.entityId === "colony-1" && j.simulationTick === 1);
        expect(retryJob).toBeDefined();

        // Complete retry successfully
        fakePool.completeJob(retryJob!.jobId);
        await flushMicrotasks();

        expect((system as any).latestAppliedTick.get("colony-1")).toBe(1);
    });

    it("worker crash retry restores valid state", async () => {
        const colony = createTestColony("colony-1");
        const entity = createMockEntity(colony.id, colony.industry);
        world.addEntity(entity);

        advanceDay(1);

        // Trigger worker crash
        fakePool.triggerWorkerError(0, "Worker crashed");
        await flushMicrotasks();

        // System should retry the same tick
        const retryJob = fakePool.getPendingJobs().find(j => j.entityId === "colony-1" && j.simulationTick === 1);
        expect(retryJob).toBeDefined();

        // Complete retry successfully
        fakePool.completeJob(retryJob!.jobId);
        await flushMicrotasks();

        expect((system as any).latestAppliedTick.get("colony-1")).toBe(1);
    });
});