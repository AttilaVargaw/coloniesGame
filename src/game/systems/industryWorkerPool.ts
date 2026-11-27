import type { IndustryTickInput } from "../workers/IndustryTickInput";
import type { IndustryWorkerOutcome, IndustryWorkerToMainMessage, IndustryMainToWorkerMessage, IndustryWorkerBatchMessage } from "../workers/IndustryWorkerMessages";
import Worker from "../workers/industryTick.worker.ts?worker";

export interface WorkerPoolCallbacks {
    onOutcomes: (outcomes: IndustryWorkerOutcome[]) => void;
    onError?: (message: string) => void;
}

interface PendingBatch {
    batchId: string;
    expectedJobIds: Set<string>;
    jobToWorkerIndex: Map<string, number>;
    receivedOutcomes: IndustryWorkerOutcome[];
    resolved: boolean;
    timeoutId: ReturnType<typeof setTimeout> | null;
}

interface WorkerState {
    worker: Worker;
    currentBatchId: string | null;
    active: boolean;
}

const BATCH_TIMEOUT_MS = 30000;

export class IndustryWorkerPool {
    private workers: WorkerState[] = [];
    private pendingBatches: Map<string, PendingBatch> = new Map();
    private callbacks: WorkerPoolCallbacks;
    private workerCount: number;
    private started = false;
    private nextBatchSequence = 1;

    constructor(options: {
        workerCount?: number;
        callbacks: WorkerPoolCallbacks;
    }) {
        this.callbacks = options.callbacks;
        this.workerCount = options.workerCount || Math.min(navigator.hardwareConcurrency || 4, 8);
    }

    start() {
        if(this.started) return;
        this.started = true;

        for(let i = 0; i < this.workerCount; i++) {
            const worker = new Worker();
            const state: WorkerState = {
                worker,
                currentBatchId: null,
                active: true,
            };

            worker.onmessage = (event) => this.handleMessage(i, event);
            worker.onerror = (event) => {
                console.error(`Industry worker ${i} error:`, event.message);
                this.callbacks.onError?.(event.message);
                this.handleWorkerError(i, event.message);
            };
            worker.onmessageerror = (event) => {
                console.error(`Industry worker ${i} message error:`, event);
                this.callbacks.onError?.(`Worker ${i} message error`);
                this.handleWorkerError(i, "messageerror");
            };

            this.workers.push(state);
        }
    }

    tick(industries: IndustryTickInput[]) {
        if(!this.started) this.start();

        const batchId = `batch-${this.nextBatchSequence++}`;
        const expectedJobIds = new Set<string>();
        const jobToWorkerIndex = new Map<string, number>();

        const workerBatches: IndustryTickInput[][] = Array.from({ length: this.workerCount }, () => []);

        for(const industry of industries) {
            expectedJobIds.add(industry.jobId);
            const hash = IndustryWorkerPool.hashString(industry.entityId);
            const workerIndex = ((hash % this.workerCount) + this.workerCount) % this.workerCount;
            workerBatches[workerIndex].push(industry);
            jobToWorkerIndex.set(industry.jobId, workerIndex);
        }

        const pendingBatch: PendingBatch = {
            batchId,
            expectedJobIds,
            jobToWorkerIndex,
            receivedOutcomes: [],
            resolved: false,
            timeoutId: null,
        };

        pendingBatch.timeoutId = setTimeout(() => {
            this.handleBatchTimeout(batchId);
        }, BATCH_TIMEOUT_MS);

        this.pendingBatches.set(batchId, pendingBatch);

        for(let i = 0; i < this.workerCount; i++) {
            const state = this.workers[i];
            if(!state.active) continue;

            state.currentBatchId = batchId;
            const jobs = workerBatches[i].map(input => ({
                jobId: input.jobId,
                entityId: input.entityId,
                simulationTick: input.tick,
                input,
            }));

            const message: IndustryWorkerBatchMessage = {
                type: "tick",
                batchId,
                jobs,
            };

            try {
                state.worker.postMessage(message);
            } catch(err) {
                console.error(`Failed to post message to worker ${i}:`, err);
                this.handleWorkerError(i, `postMessage failed: ${err}`);
            }
        }
    }

    private handleMessage(workerIndex: number, event: MessageEvent<IndustryWorkerToMainMessage>) {
        if(event.data.type !== "result") return;

        const { batchId, outcomes } = event.data;
        const batch = this.pendingBatches.get(batchId);

        if(!batch) {
            console.warn(`Received result for unknown batch ${batchId}`);
            return;
        }

        if(batch.resolved) {
            console.warn(`Batch ${batchId} already resolved, ignoring duplicate response`);
            return;
        }

        const workerState = this.workers[workerIndex];
        if(workerState.currentBatchId !== batchId) {
            console.warn(`Worker ${workerIndex} responded to stale batch ${batchId}, current: ${workerState.currentBatchId}`);
            return;
        }

        for(const outcome of outcomes) {
            if(!batch.expectedJobIds.has(outcome.jobId)) {
                console.warn(`Batch ${batchId} received unexpected jobId ${outcome.jobId}`);
                continue;
            }

            if(batch.receivedOutcomes.some(o => o.jobId === outcome.jobId)) {
                console.warn(`Batch ${batchId} received duplicate outcome for job ${outcome.jobId}`);
                continue;
            }

            batch.receivedOutcomes.push(outcome);
            batch.expectedJobIds.delete(outcome.jobId);
        }

        if(batch.expectedJobIds.size === 0) {
            this.resolveBatch(batchId);
        }
    }

