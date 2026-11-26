// @ts-nocheck
import type { IndustryTickInput } from "../../../workers/IndustryTickInput";
import type { IndustryWorkerOutcome, IndustryWorkerBatchMessage, IndustryWorkerCommitMessage, IndustryWorkerAbortMessage, IndustryMainToWorkerMessage } from "../../../workers/IndustryWorkerMessages";
import type { IndustryTickPatch } from "../../../workers/IndustryTickPatch";

export interface SubmittedJob {
    jobId: string;
    entityId: string;
    simulationTick: number;
    input: IndustryTickInput;
    batchId: string;
}

export interface CompletedJob {
    jobId: string;
    entityId: string;
    simulationTick: number;
    outcome: IndustryWorkerOutcome;
    batchId: string;
}

export interface TransactionMessage {
    type: "commit" | "abort";
    batchId: string;
    jobIds: string[];
}

export class FakeIndustryWorkerPool {
    public submittedJobs: SubmittedJob[] = [];
    public completedJobs: CompletedJob[] = [];
    public transactionMessages: TransactionMessage[] = [];
    public workerErrors: string[] = [];
    public messageErrors: string[] = [];

    private pendingBatches: Map<string, {
        jobs: SubmittedJob[];
        timeoutId: ReturnType<typeof setTimeout> | null;
    }> = new Map();

    private batchHistory: Map<string, SubmittedJob[]> = new Map();

    private callbacks: {
        onOutcomes: (outcomes: IndustryWorkerOutcome[]) => void;
        onError?: (message: string) => void;
    } = {
        onOutcomes: () => {},
        onError: () => {},
    };

    private autoComplete = true;
    private defaultPatch: IndustryTickPatch | null = null;

    constructor() {}

    setCallbacks(callbacks: { onOutcomes: (outcomes: IndustryWorkerOutcome[]) => void; onError?: (message: string) => void }) {
        this.callbacks = callbacks;
    }

    setAutoComplete(auto: boolean) {
        this.autoComplete = auto;
    }

    setDefaultPatch(patch: IndustryTickPatch | null) {
        this.defaultPatch = patch;
    }

