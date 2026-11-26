import type { IndustryTickPatch } from "./IndustryTickPatch";
import type { IndustryTickInput } from "./IndustryTickInput";

export interface IndustryWorkerJob {
    jobId: string;
    entityId: string;
    simulationTick: number;
    input: IndustryTickInput;
}

export type IndustryWorkerOutcome =
    | {
        jobId: string;
        entityId: string;
        simulationTick: number;
        status: "success";
        patch: IndustryTickPatch;
        hash?: string;
        hashJson?: string;
    }
    | {
        jobId: string;
        entityId: string;
        simulationTick: number;
        status: "failure";
        error: string;
    };

export interface IndustryWorkerBatchMessage {
    type: "tick";
    batchId: string;
    jobs: IndustryWorkerJob[];
}

export interface IndustryWorkerResultMessage {
    type: "result";
    batchId: string;
    outcomes: IndustryWorkerOutcome[];
}

export interface IndustryWorkerCommitMessage {
    type: "commit";
    batchId: string;
    jobIds: string[];
}

export interface IndustryWorkerAbortMessage {
    type: "abort";
    batchId: string;
    jobIds: string[];
}

export type IndustryWorkerToMainMessage = IndustryWorkerResultMessage;
export type IndustryMainToWorkerMessage = IndustryWorkerBatchMessage | IndustryWorkerCommitMessage | IndustryWorkerAbortMessage;

export function generateJobId(): string {
    return `${Date.now()}-${Math.random().toString(36).slice(2, 11)}`;
}

export function generateBatchId(): string {
    return `batch-${Date.now()}-${Math.random().toString(36).slice(2, 11)}`;
}