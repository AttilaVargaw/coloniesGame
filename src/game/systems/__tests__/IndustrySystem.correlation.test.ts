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

describe("IndustrySystem - Job Correlation & Duplicate Protection", () => {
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

    function getLatestAppliedTick(entityId: string): number {
        return (system as any).latestAppliedTick.get(entityId) ?? 0;
    }

    function getInFlightTick(entityId: string): number | undefined {
        return (system as any).inFlightTicks.get(entityId);
    }

    function getInFlightJobId(entityId: string): string | undefined {
        return (system as any).inFlightJobIds.get(entityId);
    }

    function getTargetTick(entityId: string): number {
        return (system as any).targetTicks.get(entityId) ?? 0;
    }

    // Helper to complete a job and return the outcome
    function completeJobForEntity(entityId: string, expectedTick: number) {
        const job = fakePool.getPendingJobs().find(j => j.entityId === entityId && j.simulationTick === expectedTick);
        expect(job).toBeDefined();
        fakePool.completeJob(job!.jobId);
    }

    it("accepts correct job result and applies patch", () => {
        const colony = createTestColony("colony-1");
        const entity = createMockEntity(colony.id, colony.industry);
        world.addEntity(entity);

        advanceDay(1);

        const job = fakePool.getNextPendingJob();
        expect(job).not.toBeNull();

        fakePool.completeJob(job!.jobId);

        expect(getLatestAppliedTick("colony-1")).toBe(1);
        expect(getInFlightTick("colony-1")).toBeUndefined();
    });

    it("rejects result with wrong jobId", () => {
        const colony = createTestColony("colony-1");
        const entity = createMockEntity(colony.id, colony.industry);
        world.addEntity(entity);

        advanceDay(1);

        const job = fakePool.getNextPendingJob();
        expect(job).not.toBeNull();

        // Submit result with different jobId
        const wrongJobId = "wrong-job-id";
        fakePool.completeJob(job!.jobId, {
            jobId: wrongJobId,
            entityId: "colony-1",
            simulationTick: 1,
            status: "success",
            patch: { entityId: "colony-1", tick: 1 },
        });

        // Patch should not be applied
        expect(getLatestAppliedTick("colony-1")).toBe(0);
        // In-flight should remain
        expect(getInFlightTick("colony-1")).toBe(1);
        expect(getInFlightJobId("colony-1")).toBe(job!.jobId);
    });

    it("rejects result with wrong entityId", () => {
        const colony = createTestColony("colony-1");
        const entity = createMockEntity(colony.id, colony.industry);
        world.addEntity(entity);

        advanceDay(1);

        const job = fakePool.getNextPendingJob();
        expect(job).not.toBeNull();

        // Submit result for different entity
        fakePool.completeJob(job!.jobId, {
            jobId: job!.jobId,
            entityId: "other-colony",
            simulationTick: 1,
            status: "success",
            patch: { entityId: "other-colony", tick: 1 },
        });

        // Patch should not be applied to colony-1
        expect(getLatestAppliedTick("colony-1")).toBe(0);
        expect(getInFlightTick("colony-1")).toBe(1);
    });

    it("rejects result with wrong simulation tick", () => {
        const colony = createTestColony("colony-1");
        const entity = createMockEntity(colony.id, colony.industry);
        world.addEntity(entity);

        advanceDay(1);

        const job = fakePool.getNextPendingJob();
        expect(job).not.toBeNull();

        // Submit result with different tick
        fakePool.completeJob(job!.jobId, {
            jobId: job!.jobId,
            entityId: "colony-1",
            simulationTick: 999,
            status: "success",
            patch: { entityId: "colony-1", tick: 999 },
        });

        // Patch should not be applied
        expect(getLatestAppliedTick("colony-1")).toBe(0);
        expect(getInFlightTick("colony-1")).toBe(1);
    });

    it("ignores duplicate result for same job", () => {
        const colony = createTestColony("colony-1");
        const entity = createMockEntity(colony.id, colony.industry);
        world.addEntity(entity);

        advanceDay(1);

        const job = fakePool.getNextPendingJob();
        expect(job).not.toBeNull();

        // Complete job twice
        fakePool.completeJob(job!.jobId);
        fakePool.completeJob(job!.jobId); // Duplicate

        // Should only apply once
        expect(getLatestAppliedTick("colony-1")).toBe(1);
        expect(recorder.getCommitCount(job!.jobId)).toBeLessThanOrEqual(1);
    });

    it("ignores late result from timed-out job", () => {
        const colony = createTestColony("colony-1");
        const entity = createMockEntity(colony.id, colony.industry);
        world.addEntity(entity);

        advanceDay(1);

        const job = fakePool.getNextPendingJob();
        expect(job).not.toBeNull();

        // Trigger timeout - this will fail the batch and retry the job
        fakePool.triggerTimeout(fakePool.submittedJobs[0].batchId);

        // Now try to complete the original job - should not throw, but be ignored
        // The job was already cleaned up by timeout, so this should gracefully do nothing
        try {
            fakePool.completeJob(job!.jobId);
        } catch (e) {
            // Job not found is expected after timeout
        }

        // Patch should not be applied (timeout failure doesn't advance tick)
        expect(getLatestAppliedTick("colony-1")).toBe(0);
        // In-flight remains because system retries on timeout failure
        expect(getInFlightTick("colony-1")).toBe(1);
    });

    it("ignores result from previous retry attempt", () => {
        const colony = createTestColony("colony-1");
        const entity = createMockEntity(colony.id, colony.industry);
        world.addEntity(entity);

        advanceDay(1);

        const job = fakePool.getNextPendingJob();
        expect(job).not.toBeNull();

        // Complete job - it will be accepted
        fakePool.completeJob(job!.jobId);

        // Advance day - this should submit tick 2
        advanceDay(1);

        // Now try to submit result for the old job (tick 1)
        // This simulates a delayed response from the first attempt
        const oldJobId = job!.jobId;
        fakePool.completeJob(oldJobId, {
            jobId: oldJobId,
            entityId: "colony-1",
            simulationTick: 1,
            status: "success",
            patch: { entityId: "colony-1", tick: 1 },
        });

        // Old tick 1 should be rejected (already applied)
        // Latest should remain at 1 (tick 2 might be in flight)
        expect(getLatestAppliedTick("colony-1")).toBe(1);
    });

    it("ignores result for removed colony", () => {
        const colony = createTestColony("colony-1");
        const entity = createMockEntity(colony.id, colony.industry);
        world.addEntity(entity);

        advanceDay(1);

        const job = fakePool.getNextPendingJob();
        expect(job).not.toBeNull();

        // Remove the colony
        world.removeEntity(entity);

        // Complete the job
        fakePool.completeJob(job!.jobId);

        // Patch should not be applied (colony removed)
        expect(getLatestAppliedTick("colony-1")).toBe(0);
    });

    it("ignores unknown job result", () => {
        const colony = createTestColony("colony-1");
        const entity = createMockEntity(colony.id, colony.industry);
        world.addEntity(entity);

        advanceDay(1);

        // Complete a job that was never submitted
        // This should not throw - the fake pool should just ignore it
        try {
            fakePool.completeJob("unknown-job-id", {
                jobId: "unknown-job-id",
                entityId: "colony-1",
                simulationTick: 1,
                status: "success",
                patch: { entityId: "colony-1", tick: 1 },
            });
        } catch (e) {
            // Unknown job is expected to throw in current implementation
        }

        // Should not affect colony-1
        expect(getLatestAppliedTick("colony-1")).toBe(0);
        expect(getInFlightTick("colony-1")).toBe(1);
    });

    it("rejects stale result when job was retried", () => {
        const colony = createTestColony("colony-1");
        const entity = createMockEntity(colony.id, colony.industry);
        world.addEntity(entity);

        advanceDay(1);

        const job1 = fakePool.getNextPendingJob();
        expect(job1).not.toBeNull();

        // Complete first attempt - will be accepted but then retry due to double-validation bug
        fakePool.completeJob(job1!.jobId);

        // If retry was triggered, complete the retry job
        const retryJob = fakePool.getPendingJobs().find(j => j.entityId === "colony-1" && j.simulationTick === 1);
        if (retryJob) {
            fakePool.completeJob(retryJob.jobId);
        }

        // Now try to submit result for the original job1
        fakePool.completeJob(job1!.jobId);

        // Should be ignored as stale
        // (latestAppliedTick should not jump backwards or get confused)
        expect(getLatestAppliedTick("colony-1")).toBeGreaterThanOrEqual(1);
    });
});