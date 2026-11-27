import { IndustryComponent } from "@game/components/industryComponent";
import { IndustryNode } from "@game/systems/IndustryNode";
import { SystemWithNodes } from "@engine/systems/system";
import { DayPassedEvent, IndustryUpdatedEvent } from "@/engine/lib/events";
import { IndustryTickCompletedEvent } from "@/engine/lib/events/IndustryTickCompletedEvent";
import { Engine } from "@/engine/core/engine";
import { Entity } from "@/engine/entities/entity";
import { Goods, basePrices } from "../data/Goods";
import { Population, PopulationBreakdown } from "../data/Population";
import type { IndustryTickPatch, RecordPatch } from "../workers/IndustryTickPatch";
import type { IndustryTickInput } from "../workers/IndustryTickInput";
import type { SectorResult } from "../systems/generateIndustrialSector";
import { IndustryWorkerPool } from "./industryWorkerPool";
import { MarketPriceSystem } from "./MarketPriceSystem";
import type { IndustrialSectors } from "../components/Factories";
import { laws } from "./laws";
import { PriceSnapshot } from "../workers/IndustryTickInput";
import { industrySectorBlueprints } from "./sectorBlueprints";
import { generateJobId } from "../workers/IndustryWorkerMessages";
import { computeTickStateHash, computeDetailedStateHash } from "../workers/tickStateHash";

export class IndustrySystem extends SystemWithNodes<IndustryNode> {
    // eslint-disable-next-line class-methods-use-this,no-empty-function
    protected updateNode(_node: IndustryNode, _dT?: number): void {
    }

    private workerPool: IndustryWorkerPool | null = null;
    private tickCounter = 0;
    private latestAppliedTick = new Map<string, number>();
    private inFlightTicks = new Map<string, number>();
    private inFlightJobIds = new Map<string, string>();
    private targetTicks = new Map<string, number>();
    private retryCount = new Map<string, number>();
    private readonly MAX_RETRIES = 3;

    // Queue for deferred tick scheduling to avoid reentrancy
    private pendingTicksQueue: IndustryTickInput[] = [];
    private isProcessingOutcomes = false;

    private ensureWorkerPool() {
        if(!this.workerPool) {
            this.workerPool = new IndustryWorkerPool({
                workerCount: Math.min(navigator.hardwareConcurrency || 4, 8),
                callbacks: {
                    onOutcomes: this.handleWorkerOutcomes,
                    onError: (message) => console.error("Industry worker pool error:", message),
                },
            });
            this.workerPool.start();
        }
    }

    private getPriceSnapshot(entityId: string): PriceSnapshot {
        const marketPriceSystem = this.engine?.getSystem(MarketPriceSystem);
        if(!marketPriceSystem) {
            // Fallback to base prices if MarketPriceSystem not registered
            return {
                entityId,
                sourceTick: 0,
                effectiveTick: 1,
                prices: { ...basePrices },
            };
        }
        const committed = marketPriceSystem.getCommittedPrices(entityId);
        if(committed) {
            return {
                entityId: committed.entityId,
                sourceTick: committed.sourceTick,
                effectiveTick: committed.effectiveTick,
                prices: committed.prices,
            };
        }
        return {
            entityId,
            sourceTick: 0,
            effectiveTick: 1,
            prices: { ...basePrices },
        };
    }

