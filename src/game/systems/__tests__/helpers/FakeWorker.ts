// @ts-nocheck
import type { IndustryMainToWorkerMessage, IndustryWorkerToMainMessage, IndustryWorkerBatchMessage, IndustryWorkerCommitMessage, IndustryWorkerAbortMessage, IndustryWorkerOutcome } from "../../../workers/IndustryWorkerMessages";
import type { IndustryTickInput } from "../../../workers/IndustryTickInput";
import type { IndustryTickPatch } from "../../../workers/IndustryTickPatch";

type WorkerMessageHandler = (message: IndustryWorkerToMainMessage) => void;

export interface FakeWorkerConfig {
    autoComplete?: boolean;
    defaultPatch?: IndustryTickPatch | null;
    shouldFail?: boolean;
    failureError?: string;
}

export class FakeWorker {
    public onmessage: WorkerMessageHandler | null = null;
    public onerror: ((event: any) => void) | null = null;
    public onmessageerror: ((event: any) => void) | null = null;

    private config: FakeWorkerConfig;
    private pendingJobs: Map<string, IndustryTickInput> = new Map();
    private messageQueue: IndustryMainToWorkerMessage[] = [];

    constructor(config: FakeWorkerConfig = {}) {
        this.config = {
            autoComplete: true,
            defaultPatch: null,
            shouldFail: false,
            failureError: "Simulated worker failure",
            ...config,
        };
    }

    postMessage(message: IndustryMainToWorkerMessage) {
        this.messageQueue.push(message);

        if (message.type === "tick") {
            this.handleTickBatch(message);
        } else if (message.type === "commit") {
            this.handleCommit(message);
        } else if (message.type === "abort") {
            this.handleAbort(message);
        }
    }

    private handleTickBatch(message: IndustryWorkerBatchMessage) {
        for (const job of message.jobs) {
            this.pendingJobs.set(job.jobId, job.input);
        }

        if (this.config.autoComplete) {
            setTimeout(() => {
                this.completeBatch(message.batchId);
            }, 0);
        }
    }

    private handleCommit(message: IndustryWorkerCommitMessage) {
        for (const jobId of message.jobIds) {
            this.pendingJobs.delete(jobId);
        }
    }

    private handleAbort(message: IndustryWorkerAbortMessage) {
        for (const jobId of message.jobIds) {
            this.pendingJobs.delete(jobId);
        }
    }

    completeBatch(batchId: string, customOutcomes?: IndustryWorkerOutcome[]) {
        const outcomes: IndustryWorkerOutcome[] = [];

        if (customOutcomes) {
            outcomes.push(...customOutcomes);
        } else if (this.config.shouldFail) {
            // For testing, we need to know which jobs were in this batch
            // This is a simplified approach - in real tests, use completeJob
            for (const [jobId, input] of this.pendingJobs) {
                outcomes.push({
                    jobId,
                    entityId: input.entityId,
                    simulationTick: input.tick,
                    status: "failure",
                    error: this.config.failureError ?? "Worker failure",
                });
            }
        } else {
            for (const [jobId, input] of this.pendingJobs) {
                const patch = this.config.defaultPatch ?? {
                    entityId: input.entityId,
                    tick: input.tick,
                };
                outcomes.push({
                    jobId,
                    entityId: input.entityId,
                    simulationTick: input.tick,
                    status: "success",
                    patch,
                });
            }
        }

        if (this.onmessage) {
            this.onmessage({
                type: "result",
                batchId,
                outcomes,
            });
        }

        this.pendingJobs.clear();
    }

    completeJob(jobId: string, outcome?: IndustryWorkerOutcome) {
        const input = this.pendingJobs.get(jobId);
        if (!input) {
            throw new Error(`Job ${jobId} not found`);
        }

        const outcomeToUse = outcome ?? (this.config.shouldFail
            ? {
                jobId,
                entityId: input.entityId,
                simulationTick: input.tick,
                status: "failure" as const,
                error: this.config.failureError ?? "Worker failure",
            }
            : {
                jobId,
                entityId: input.entityId,
                simulationTick: input.tick,
                status: "success" as const,
                patch: this.config.defaultPatch ?? {
                    entityId: input.entityId,
                    tick: input.tick,
                },
            });

        if (this.onmessage) {
            this.onmessage({
                type: "result",
                batchId: "single-job",
                outcomes: [outcomeToUse],
            });
        }

        this.pendingJobs.delete(jobId);
    }

    failJob(jobId: string, error: string) {
        this.completeJob(jobId, {
            jobId,
            entityId: this.pendingJobs.get(jobId)?.entityId ?? "unknown",
            simulationTick: this.pendingJobs.get(jobId)?.tick ?? 0,
            status: "failure",
            error,
        });
    }

    triggerError(error: string) {
        if (this.onerror) {
            this.onerror({ message: error });
        }
    }

    triggerMessageError(error: string) {
        if (this.onmessageerror) {
            this.onmessageerror({ message: error });
        }
    }

    getPendingJobs(): Array<{ jobId: string; input: IndustryTickInput }> {
        return Array.from(this.pendingJobs.entries()).map(([jobId, input]) => ({ jobId, input }));
    }

    clear() {
        this.pendingJobs.clear();
        this.messageQueue = [];
    }

    setConfig(config: Partial<FakeWorkerConfig>) {
        this.config = { ...this.config, ...config };
    }
}

export function createFakeWorker(config?: FakeWorkerConfig): FakeWorker {
    return new FakeWorker(config);
}