    private resolveBatch(batchId: string) {
        const batch = this.pendingBatches.get(batchId);
        if(!batch || batch.resolved) return;

        batch.resolved = true;
        if(batch.timeoutId) {
            clearTimeout(batch.timeoutId);
            batch.timeoutId = null;
        }
        this.pendingBatches.delete(batchId);

        const successfulJobIds: string[] = [];
        const failedJobIds: string[] = [];

        for(const outcome of batch.receivedOutcomes) {
            if(outcome.status === "success") {
                successfulJobIds.push(outcome.jobId);
            } else {
                failedJobIds.push(outcome.jobId);
                console.error(`Job ${outcome.jobId} (entity ${outcome.entityId}, tick ${outcome.simulationTick}) failed: ${outcome.error}`);
            }
        }

        this.callbacks.onOutcomes(batch.receivedOutcomes);

        if(successfulJobIds.length > 0) {
            this.sendCommitToWorkers(batchId, successfulJobIds, batch.jobToWorkerIndex);
        }

        if(failedJobIds.length > 0) {
            this.sendAbortToWorkers(batchId, failedJobIds, batch.jobToWorkerIndex);
        }
    }

    private sendCommitToWorkers(batchId: string, jobIds: string[], jobToWorkerIndex: Map<string, number>) {
        const jobsByWorker = new Map<number, string[]>();
        for(const jobId of jobIds) {
            const workerIndex = jobToWorkerIndex.get(jobId);
            if(workerIndex !== undefined) {
                const arr = jobsByWorker.get(workerIndex) || [];
                arr.push(jobId);
                jobsByWorker.set(workerIndex, arr);
            }
        }

        for(const [workerIndex, workerJobIds] of jobsByWorker) {
            const state = this.workers[workerIndex];
            if(!state.active || state.currentBatchId !== batchId) continue;

            const message: IndustryMainToWorkerMessage = {
                type: "commit",
                batchId,
                jobIds: workerJobIds,
            };

            try {
                state.worker.postMessage(message);
            } catch(err) {
                console.error(`Failed to send commit to worker ${workerIndex}:`, err);
            }
        }
    }

    private sendAbortToWorkers(batchId: string, jobIds: string[], jobToWorkerIndex: Map<string, number>) {
        const jobsByWorker = new Map<number, string[]>();
        for(const jobId of jobIds) {
            const workerIndex = jobToWorkerIndex.get(jobId);
            if(workerIndex !== undefined) {
                const arr = jobsByWorker.get(workerIndex) || [];
                arr.push(jobId);
                jobsByWorker.set(workerIndex, arr);
            }
        }

        for(const [workerIndex, workerJobIds] of jobsByWorker) {
            const state = this.workers[workerIndex];
            if(!state.active || state.currentBatchId !== batchId) continue;

            const message: IndustryMainToWorkerMessage = {
                type: "abort",
                batchId,
                jobIds: workerJobIds,
            };

            try {
                state.worker.postMessage(message);
            } catch(err) {
                console.error(`Failed to send abort to worker ${workerIndex}:`, err);
            }
        }
    }

    private handleBatchTimeout(batchId: string) {
        const batch = this.pendingBatches.get(batchId);
        if(!batch || batch.resolved) return;

        console.error(`Batch ${batchId} timed out after ${BATCH_TIMEOUT_MS}ms`);
        batch.resolved = true;
        this.pendingBatches.delete(batchId);

        for(const jobId of batch.expectedJobIds) {
            this.callbacks.onOutcomes([{
                jobId,
                entityId: "unknown",
                simulationTick: -1,
                status: "failure",
                error: `Batch ${batchId} timed out`,
            }]);
        }

        this.terminate();
    }

    private handleWorkerError(workerIndex: number, error: string) {
        const state = this.workers[workerIndex];
        if(!state.active) return;

        state.active = false;
        const batchId = state.currentBatchId;
        if(batchId) {
            const batch = this.pendingBatches.get(batchId);
            if(batch && !batch.resolved) {
                console.error(`Worker ${workerIndex} crashed, failing batch ${batchId}`);
                for(const jobId of batch.expectedJobIds) {
                    this.callbacks.onOutcomes([{
                        jobId,
                        entityId: "unknown",
                        simulationTick: -1,
                        status: "failure",
                        error: `Worker ${workerIndex} crashed: ${error}`,
                    }]);
                }
                this.resolveBatch(batchId);
            }
        }

        const activeWorkers = this.workers.filter(w => w.active).length;
        if(activeWorkers === 0) {
            console.error("All workers crashed, terminating pool");
            this.terminate();
        }
    }

    private static hashString(str: string): number {
        let hash = 0;
        for(let i = 0; i < str.length; i++) {
            hash = ((hash << 5) - hash) + str.charCodeAt(i);
            hash |= 0;
        }
        return hash;
    }

    terminate() {
        for(const state of this.workers) {
            if(state.worker) {
                state.worker.terminate();
            }
        }
        this.workers.length = 0;
        this.started = false;

        for(const [, batch] of this.pendingBatches) {
            if(batch.timeoutId) {
                clearTimeout(batch.timeoutId);
            }
        }
        this.pendingBatches.clear();
    }
}