    private queueTick(
        entity: Entity,
        industry: IndustryComponent,
        tick: number,
        industriesToTick: IndustryTickInput[]
    ) {
        // Initialize new colonies at tick 0 (will process tick 1 first)
        if (!this.latestAppliedTick.has(entity.id)) {
            this.latestAppliedTick.set(entity.id, 0);
        }
        const jobId = generateJobId();
        this.inFlightTicks.set(entity.id, tick);
        this.inFlightJobIds.set(entity.id, jobId);

        const techMultipliers: Record<keyof IndustrialSectors, number> = {} as Record<keyof IndustrialSectors, number>;
        const capitalStock: Record<keyof IndustrialSectors, Partial<Goods>> = {} as Record<keyof IndustrialSectors, Partial<Goods>>;
        const money = industry.money;

        const bannedSectors = new Set<keyof IndustrialSectors>();
        const lawMultiplier: Record<keyof IndustrialSectors, number> = {} as Record<keyof IndustrialSectors, number>;
        for (const sectorKey of industry.activeSectors) {
            lawMultiplier[sectorKey] = 1;
        }
        for (const lawId of industry.activeLaws) {
            const law = laws.get(lawId);
            if (!law) continue;
            for (const effect of law.effects) {
                if (effect.type === "disable_sector" && effect.sector) {
                    bannedSectors.add(effect.sector as keyof IndustrialSectors);
                }
                if (effect.type === "efficiency_penalty" && effect.sector) {
                    const s = effect.sector as keyof IndustrialSectors;
                    lawMultiplier[s] = (lawMultiplier[s] ?? 1) * effect.value;
                }
            }
        }
        const effectiveActiveSectors = new Set([...industry.activeSectors].filter(s => !bannedSectors.has(s)));

        // Calculate governance capacity and demand
        let governanceCapacity = 0;
        let totalGovernanceDemand = 0;
        let lawEnforcementCapacity = 0;
        let totalLawEnforcementDemand = 0;
        let defenseCapacity = 0;
        let totalDefenseDemand = 0;
        for (const sectorKey of effectiveActiveSectors) {
            const blueprint = industrySectorBlueprints.get(sectorKey);
            if (blueprint) {
                if (blueprint.governanceCapacity) {
                    governanceCapacity += blueprint.governanceCapacity;
                }
                totalGovernanceDemand += blueprint.governanceDemand ?? 0;
                if (blueprint.lawEnforcementCapacity) {
                    lawEnforcementCapacity += blueprint.lawEnforcementCapacity;
                }
                totalLawEnforcementDemand += blueprint.lawEnforcementDemand ?? 0;
                if (blueprint.defenseCapacity) {
                    defenseCapacity += blueprint.defenseCapacity;
                }
                totalDefenseDemand += blueprint.defenseDemand ?? 0;
            }
        }

        for (const sectorKey of effectiveActiveSectors) {
            techMultipliers[sectorKey] = (industry.techMultipliers[sectorKey] ?? 1) * (lawMultiplier[sectorKey] ?? 1);
            capitalStock[sectorKey] = industry.capitalStock[sectorKey] ?? {};
        }

        industriesToTick.push({
            entityId: entity.id,
            jobId,
            activeSectors: effectiveActiveSectors,
            goods: industry.goods,
            population: industry.population,
            techMultipliers,
            capitalStock,
            money,
            settlementType: industry.settlementType,
            allowedSectors: [...effectiveActiveSectors],
            workerEfficiencyMultipliers: industry.workerEfficiencyMultipliers,
            materialRequirementMultipliers: industry.materialRequirementMultipliers,
            capitalMultipliers: industry.capitalMultipliers,
            selectedMethod: industry.selectedMethod,
            colonyTreasury: industry.colonyTreasury,
            sectorInvestment: industry.sectorInvestment,
            activeLaws: industry.activeLaws,
            tick,
            producerInventories: industry.producerInventories ?? {},
            prices: this.getPriceSnapshot(entity.id),
            governanceCapacity,
            totalGovernanceDemand,
            lawEnforcementCapacity,
            totalLawEnforcementDemand,
            defenseCapacity,
            totalDefenseDemand,
        });
    }

    instantSubscriptions = new Set<(node: IndustryComponent) => void>()

    subscribeToInstantUpdate(fn: (node: IndustryComponent) => void) {
        this.instantSubscriptions.add(fn)
    }

    unsubscribeToInstantUpdate(fn: (node: IndustryComponent) => void) {
        this.instantSubscriptions.delete(fn)
    }

