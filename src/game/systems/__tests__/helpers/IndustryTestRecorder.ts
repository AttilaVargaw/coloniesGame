// @ts-nocheck
import type { IndustryTickPatch } from "../../../workers/IndustryTickPatch";
import type { IndustryWorkerOutcome, IndustryWorkerBatchMessage, IndustryWorkerCommitMessage, IndustryWorkerAbortMessage, IndustryMainToWorkerMessage } from "../../../workers/IndustryWorkerMessages";

export interface SubmittedBatch {
    batchId: string;
    jobs: Array<{
        jobId: string;
        entityId: string;
        simulationTick: number;
    }>;
}

export interface CompletedBatch {
    batchId: string;
    outcomes: IndustryWorkerOutcome[];
}

export interface TransactionRecord {
    type: "commit" | "abort";
    batchId: string;
    jobIds: string[];
}

export interface AppliedPatch {
    entityId: string;
    tick: number;
    patch: IndustryTickPatch;
}

export class IndustryTestRecorder {
    public submittedBatches: SubmittedBatch[] = [];
    public completedBatches: CompletedBatch[] = [];
    public transactions: TransactionRecord[] = [];
    public appliedPatches: AppliedPatch[] = [];
    public workerErrors: string[] = [];
    public messageErrors: string[] = [];

    recordSubmit(batchId: string, jobs: Array<{ jobId: string; entityId: string; simulationTick: number }>) {
        this.submittedBatches.push({ batchId, jobs });
    }

    recordComplete(batchId: string, outcomes: IndustryWorkerOutcome[]) {
        this.completedBatches.push({ batchId, outcomes });
    }

    recordTransaction(type: "commit" | "abort", batchId: string, jobIds: string[]) {
        this.transactions.push({ type, batchId, jobIds });
    }

    recordAppliedPatch(entityId: string, tick: number, patch: IndustryTickPatch) {
        this.appliedPatches.push({ entityId, tick, patch });
    }

    recordWorkerError(error: string) {
        this.workerErrors.push(error);
    }

    recordMessageError(error: string) {
        this.messageErrors.push(error);
    }

    getSubmittedJobs(): Array<{ jobId: string; entityId: string; simulationTick: number; batchId: string }> {
        return this.submittedBatches.flatMap(batch =>
            batch.jobs.map(job => ({ ...job, batchId: batch.batchId }))
        );
    }

    getCompletedJobs(): Array<{ jobId: string; entityId: string; simulationTick: number; batchId: string; status: "success" | "failure" }> {
        return this.completedBatches.flatMap(batch =>
            batch.outcomes.map(outcome => ({ ...outcome, batchId: batch.batchId }))
        );
    }

    getSuccessfulJobs(): Array<{ jobId: string; entityId: string; simulationTick: number; batchId: string }> {
        return this.getCompletedJobs().filter(j => j.status === "success");
    }

    getFailedJobs(): Array<{ jobId: string; entityId: string; simulationTick: number; batchId: string; error: string }> {
        return this.getCompletedJobs().filter(j => j.status === "failure") as any;
    }

    getAppliedTicks(entityId: string): number[] {
        return this.appliedPatches
            .filter(p => p.entityId === entityId)
            .map(p => p.tick)
            .sort((a, b) => a - b);
    }

    getLatestAppliedTick(entityId: string): number {
        const ticks = this.getAppliedTicks(entityId);
        return ticks.length > 0 ? ticks[ticks.length - 1] : 0;
    }

    getCommitCount(jobId: string): number {
        return this.transactions.filter(t => t.type === "commit" && t.jobIds.includes(jobId)).length;
    }

    getAbortCount(jobId: string): number {
        return this.transactions.filter(t => t.type === "abort" && t.jobIds.includes(jobId)).length;
    }

    clear() {
        this.submittedBatches = [];
        this.completedBatches = [];
        this.transactions = [];
        this.appliedPatches = [];
        this.workerErrors = [];
        this.messageErrors = [];
    }
}

export function createTestRecorder(): IndustryTestRecorder {
    return new IndustryTestRecorder();
}