    tick(industries: IndustryTickInput[]) {
        const batchId = `batch-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;

        // Deep clone inputs to simulate structured clone via postMessage
        const clonedIndustries = industries.map(input => this.deepCloneInput(input));

        const jobs: SubmittedJob[] = clonedIndustries.map(input => ({
            jobId: input.jobId,
            entityId: input.entityId,
            simulationTick: input.tick,
            input,
            batchId,
        }));

        this.submittedJobs.push(...jobs);
        this.batchHistory.set(batchId, jobs);

        this.pendingBatches.set(batchId, {
            jobs,
            timeoutId: null,
        });

        if (this.autoComplete) {
            setTimeout(() => {
                this.completeBatch(batchId);
            }, 0);
        }
    }

    private deepCloneInput(input: IndustryTickInput): IndustryTickInput {
        return {
            ...input,
            goods: { ...input.goods },
            population: { ...input.population },
            activeSectors: new Set(input.activeSectors),
            activeLaws: new Set(input.activeLaws),
            techMultipliers: { ...input.techMultipliers },
            capitalStock: Object.fromEntries(
                Object.entries(input.capitalStock).map(([k, v]) => [k, { ...v }])
            ),
            money: { ...input.money },
            workerEfficiencyMultipliers: { ...input.workerEfficiencyMultipliers },
            materialRequirementMultipliers: { ...input.materialRequirementMultipliers },
            capitalMultipliers: { ...input.capitalMultipliers },
            selectedMethod: { ...input.selectedMethod },
            sectorInvestment: { ...input.sectorInvestment },
            allowedSectors: input.allowedSectors ? [...input.allowedSectors] : undefined,
            producerInventories: input.producerInventories ? Object.fromEntries(
                Object.entries(input.producerInventories).map(([k, v]) => [k, { ...v }])
            ) : undefined,
            prices: {
                ...input.prices,
                prices: { ...input.prices.prices },
            },
        };
    }

    completeBatch(batchId: string, customOutcomes?: IndustryWorkerOutcome[]) {
        const batch = this.pendingBatches.get(batchId);
        if (!batch) {
            // Check if batch was already completed
            if (!this.batchHistory.has(batchId)) {
                throw new Error(`Batch ${batchId} not found`);
            }
            // Batch already completed, return existing outcomes
            return;
        }

        if (batch.timeoutId) {
            clearTimeout(batch.timeoutId);
            batch.timeoutId = null;
        }

        const outcomes = customOutcomes ?? this.generateDefaultOutcomes(batch.jobs);
        this.completedJobs.push(...outcomes.map(o => ({ ...o, batchId })));
        this.callbacks.onOutcomes(outcomes);
        this.pendingBatches.delete(batchId);
    }

    completeJob(jobId: string, outcome?: IndustryWorkerOutcome) {
        // Check if already completed
        if (this.completedJobs.some(c => c.jobId === jobId)) {
            return;
        }
        
        for (const [batchId, batch] of this.pendingBatches) {
            const job = batch.jobs.find(j => j.jobId === jobId);
            if (job) {
                // Complete just this job, keep other jobs in the batch pending
                const customOutcome = outcome ?? this.generateDefaultOutcomes([job])[0];
                this.completedJobs.push({ ...customOutcome, batchId });
                this.callbacks.onOutcomes([customOutcome]);
                return;
            }
        }
        throw new Error(`Job ${jobId} not found in any pending batch`);
    }

    failJob(jobId: string, error: string = "Simulated failure") {
        for (const [batchId, batch] of this.pendingBatches) {
            const job = batch.jobs.find(j => j.jobId === jobId);
            if (job) {
                // Fail just this job, keep other jobs in the batch pending
                const customOutcome: IndustryWorkerOutcome = {
                    jobId,
                    entityId: job.entityId,
                    simulationTick: job.simulationTick,
                    status: "failure",
                    error,
                };
                this.completedJobs.push({ ...customOutcome, batchId });
                this.callbacks.onOutcomes([customOutcome]);
                return;
            }
        }
        throw new Error(`Job ${jobId} not found in any pending batch`);
    }

    submitDuplicateResult(batchId: string, jobId: string) {
        // Check batchHistory if not in pendingBatches
        let batch = this.pendingBatches.get(batchId);
        if (!batch) {
            batch = { jobs: this.batchHistory.get(batchId) || [], timeoutId: null };
            if (!batch.jobs.length) {
                throw new Error(`Batch ${batchId} not found`);
            }
        }
        const job = batch.jobs.find(j => j.jobId === jobId);
        if (!job) throw new Error(`Job ${jobId} not found in batch`);

        const outcomes = this.generateDefaultOutcomes([job]);
        this.completedJobs.push({ ...outcomes[0], batchId });
        this.completedJobs.push({ ...outcomes[0], batchId });
    }

    submitStaleResult(batchId: string, jobId: string, staleTick: number) {
        // Check batchHistory if not in pendingBatches
        let batch = this.pendingBatches.get(batchId);
        if (!batch) {
            batch = { jobs: this.batchHistory.get(batchId) || [], timeoutId: null };
            if (!batch.jobs.length) {
                throw new Error(`Batch ${batchId} not found`);
            }
        }
        const job = batch.jobs.find(j => j.jobId === jobId);
        if (!job) throw new Error(`Job ${jobId} not found in batch`);

        const outcomes = this.generateDefaultOutcomes([job]);
        outcomes[0].simulationTick = staleTick;
        this.completedJobs.push({ ...outcomes[0], batchId });
    }

    triggerTimeout(batchId: string) {
        // Check batchHistory if not in pendingBatches
        let batch = this.pendingBatches.get(batchId);
        if (!batch) {
            batch = { jobs: this.batchHistory.get(batchId) || [], timeoutId: null };
            if (!batch.jobs.length) {
                throw new Error(`Batch ${batchId} not found`);
            }
        }
        this.workerErrors.push(`Batch ${batchId} timed out`);
        
        // Always add failure outcomes, even if batch was already completed
        const failureOutcomes = batch.jobs.map(job => ({
            jobId: job.jobId,
            entityId: job.entityId,
            simulationTick: job.simulationTick,
            status: "failure" as const,
            error: `Batch ${batchId} timed out`,
        }));
        this.completedJobs.push(...failureOutcomes.map(o => ({ ...o, batchId })));
        this.callbacks.onOutcomes(failureOutcomes);
    }

    triggerWorkerError(workerIndex: number, error: string) {
        this.workerErrors.push(`Worker ${workerIndex}: ${error}`);
        
        // Get all batches from history (including completed ones)
        const allBatches = new Map([...this.pendingBatches]);
        for (const [batchId, jobs] of this.batchHistory) {
            if (!allBatches.has(batchId)) {
                allBatches.set(batchId, { jobs, timeoutId: null });
            }
        }
        
        for (const [batchId, batch] of allBatches) {
            if (!batch.jobs || !batch.jobs.length) continue;
            const failureOutcomes = batch.jobs.map(job => ({
                jobId: job.jobId,
                entityId: job.entityId,
                simulationTick: job.simulationTick,
                status: "failure" as const,
                error: `Worker ${workerIndex} crashed: ${error}`,
            }));
            this.completedJobs.push(...failureOutcomes.map(o => ({ ...o, batchId })));
            this.callbacks.onOutcomes(failureOutcomes);
        }
    }

    triggerMessageError(workerIndex: number, error: string) {
        this.messageErrors.push(`Worker ${workerIndex}: ${error}`);
    }

    getNextPendingJob(): SubmittedJob | null {
        for (const batch of this.pendingBatches.values()) {
            for (const job of batch.jobs) {
                if (!this.completedJobs.some(c => c.jobId === job.jobId)) {
                    return job;
                }
            }
        }
        return null;
    }

    getPendingJobs(): SubmittedJob[] {
        const pending: SubmittedJob[] = [];
        for (const batch of this.pendingBatches.values()) {
            for (const job of batch.jobs) {
                if (!this.completedJobs.some(c => c.jobId === job.jobId)) {
                    pending.push(job);
                }
            }
        }
        return pending;
    }

    clear() {
        this.submittedJobs = [];
        this.completedJobs = [];
        this.transactionMessages = [];
        this.workerErrors = [];
        this.messageErrors = [];
        this.pendingBatches.clear();
        this.batchHistory.clear();
    }

    terminate() {
        this.clear();
    }

    handleMainMessage(message: IndustryMainToWorkerMessage) {
        if (message.type === "commit" || message.type === "abort") {
            this.transactionMessages.push({
                type: message.type,
                batchId: message.batchId,
                jobIds: message.jobIds,
            });
        }
    }

    private generateDefaultOutcomes(jobs: SubmittedJob[]): IndustryWorkerOutcome[] {
        return jobs.map(job => {
            const patch = this.defaultPatch ?? {
                entityId: job.entityId,
                tick: job.simulationTick,
            };
            return {
                jobId: job.jobId,
                entityId: job.entityId,
                simulationTick: job.simulationTick,
                status: "success" as const,
                patch,
            };
        });
    }
}

export function createFakeWorkerPool(): FakeIndustryWorkerPool {
    return new FakeIndustryWorkerPool();
}