    private handleWorkerOutcomes = (outcomes: Array<{
        jobId: string;
        entityId: string;
        simulationTick: number;
        status: "success" | "failure";
        patch?: IndustryTickPatch;
        error?: string;
    }>) => {
        console.log(`[handleWorkerOutcomes] system=${this.tickCounter} received ${outcomes.length} outcomes: ${outcomes.map(o => `${o.entityId}:${o.simulationTick}:${o.jobId}`).join(', ')}`);
        const outcomesByEntity = new Map<string, typeof outcomes[0]>();
        for (const outcome of outcomes) {
            if (outcomesByEntity.has(outcome.entityId)) {
                console.warn(`[handleWorkerOutcomes] DUPLICATE outcome for entity: ${outcome.entityId} existing: ${outcomesByEntity.get(outcome.entityId)?.jobId} new: ${outcome.jobId}`);
            }
            outcomesByEntity.set(outcome.entityId, outcome);
        }

        const nextTicksToProcess: IndustryTickInput[] = [];
        const processedEntities = new Set<string>();
        console.log(`[handleWorkerOutcomes] system=${this.tickCounter} nodes: ${Array.from(this.nodes).map(n => n.entity.id).join(', ')}`);
        const nodeArray = Array.from(this.nodes);
        console.log(`[handleWorkerOutcomes] system=${this.tickCounter} nodeArray length: ${nodeArray.length}`);
        for (let i = 0; i < nodeArray.length; i++) {
            console.log(`[handleWorkerOutcomes] system=${this.tickCounter} loop iteration i=${i}, nodeArray.length=${nodeArray.length}`);
            const { entity, industry } = nodeArray[i];
            console.log(`[handleWorkerOutcomes] system=${this.tickCounter} i=${i} entity=${entity.id}`);
            if (processedEntities.has(entity.id)) {
                console.warn(`[handleWorkerOutcomes] Skipping duplicate entity in node list: ${entity.id}`);
                continue;
            }
            processedEntities.add(entity.id);
            console.log(`[handleWorkerOutcomes] system=${this.tickCounter} processing entity=${entity.id}, hasOutcome=${outcomesByEntity.has(entity.id)}`);
            const outcome = outcomesByEntity.get(entity.id);
            const inFlightTick = this.inFlightTicks.get(entity.id);
            const inFlightJobId = this.inFlightJobIds.get(entity.id);

            if (!outcome) {
                // No outcome for this entity
                if (inFlightTick !== undefined) {
                    console.warn(`Entity ${entity.id} missing outcome for in-flight tick ${inFlightTick}`);
                    this.handleFailedJob(entity, industry, inFlightTick, nextTicksToProcess);
                }
                continue;
            }

            // Verify job ID matches
            if (inFlightJobId !== undefined && inFlightJobId !== outcome.jobId) {
                console.warn(`Outcome jobId ${outcome.jobId} doesn't match in-flight jobId ${inFlightJobId} for ${entity.id}`);
                // This is a stale outcome - ignore it
                continue;
            }

            if (outcome.status === "failure") {
                console.error(`Job ${outcome.jobId} for entity ${entity.id} failed: ${outcome.error}`);
                this.handleFailedJob(entity, industry, inFlightTick ?? outcome.simulationTick, nextTicksToProcess);
                continue;
            }

            // Success case
            const patch = outcome.patch!;

            // Verify tick matches
            if (inFlightTick !== undefined && inFlightTick !== patch.tick) {
                console.warn(`Patch tick ${patch.tick} doesn't match in-flight tick ${inFlightTick} for ${entity.id}`);
                this.handleFailedJob(entity, industry, inFlightTick, nextTicksToProcess);
                continue;
            }

            // Validate tick progression - accept any forward tick, reject stale/duplicate
            const lastAppliedTick = this.latestAppliedTick.get(entity.id) ?? 0;

            if (patch.tick <= lastAppliedTick) {
                console.log(`Patch rejected for ${entity.id}: stale tick ${patch.tick} (already at ${lastAppliedTick})`);
                this.handleFailedJob(entity, industry, inFlightTick ?? patch.tick, nextTicksToProcess);
                continue;
            }

            // Accept forward progression (could be next tick or catch-up)
            if (patch.tick > lastAppliedTick + 1) {
                console.warn(`Patch for ${entity.id} skips from tick ${lastAppliedTick} to ${patch.tick}, accepting anyway`);
            }

            // Valid patch - apply it
            this.applyPatchAndScheduleNext(entity, industry, patch, nextTicksToProcess);
        }

        // Also clear in-flight for any entities that had outcomes but weren't in nodes (e.g. removed)
        for (const outcome of outcomes) {
            if (!this.nodes.some(n => n.entity.id === outcome.entityId)) {
                this.inFlightTicks.delete(outcome.entityId);
                this.inFlightJobIds.delete(outcome.entityId);
                this.targetTicks.delete(outcome.entityId);
                this.latestAppliedTick.delete(outcome.entityId);
                this.retryCount.delete(outcome.entityId);
            }
        }

        // Queue next ticks instead of calling tick() directly to avoid reentrancy
        // This matches the async nature of the real worker pool
        if (nextTicksToProcess.length > 0) {
            this.pendingTicksQueue.push(...nextTicksToProcess);
        }

        // Process queued ticks after current call completes
        if (!this.isProcessingOutcomes) {
            this.isProcessingOutcomes = true;
            Promise.resolve().then(() => {
                this.isProcessingOutcomes = false;
                this.processPendingTicks();
            });
        }
    };

    private processPendingTicks() {
        if (this.pendingTicksQueue.length === 0) return;
        
        const ticksToProcess = [...this.pendingTicksQueue];
        this.pendingTicksQueue = [];
        console.log(`[processPendingTicks] system=${this.tickCounter} processing ${ticksToProcess.length} queued ticks: ${ticksToProcess.map(i => `${i.entityId}:${i.tick}`).join(', ')}`);
        this.workerPool?.tick(ticksToProcess);
    }

    private applyPatchAndScheduleNext(
        entity: Entity,
        industry: IndustryComponent,
        patch: IndustryTickPatch,
        industriesToTick: IndustryTickInput[]
    ) {
        applyPatch(industry, patch);
        this.latestAppliedTick.set(entity.id, patch.tick);
        this.engine?.reindexEntity(entity);

        // Compute hash of committed state for determinism tracking
        const committedState = this.extractCommittedState(entity, industry);
        const { hash, json } = computeDetailedStateHash(committedState);
        console.log(`[DETERMINISM COMMITTED] tick=${patch.tick} entityId=${entity.id} hash=${hash}`);

        // Emit tick-completed event with metrics for economic history
        if (patch.metrics) {
            this.engine?.dispatchEvent(
                new IndustryTickCompletedEvent({
                    entity,
                    tick: patch.tick,
                    metrics: patch.metrics,
                })
            );
        }

        // Emit general update event for UI/reactivity
        for (const handler of this.instantSubscriptions) {
            handler(industry)
        }
        this.engine?.dispatchEvent(new IndustryUpdatedEvent(entity));

        // Clear in-flight state and retry count on success
        this.inFlightTicks.delete(entity.id);
        this.inFlightJobIds.delete(entity.id);
        this.retryCount.delete(entity.id);

        // Schedule next tick if entity is behind target
        this.scheduleNextTickIfNeeded(entity, industry, industriesToTick);
    }

    private extractCommittedState(entity: Entity, industry: IndustryComponent): any {
        return {
            entityId: entity.id,
            tick: this.latestAppliedTick.get(entity.id),
            goods: { ...industry.goods },
            population: { ...industry.population },
            money: { ...industry.money },
            colonyTreasury: industry.colonyTreasury,
            sectorInvestment: { ...industry.sectorInvestment },
            capitalStock: JSON.parse(JSON.stringify(industry.capitalStock)),
            activeSectors: Array.from(industry.activeSectors),
            activeLaws: Array.from(industry.activeLaws),
            techMultipliers: { ...industry.techMultipliers },
            wages: { ...industry.wages },
            sectorProfits: { ...industry.sectorProfits },
            sectorRevenue: { ...industry.sectorRevenue },
            sectorLaborCosts: { ...industry.sectorLaborCosts },
            sectorInputCosts: { ...industry.sectorInputCosts },
            sectorUtilization: { ...industry.sectorUtilization },
            sectorStopReason: { ...industry.sectorStopReason },
        };
    }

private handleFailedJob(
        entity: Entity,
        industry: IndustryComponent,
        failedTick: number,
        industriesToTick: IndustryTickInput[]
    ) {
        // If entity has already advanced past this tick, don't retry
        const lastAppliedTick = this.latestAppliedTick.get(entity.id) ?? 0;
        if (failedTick <= lastAppliedTick) {
            console.log(`Entity ${entity.id} already at tick ${lastAppliedTick}, not retrying failed tick ${failedTick}`);
            this.inFlightTicks.delete(entity.id);
            this.inFlightJobIds.delete(entity.id);
            this.retryCount.delete(entity.id);
            this.scheduleNextTickIfNeeded(entity, industry, industriesToTick);
            return;
        }

        // Clear the failed in-flight state
        this.inFlightTicks.delete(entity.id);
        this.inFlightJobIds.delete(entity.id);

        const retries = (this.retryCount.get(entity.id) ?? 0) + 1;
        this.retryCount.set(entity.id, retries);

        if (retries > this.MAX_RETRIES) {
            console.error(`Entity ${entity.id} exceeded max retries (${this.MAX_RETRIES}) for tick ${failedTick}. Giving up.`);
            this.retryCount.delete(entity.id);
            return;
        }

        console.log(`Retrying entity ${entity.id} for tick ${failedTick} (attempt ${retries}/${this.MAX_RETRIES})`);
        this.queueTick(entity, industry, failedTick, industriesToTick);
    }

    private scheduleNextTickIfNeeded(
        entity: Entity,
        industry: IndustryComponent,
        industriesToTick: IndustryTickInput[]
    ) {
        const lastAppliedTick = this.latestAppliedTick.get(entity.id) ?? 0;
        const targetTick = this.targetTicks.get(entity.id) ?? lastAppliedTick;
        const nextTick = lastAppliedTick + 1;

        if (nextTick <= targetTick) {
            this.queueTick(entity, industry, nextTick, industriesToTick);
        } else {
            // Entity has caught up to target
            this.targetTicks.delete(entity.id);
        }
    }

    private onDayPassed = () => {
        this.ensureWorkerPool();
        this.tickCounter++;

        console.log("start update")

        // Clean up tracking for entities that no longer exist
        const currentEntityIds = new Set(this.nodes.map(n => n.entity.id));
        for (const entityId of this.inFlightTicks.keys()) {
            if (!currentEntityIds.has(entityId)) {
                this.inFlightTicks.delete(entityId);
                this.inFlightJobIds.delete(entityId);
                this.targetTicks.delete(entityId);
                this.latestAppliedTick.delete(entityId);
                this.retryCount.delete(entityId);
            }
        }
        for (const entityId of this.targetTicks.keys()) {
            if (!currentEntityIds.has(entityId)) {
                this.targetTicks.delete(entityId);
                this.latestAppliedTick.delete(entityId);
                this.retryCount.delete(entityId);
            }
        }
        for (const entityId of this.latestAppliedTick.keys()) {
            if (!currentEntityIds.has(entityId)) {
                this.latestAppliedTick.delete(entityId);
                this.retryCount.delete(entityId);
            }
        }
        // Clean up orphaned retry counts
        for (const entityId of this.retryCount.keys()) {
            if (!currentEntityIds.has(entityId)) {
                this.retryCount.delete(entityId);
            }
        }
        // Clean up orphaned job IDs
        for (const entityId of this.inFlightJobIds.keys()) {
            if (!currentEntityIds.has(entityId)) {
                this.inFlightJobIds.delete(entityId);
            }
        }

        // Update target tick for all entities
        for (const { entity } of this.nodes) {
            this.targetTicks.set(entity.id, this.tickCounter);
        }

        // Schedule next tick for entities not currently in flight
        const industriesToTick: IndustryTickInput[] = [];
        for (const { entity, industry } of this.nodes) {
            if (!this.inFlightTicks.has(entity.id)) {
                const nextTick = (this.latestAppliedTick.get(entity.id) ?? 0) + 1;
                const targetTick = this.targetTicks.get(entity.id) ?? nextTick;
                
                if (nextTick <= targetTick) {
                    this.queueTick(entity, industry, nextTick, industriesToTick);
                }
            }
        }

        this.workerPool?.tick(industriesToTick);
    };

    removeFromEngine(): this {
        if(this.workerPool) {
            this.workerPool.terminate();
            this.workerPool = null;
        }
        this.engine?.unregisterNodeType(IndustryNode);
        this.engine?.unsubscribe(DayPassedEvent, this.onDayPassed);
        this.instantSubscriptions.clear()
        super.removeFromEngine();
        return this;
    }

    addToEngine(engine: Engine): this {
        super.addToEngine(engine);
        engine.registerNodeType(
            IndustryNode,
            new Set([IndustryComponent]),
            (entity) => new IndustryNode(entity.getComponent(IndustryComponent)!, entity)
        ).subscribe(DayPassedEvent, this.onDayPassed);

        // Reindex existing entities that have IndustryComponent
        for(const entity of engine.getAllEntities()) {
            if(entity.getComponent(IndustryComponent)) {
                engine.reindexEntity(entity);
            }
        }

        this.nodes = engine.getNodeList(IndustryNode);
        return this;
    }
}

function applyPatch(industry: IndustryComponent, patch: IndustryTickPatch) {
    // Patch.goods already contains the final goods state from finalizeGoods (including consumption)
    // Just merge it directly - no need to recompute non-cumulative goods
    applyRecordPatch(industry.goods, patch.goods);

    applyRecordPatch(industry.goodsRequirements, patch.goodsRequirements);
    applyRecordPatch(industry.goodsProduction, patch.goodsProduction);
    applyRecordPatch(industry.sectorProfits, patch.sectorProfits);
    applyRecordPatch(industry.sectorRevenue, patch.sectorRevenue);
    applyRecordPatch(industry.sectorLaborCosts, patch.sectorLaborCosts);
    applyRecordPatch(industry.sectorInputCosts, patch.sectorInputCosts);
    applyRecordPatch(industry.populationProfits, patch.populationProfits);
    applyRecordPatch(industry.wages, patch.wages);
    applyRecordPatch(industry.sectorUtilization, patch.sectorUtilization);
    applyRecordPatch(industry.sectorStopReason, patch.sectorStopReason);
    applyRecordPatch(industry.capitalStock, patch.capitalStock);
    applyRecordPatch(industry.money, patch.money);
    if (patch.colonyTreasury !== undefined) {
        industry.colonyTreasury = patch.colonyTreasury;
    }
    if (patch.householdMoney !== undefined) {
        industry.householdMoney = patch.householdMoney;
    }

    applyWorkerRecordPatch(industry.workingWorkers, patch.workingWorkers);
    applyWorkerRecordPatch(industry.freeWorkers, patch.freeWorkers);

    applyPopulationPatch(industry, patch.populationUpdates);

    applySectorResultsPatch(industry, patch.sectorResults, patch.sectorProfits?.updates);
}

function applyRecordPatch<T extends Record<string, any>>(
    target: T,
    patch?: RecordPatch<T>
): void {
    if (!patch) return;

    for (const key of patch.deletedKeys) {
        delete target[key as keyof T];
    }

    for (const key in patch.updates) {
        const value = patch.updates[key as keyof T];
        if (value !== undefined) {
            target[key as keyof T] = value;
        }
    }
}

function applyWorkerRecordPatch(
    target: Record<keyof Population, PopulationBreakdown>,
    patch?: RecordPatch<Population>
): void {
    if (!patch) return;

    for (const key of patch.deletedKeys) {
        // For workers, we don't delete the entire population group, just reset it
        const k = key as keyof Population;
        target[k] = { number: 0, wealth: 0, wealthLevel: 0, qol: 0, expectedQol: 0, populationChange: 0, mortality: 0, salary: 0, birthRate: 0 };
    }

    for (const key in patch.updates) {
        const update = patch.updates[key as keyof Population];
        if (!update) continue;
        const k = key as keyof Population;
        target[k] = {
            ...target[k],
            ...update,
        };
    }
}

function applyPopulationPatch(
    industry: IndustryComponent,
    updates: Partial<Record<keyof Population, {
        qol?: number
        expectedQol?: number
        populationChange?: number
        wealth?: number
        number?: number
        requirements?: Partial<Goods>
    }>> | undefined
) {
    if(!updates) return

    for(const [key, update] of Object.entries(updates)) {
        const pop = industry.population[key as keyof Population]
        if(!pop) continue

        if(update.qol !== undefined) pop.qol = update.qol
        if(update.expectedQol !== undefined) pop.expectedQol = update.expectedQol
        if(update.populationChange !== undefined) pop.populationChange = update.populationChange
        if(update.wealth !== undefined) pop.wealth = update.wealth
        if(update.number !== undefined) pop.number = update.number

        if(update.requirements !== undefined) {
            industry.populationRequirements[key as keyof Population] = update.requirements;
        }
    }
}

function applySectorResultsPatch(
    industry: IndustryComponent,
    results: { changed: Record<string, SectorResult>; removed: string[] } | undefined,
    sectorProfits: Record<string, number> | undefined
) {
    if(!results) {
        return
    }

    for(const [name, sector] of Object.entries(results.changed)) {
        industry.sectorResults.set(name, sector)
    }
    for(const name of results.removed) {
        industry.sectorResults.delete(name)
    }

    if(sectorProfits) {
        for(const [name, profit] of Object.entries(sectorProfits)) {
            industry.sectorProfits[name as keyof IndustrialSectors] = profit
        }
    }
}
