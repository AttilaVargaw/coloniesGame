import { industrySectorBlueprints } from "../systems/sectorBlueprints";
import { Goods, NON_CUMULATING_GOODS, basePrices } from "../data/Goods";
import { Population, PopulationBreakdown } from "../data/Population";
import { createEmptyWarehouse } from "../factories/createStarterWarehouse";
import type { IndustrialSectors } from "../components/Factories";
import type { SectorBid } from "./SectorBid";
import type { IndustryTickInput } from "./IndustryTickInput";
import type { IndustryTickPatch, RecordPatch } from "./IndustryTickPatch";
import type { IndustryTickResult } from "./IndustryTickResult";
import { shallowDiff } from "./shallowDiff";
import { populationDiff } from "./populationDiff";
import { populationUpdateDiff } from "./populationUpdateDiff";
import { buildSectorBid } from "./buildSectorBid";
import { executeNonCumulativeFlow } from "./nonCumulativeFlow";
import { buildSectorResultsPatch } from "./sectorResultsPatch";
import { buildAdjustedSalaries, updateWageMemory } from "./wageSystem";
import { processCapital } from "./capitalSystem";
import { createSectorTree, buildBlackboard } from "../systems/sectorBehaviorTree/sectorTree";
import { createIndustryTree } from "./industryBehaviorTree/industryTree";
import { defaultIndustryBlackboard } from "./industryBehaviorTree/industryBT";
import { computePopulationConsumption, buySectorInputs, pruneMemory, trySetPatchField, computeMarketRatios, distributeSectorInputRevenue, computeMinimumEssentialLabor, allocateLaborTwoStage, ESSENTIAL_SERVICE_SECTORS } from "./industryTickHelpers";
import { nearlyEqual, TOLERANCE, tolOf } from "@lib/tolerance";
import { allocateGoods } from "./goodsAllocation";
import { allocateBudget } from "./budgetAllocation";
import { allocatePopulationSales, TransactionLedger } from "./transactionLedger";
import { settleProvenance } from "./provenanceSettlement";
import { computeDeprivation, computeMortalityRates, applyMortality } from "./demographics";
import { SectorDecisions } from "../systems/sectorBehaviorTree/bt";
import type { IndustryWorkerJob, IndustryWorkerOutcome, IndustryWorkerToMainMessage, IndustryMainToWorkerMessage, IndustryWorkerBatchMessage, IndustryWorkerCommitMessage, IndustryWorkerAbortMessage } from "./IndustryWorkerMessages";
import { computeTickStateHash, computeDetailedStateHash } from "./tickStateHash";

const ESSENTIAL_GOODS: (keyof Goods)[] = ["food", "water", "energy", "healthcare", "agriculturalGoods"];

const GOODS_KEYS = Object.keys(basePrices) as (keyof Goods)[];

const lastResults = new Map<string, IndustryTickResult>();
const colonyWageMemory = new Map<string, Partial<Record<keyof Population, number>>>();
const colonyDeprivationMemory = new Map<string, Partial<Record<keyof Goods, number>>>();

const wasteDecayRate = 0.05;
const wastePerPerson = 0.05;

interface PendingWorkerState {
    jobId: string;
    entityId: string;
    simulationTick: number;
    result: IndustryTickResult;
    wageMemory: Partial<Record<keyof Population, number>>;
    deprivation: Partial<Record<keyof Goods, number>>;
}

const pendingStates = new Map<string, PendingWorkerState>();

function processIndustry(
    {
        entityId,
        activeSectors,
        goods,
        population,
        allowedSectors,
        techMultipliers,
        capitalStock,
        money: startingMoney,
        colonyTreasury: startingTreasury,
        settlementType,
        workerEfficiencyMultipliers,
        materialRequirementMultipliers,
        capitalMultipliers,
        selectedMethod,
        tick,
        producerInventories = {},
        prices: priceSnapshot,
        governanceCapacity,
        totalGovernanceDemand,
        lawEnforcementCapacity,
        totalLawEnforcementDemand,
        defenseCapacity,
        totalDefenseDemand,
    }: IndustryTickInput,
    results: Map<string, IndustryTickResult>
): { patch: IndustryTickPatch | null; result: IndustryTickResult | null; wageMemory: Partial<Record<keyof Population, number>>; deprivation: Partial<Record<keyof Goods, number>> } {
    const prices = validatePrices(priceSnapshot.prices);

    const wageMemory = { ...(colonyWageMemory.get(entityId) ?? {}) };
    const adjustedSalaries = buildAdjustedSalaries(wageMemory);

    const allowedSectorsSet = new Set(allowedSectors ?? Array.from(activeSectors));

    const { populationConsumption, desiredConsumptionByPop, populationUpdates } = computePopulationConsumption(
        population,
        adjustedSalaries,
        prices,
    );

    const last = results.get(entityId);
    const previousSectorProfits: Record<string, number> = last?.sectorProfits ?? {};
    const previousSectorRevenue: Record<string, number> = last?.sectorRevenue ?? {};
    const previousSectorLaborCosts: Record<string, number> = last?.sectorLaborCosts ?? {};
    const previousSectorInputCosts: Record<string, number> = last?.sectorInputCosts ?? {};
    const previousSectorUtilization: Record<string, number> = last?.sectorUtilization ?? {};

    const industryBlackboard = defaultIndustryBlackboard(entityId, settlementType);

    for (const name of activeSectors) {
        industryBlackboard.sectorProfits[name] = previousSectorProfits[name] ?? 0;
        industryBlackboard.sectorRevenue[name] = previousSectorRevenue[name] ?? 0;
        industryBlackboard.sectorLaborCosts[name] = previousSectorLaborCosts[name] ?? 0;
        industryBlackboard.sectorUtilization[name] = previousSectorUtilization[name] ?? 0;
        industryBlackboard.totalSectorProfits += previousSectorProfits[name] ?? 0;
        industryBlackboard.totalSectorRevenue += previousSectorRevenue[name] ?? 0;
        industryBlackboard.totalSectorLaborCosts += previousSectorLaborCosts[name] ?? 0;
        industryBlackboard.totalSectorInputCosts += previousSectorInputCosts[name] ?? 0;
    }

    for (const name of activeSectors) {
        industryBlackboard.totalMoney += startingMoney[name] ?? 0;
    }

    const populationEntries = Object.entries(population) as [keyof Population, PopulationBreakdown][];
    const populationKeys = Object.keys(population) as (keyof Population)[];
    for (const [key, pop] of populationEntries) {
        industryBlackboard.totalPopulation += pop.number;
        if (key === "worker") {
            industryBlackboard.totalFreeWorkers = pop.number;
        }
    }

    industryBlackboard.colonyGoods = { ...goods };
    industryBlackboard.colonyGoodsProduction = {};
    industryBlackboard.colonyGoodsRequirements = {};

    for (const [key, wage] of Object.entries(adjustedSalaries)) {
        industryBlackboard.wages[key] = wage;
    }

    const industryTree = createIndustryTree(industryBlackboard);
    industryTree.tick(industryBlackboard);

    const tickStartGoods = { ...goods };
    const tickStartMoney = { ...startingMoney };

    const openingTreasury = startingTreasury ?? 0;
    const openingHouseholdMoney = Object.values(population).reduce(
        (sum, pop) => sum + (pop.wealth ?? 0),
        0,
    );

    if (!Number.isFinite(openingTreasury) || openingTreasury < 0) {
        throw new Error(`Invalid opening treasury for ${entityId}: ${openingTreasury}`);
    }

    if (!Number.isFinite(openingHouseholdMoney) || openingHouseholdMoney < 0) {
        throw new Error(`Invalid opening household cash for ${entityId}: ${openingHouseholdMoney}`);
    }

    for (const [name, balance] of Object.entries(tickStartMoney)) {
        if (!Number.isFinite(balance) || balance < 0) {
            throw new Error(`Invalid opening sector money for ${entityId}.${name}: ${balance}`);
        }
    }

    for (const [key, pop] of populationEntries) {
        if (!Number.isFinite(pop.number) || pop.number < 0) {
            throw new Error(`Invalid population count for ${entityId}.${key}: ${pop.number}`);
        }

        const wealth = pop.wealth ?? 0;
        if (!Number.isFinite(wealth) || wealth < 0) {
            throw new Error(`Invalid population wealth for ${entityId}.${key}: ${wealth}`);
        }
    }

    const currentPrices = prices;
    let finalSalaries: Record<keyof Population, number> = adjustedSalaries;
    let finalWorkerMarketRatios: Record<keyof Population, number> = {} as Record<keyof Population, number>;
    let finalSectorBids: SectorBid[] = [];
    let finalLaborAllocations: Record<string, Partial<Record<keyof Population, number>>> = {};
    let finalGoodsAllocations: Record<string, Partial<Record<keyof Goods, number>>> = {};
    let newMoney: Record<string, number> = { ...tickStartMoney };
    let newTreasury = openingTreasury;
    let newHouseholdMoney = openingHouseholdMoney;
    let currentGoods: Goods = { ...tickStartGoods };
    let previousDeprivation = { ...(colonyDeprivationMemory.get(entityId) ?? {}) };

    const populationConsumptionQty: Partial<Goods> = {};
    for (const [goodKey, amount] of Object.entries(populationConsumption)) {
        if (amount > 0) {
            populationConsumptionQty[goodKey as keyof Goods] = amount;
        }
    }

    const roundMoney: Record<keyof IndustrialSectors, number> = {} as Record<keyof IndustrialSectors, number>;
    for (const name of activeSectors) {
        roundMoney[name] = tickStartMoney[name] ?? 0;
    }

    const roundSalaries = adjustedSalaries;
    let roundInvestRemaining = industryBlackboard.investTotal;

    const roundSectorBids: SectorBid[] = [];
    const sectorDecisions: Record<string, SectorDecisions> = {};

    for (const name of activeSectors) {
        if ((settlementType === "outpost" || settlementType === "hydrocarbonRefinery") && !allowedSectorsSet.has(name)) {
            continue;
        }

        if (industryBlackboard.emergencyStopAll) {
            continue;
        }

        if (industryBlackboard.shutdownSectors.has(name)) {
            continue;
        }

        const config = industrySectorBlueprints.get(name as keyof IndustrialSectors);
        const sectorMoney = roundMoney[name] ?? 0;
        const investPriority = industryBlackboard.investmentPriority[name] ?? 0.5;
        const blackboard = buildBlackboard(
            name,
            sectorMoney,
            capitalStock[name] ?? {},
            previousSectorProfits[name] ?? 0,
            previousSectorRevenue[name] ?? 0,
            previousSectorLaborCosts[name] ?? 0,
            previousSectorInputCosts[name] ?? 0,
            previousSectorUtilization[name] ?? 0,
            0,
            population.worker.number,
            currentPrices,
            roundSalaries,
            {},
            config?.capitalGoods,
            config?.workerRequirement,
            config?.goodsProduction,
            0,
            0,
            investPriority,
            roundInvestRemaining,
        );
        const tree = createSectorTree(blackboard);
        tree.tick(blackboard);

        sectorDecisions[name] = { ...blackboard.decisions };
        roundInvestRemaining = blackboard.investRemaining;

        if (blackboard.decisions.stopProduction) {
            continue;
        }

        const techMultiplier = techMultipliers[name] ?? 1;
        let laborAssignedVal = blackboard.decisions.laborAssigned > 0
            ? blackboard.decisions.laborAssigned
            : 0;
        const capitalStockVal = capitalStock[name] ?? {};

        const bid = buildSectorBid(name, currentPrices, techMultiplier, laborAssignedVal, capitalStockVal, roundSalaries, previousSectorProfits[name] ?? 0, blackboard.decisions, {
            workerEfficiencyMultipliers,
            materialRequirementMultipliers,
            capitalMultipliers,
            selectedMethod: selectedMethod[name] ?? null,
            sectorStartingMoney: sectorMoney,
        });
        if (bid) {
            roundSectorBids.push(bid);
        }
    }

    const { workerMarketRatios } = calculateMarketRatios(roundSectorBids, population);
    finalWorkerMarketRatios = workerMarketRatios;

    const availableWorkers: Record<keyof Population, number> = {} as Record<keyof Population, number>;
    for (const key of populationKeys) {
        availableWorkers[key] = key === "stayAtHome" ? 0 : population[key].number;
    }

    const laborRequests = roundSectorBids.map(bid => ({
        sectorId: bid.name as keyof IndustrialSectors,
        idealDemand: bid.idealWorkerDemand as Partial<Record<keyof Population, number>>,
        priority: industryBlackboard.investmentPriority[bid.name as keyof IndustrialSectors] ?? 0.5,
    }));

    const goodsRequests = roundSectorBids.map(bid => ({
        sectorId: bid.name as keyof IndustrialSectors,
        idealDemand: bid.idealGoodsDemand as Partial<Record<keyof Goods, number>>,
        priority: industryBlackboard.investmentPriority[bid.name as keyof IndustrialSectors] ?? 0.5,
    }));

    const budgetRequests = roundSectorBids.map(bid => ({
        sectorId: bid.name as keyof IndustrialSectors,
        sectorMoney: roundMoney[bid.name as keyof IndustrialSectors] ?? 0,
        totalOperatingCostAtFullScale:
            (bid.inputCost + bid.laborCost) * bid.capitalMultiplier,
    }));

    const goodsForSectors = { ...tickStartGoods };
    for (const [goodKey, amount] of Object.entries(populationConsumptionQty)) {
        const available = goodsForSectors[goodKey as keyof Goods] ?? 0;
        goodsForSectors[goodKey as keyof Goods] = Math.max(0, available - amount);
    }

    const minimumEssentialLabor = computeMinimumEssentialLabor(roundSectorBids);
    const laborResult = allocateLaborTwoStage(
        availableWorkers,
        laborRequests,
        minimumEssentialLabor
    );

    const goodsResult = allocateGoods({
        availableGoods: goodsForSectors,
        sectorRequests: goodsRequests,
    });

    const budgetResult = allocateBudget({
        sectorRequests: budgetRequests,
    });

    const laborAllocations: Record<string, Partial<Record<keyof Population, number>>> = {};
    const goodsAllocations: Record<string, Partial<Record<keyof Goods, number>>> = {};

    for (const bid of roundSectorBids) {
        const sectorId = bid.name as keyof IndustrialSectors;
        laborAllocations[bid.name] = laborResult.allocation[sectorId] ?? {};
        goodsAllocations[bid.name] = goodsResult.allocation[sectorId] ?? {};
    }

    for (const popType of Object.keys(population) as (keyof Population)[]) {
        let allocated = 0;
        for (const sectorAllocation of Object.values(laborAllocations)) {
            allocated += sectorAllocation[popType] ?? 0;
        }
        const available = population[popType].number;
        if (
            !Number.isFinite(allocated) ||
            allocated > available + TOLERANCE.FLOAT_EPSILON
        ) {
            throw new Error(
                `Labor over-allocation for ${String(popType)}: ` +
                `${allocated} allocated, ${available} available`,
            );
        }
    }

    for (const bid of roundSectorBids) {
        const sectorId = bid.name as keyof IndustrialSectors;

        let workerRatio = 1;
        const idealWorkerDemand = bid.idealWorkerDemand as Partial<Record<keyof Population, number>>;
        for (const [popType, demand] of Object.entries(idealWorkerDemand)) {
            if (demand > 0) {
                const allocated = laborResult.allocation[sectorId]?.[popType as keyof Population] ?? 0;
                workerRatio = Math.min(workerRatio, allocated / demand);
            }
        }

        let goodsRatio = 1;
        const idealGoodsDemand = bid.idealGoodsDemand as Partial<Record<keyof Goods, number>>;
        for (const [goodKey, demand] of Object.entries(idealGoodsDemand)) {
            if (demand > 0) {
                const allocated = goodsResult.allocation[sectorId]?.[goodKey as keyof Goods] ?? 0;
                goodsRatio = Math.min(goodsRatio, allocated / demand);
            }
        }

        const budgetRatio = budgetResult.allocation[sectorId]?.budgetRatio ?? bid.budgetRatio;

        const actualScale = Math.min(
            bid.budgetRatio,
            budgetRatio,
            workerRatio,
            goodsRatio,
        );

        if (
            !Number.isFinite(actualScale) ||
            actualScale < 0 ||
            actualScale > 1 + TOLERANCE.FLOAT_EPSILON
        ) {
            throw new Error(
                `Invalid actualScale for ${bid.name}: ${actualScale}`,
            );
        }

        bid.actualScale = Math.min(1, actualScale);
    }

    finalSectorBids = roundSectorBids;
    finalLaborAllocations = laborAllocations;
    finalGoodsAllocations = goodsAllocations;
    finalSalaries = adjustedSalaries;

    const { colonyGoodsAfterPurchase, newMoney: roundNewMoney, purchasedBySector, purchaseProvenance, updatedProducerInventories } = buySectorInputs(
        finalSectorBids,
        tickStartGoods,
        tickStartMoney,
        prices,
        finalGoodsAllocations,
        undefined,
        producerInventories,
    );
    newMoney = roundNewMoney;
    currentGoods = colonyGoodsAfterPurchase;

    const governanceRatio = totalGovernanceDemand > 0
        ? Math.min(1, governanceCapacity / totalGovernanceDemand)
        : 1;
    const lawEnforcementRatio = totalLawEnforcementDemand > 0
        ? Math.min(1, lawEnforcementCapacity / totalLawEnforcementDemand)
        : 1;
    const defenseRatio = totalDefenseDemand > 0
        ? Math.min(1, defenseCapacity / totalDefenseDemand)
        : 1;
    const combinedRatio = governanceRatio * lawEnforcementRatio * defenseRatio;

    if (combinedRatio < 1) {
        for (const bid of finalSectorBids) {
            bid.actualScale = bid.actualScale * combinedRatio;
        }
    }

    const execResult = executeNonCumulativeFlow(
        finalSectorBids,
        colonyGoodsAfterPurchase,
        prices,
        finalSalaries,
        finalLaborAllocations,
        purchasedBySector,
        population,
        availableWorkers,
    );

    const {
        sectorResults,
        sectorProfits,
        sectorRevenue,
        sectorLaborCosts,
        sectorInputCosts,
        sectorUtilization,
        sectorStopReason,
        workingWorkers,
        remainingWorkers,
        sumGoodsRequirements,
        sumGoodsProduction,
    } = execResult;

    const reconstructedConsumption: Partial<Goods> = {};
    const sectorResultsArray = Object.values(sectorResults);
    for (const result of sectorResultsArray) {
        for (const [key, amount] of Object.entries(result?.consumedGoods ?? {})) {
            const good = key as keyof Goods;
            reconstructedConsumption[good] =
                (reconstructedConsumption[good] ?? 0) + (amount ?? 0);
        }
    }
    for (const key of GOODS_KEYS) {
        const reported = sumGoodsRequirements[key] ?? 0;
        const reconstructed = reconstructedConsumption[key] ?? 0;
        if (Math.abs(reported - reconstructed) > TOLERANCE.ABS) {
            throw new Error(
                `Consumption reconciliation mismatch for ${key}: ` +
                `reported=${reported}, reconstructed=${reconstructed}`,
            );
        }
    }

    const { refunded } = settleProvenance(purchaseProvenance, sectorResults);

    for (const [, goodMap] of Object.entries(refunded)) {
        for (const [goodKey, sourceAllocation] of Object.entries(goodMap)) {
            const gKey = goodKey as keyof Goods;
            const warehouseRefund = sourceAllocation.warehouse ?? 0;
            if (warehouseRefund > 0) {
                currentGoods[gKey] = (currentGoods[gKey] ?? 0) + warehouseRefund;
            }
            for (const [producer, qty] of Object.entries(sourceAllocation.producers ?? {})) {
                if (qty > 0) {
                    updatedProducerInventories[producer] = updatedProducerInventories[producer] ?? {};
                    updatedProducerInventories[producer][gKey] = (updatedProducerInventories[producer][gKey] ?? 0) + qty;
                }
            }
        }
    }

    const refundBySector: Record<string, number> = {};
    for (const bid of finalSectorBids) {
        const sectorName = bid.name as keyof IndustrialSectors;
        const purchases = purchasedBySector?.[sectorName] ?? {};
        const consumedGoods = sectorResults[sectorName]?.consumedGoods ?? {};

        let sectorRefund = 0;
        for (const [goodKey, purchasedQty] of Object.entries(purchases)) {
            const gKey = goodKey as keyof Goods;
            const purchased = Number(purchasedQty);
            const consumedQty = Number(consumedGoods[gKey] ?? 0);
            const unused = purchased - consumedQty;

            if (unused > 1e-8) {
                const price = prices[gKey];
                if (price === undefined || !Number.isFinite(price) || price < 0) {
                    throw new Error(`Invalid or missing price for ${gKey}: ${price}`);
                }
                sectorRefund += unused * price;
            }
        }

        if (sectorRefund > 0) {
            newMoney[sectorName] = (newMoney[sectorName] ?? 0) + sectorRefund;
            refundBySector[sectorName] = sectorRefund;
            if (!Number.isFinite(newMoney[sectorName])) {
                throw new Error(`Sector money overflow for ${sectorName}`);
            }
        }

        let actualInputCost = 0;
        for (const [goodKey, consumedQty] of Object.entries(consumedGoods)) {
            const qty = Number(consumedQty);
            const price = prices[goodKey as keyof Goods] ?? 0;
            if (!Number.isFinite(qty) || qty < 0 || !Number.isFinite(price) || price < 0) {
                throw new Error(`Invalid consumption/price for ${sectorName}/${goodKey}`);
            }
            actualInputCost += qty * price;
            if (!Number.isFinite(actualInputCost)) {
                throw new Error(`Input cost overflow for ${sectorName}`);
            }
        }
        sectorInputCosts[sectorName] = actualInputCost;

        sectorProfits[sectorName] = 0;
    }

    const returnedGoods: Partial<Goods> = {};
    for (const [, goodMap] of Object.entries(refunded)) {
        for (const [goodKey, sourceAllocation] of Object.entries(goodMap)) {
            const gKey = goodKey as keyof Goods;
            const warehouseRefund = sourceAllocation.warehouse ?? 0;
            if (warehouseRefund > 0) {
                returnedGoods[gKey] = (returnedGoods[gKey] ?? 0) + warehouseRefund;
            }
            for (const [, qty] of Object.entries(sourceAllocation.producers ?? {})) {
                if (qty > 0) {
                    returnedGoods[gKey] = (returnedGoods[gKey] ?? 0) + qty;
                }
            }
        }
    }

    const { sectorRevenue: sectorInputRevenue, treasuryRevenue: sectorInputTreasuryRevenue, paymentBreakdown: sectorInputPaymentBreakdown } =
        distributeSectorInputRevenue(sectorResults, prices, sectorInputCosts, purchaseProvenance);

    for (const [sectorName, revenue] of Object.entries(sectorInputRevenue)) {
        newMoney[sectorName] = (newMoney[sectorName] ?? 0) + revenue;
        if (!Number.isFinite(newMoney[sectorName])) {
            throw new Error(`Sector money overflow for ${sectorName} from input revenue`);
        }
        sectorRevenue[sectorName] = (sectorRevenue[sectorName] ?? 0) + revenue;
    }

    const { sectorRevenue: popSalesRevenue, salesQty, warehouseSalesQty, warehouseRevenue, unmetDemandByPop, spendingByPop } =
        allocatePopulationSales({
            sectorBids: finalSectorBids,
            sectorResults,
            demandByPop: desiredConsumptionByPop,
            cashByPop: Object.fromEntries(
                Object.entries(population).map(([k, v]) => [k, (v.wealth ?? 0) + (adjustedSalaries[k as keyof Population] ?? 0)])
            ) as Record<keyof Population, number>,
            prices: prices,
            availableStock: currentGoods,
            goodPriority: ESSENTIAL_GOODS,
        });

    const totalPopulationSpending = Object.values(spendingByPop)
        .reduce((sum, value) => sum + value, 0);

    const totalSalesRevenue =
        Object.values(popSalesRevenue).reduce((sum, value) => sum + value, 0)
        + warehouseRevenue;

    if (Math.abs(totalPopulationSpending - totalSalesRevenue) > tolOf(totalPopulationSpending)) {
        throw new Error(
            `Household spending mismatch: spending=${totalPopulationSpending}, ` +
            `sales=${totalSalesRevenue}`,
        );
    }

    for (const key of populationKeys) {
        const spending = spendingByPop[key] ?? 0;
        const available = (population[key].wealth ?? 0) + (adjustedSalaries[key] ?? 0);

        if (spending > available + TOLERANCE.ABS) {
            throw new Error(
                `Population ${key} exceeded cash budget: ${spending} > ${available}`,
            );
        }
    }

    const fulfilledDemandQty: Partial<Goods> = {};
    for (const sectorSales of Object.values(salesQty)) {
        for (const [goodKey, qty] of Object.entries(sectorSales)) {
            fulfilledDemandQty[goodKey as keyof Goods] =
                (fulfilledDemandQty[goodKey as keyof Goods] ?? 0) + qty;
        }
    }
    for (const [goodKey, qty] of Object.entries(warehouseSalesQty)) {
        fulfilledDemandQty[goodKey as keyof Goods] =
            (fulfilledDemandQty[goodKey as keyof Goods] ?? 0) + qty;
    }

    const unmetDemandQty: Partial<Goods> = {};
    for (const key of Object.keys(unmetDemandByPop) as (keyof Population)[]) {
        for (const [goodKey, qty] of Object.entries(unmetDemandByPop[key] ?? {})) {
            unmetDemandQty[goodKey as keyof Goods] =
                (unmetDemandQty[goodKey as keyof Goods] ?? 0) + (qty ?? 0);
        }
    }

    // Capture available stock for warehouse sales validation BEFORE subtracting them
    const availableStockForWarehouse = { ...currentGoods };

    // Subtract household sales (fulfilled demand + warehouse sales) from currentGoods
    for (const [goodKey, qty] of Object.entries(fulfilledDemandQty)) {
        const key = goodKey as keyof Goods;
        currentGoods[key] = Math.max(0, (currentGoods[key] ?? 0) - qty);
    }
    for (const [goodKey, qty] of Object.entries(warehouseSalesQty)) {
        const key = goodKey as keyof Goods;
        currentGoods[key] = Math.max(0, (currentGoods[key] ?? 0) - qty);
    }

    // Subtract industrial consumption (sumGoodsRequirements) from currentGoods
    for (const [goodKey, qty] of Object.entries(sumGoodsRequirements)) {
        const key = goodKey as keyof Goods;
        currentGoods[key] = Math.max(0, (currentGoods[key] ?? 0) - qty);
    }

    const goodsForCapital: Goods = { ...currentGoods };
    for (const [goodKey, qty] of Object.entries(warehouseSalesQty)) {
        const key = goodKey as keyof Goods;
        const available = availableStockForWarehouse[key] ?? 0;
        const sold = qty ?? 0;

        if (!Number.isFinite(sold) || sold < 0 || sold > available + TOLERANCE.ABS) {
            throw new Error(
                `Invalid warehouse sale for ${key}: sold=${sold}, available=${available}`,
            );
        }

        goodsForCapital[key] = Math.max(0, available - sold);
    }

    newTreasury += sectorInputTreasuryRevenue;
    if (!Number.isFinite(newTreasury)) {
        throw new Error(`Treasury overflow after input costs`);
    }

    const totalLaborCosts = Object.values(sectorLaborCosts).reduce((sum, v) => sum + v, 0);
    const calculatedWageBill = Object.values(
        Object.entries(workingWorkers).reduce((acc, [key, pop]) => {
            acc[key] = (acc[key] ?? 0) + (pop.number * (adjustedSalaries[key as keyof Population] ?? 0));
            return acc;
        }, {} as Record<string, number>)
    ).reduce((sum, v) => sum + v, 0);
    if (Math.abs(calculatedWageBill - totalLaborCosts) > tolOf(calculatedWageBill, TOLERANCE.ABS)) {
        throw new Error(
            `Wage bill mismatch for ${entityId}: ` +
            `calculated=${calculatedWageBill}, sector costs=${totalLaborCosts}`,
        );
    }

    const CASH_EPSILON = TOLERANCE.ABS;

    for (const name of activeSectors) {
        const laborCost = sectorLaborCosts[name] ?? 0;
        if (!Number.isFinite(laborCost) || laborCost < 0) {
            throw new Error(`Invalid labor cost for ${name}: ${laborCost}`);
        }
        newMoney[name] = (newMoney[name] ?? 0) - laborCost;
        if (!Number.isFinite(newMoney[name]) || newMoney[name] < -CASH_EPSILON) {
            throw new Error(`Sector money deficit for ${name}: ${newMoney[name]}`);
        }
    }

    // const CASH_EPSILON = TOLERANCE.ABS;

    for (const [key, pop] of populationEntries) {
        const k = key as keyof Population;
        const actualIncome = (pop.number * (adjustedSalaries[k] ?? 0));
        const actualSpending = spendingByPop[k] ?? 0;
        const targetWealth = (pop.wealth ?? 0) + actualIncome - actualSpending;

        if (!Number.isFinite(targetWealth) || targetWealth < -CASH_EPSILON) {
            throw new Error(
                `Population ${k} overspent: resulting cash=${targetWealth}, ` +
                `income=${actualIncome}, spending=${actualSpending}`,
            );
        }

        const closingWealth = targetWealth < 0 ? 0 : targetWealth;

        populationUpdates[k] = {
            ...populationUpdates[k],
            wealth: closingWealth,
        };
    }

    newHouseholdMoney = populationKeys.reduce((sum, popKey) => {
        const update = populationUpdates[popKey];
        const wealth = update?.wealth ?? population[popKey].wealth ?? 0;
        return sum + wealth;
    }, 0);

    newTreasury += warehouseRevenue;
    if (!Number.isFinite(newTreasury)) {
        throw new Error(`Treasury overflow after warehouse revenue`);
    }

    for (const [sectorName, revenue] of Object.entries(popSalesRevenue)) {
        newMoney[sectorName] = (newMoney[sectorName] ?? 0) + revenue;
        if (!Number.isFinite(newMoney[sectorName])) {
            throw new Error(`Sector money overflow for ${sectorName}`);
        }
        sectorRevenue[sectorName] = (sectorRevenue[sectorName] ?? 0) + revenue;
    }

    const subsidies: Array<{ sectorName: string; amount: number }> = [];
    for (const sectorName of activeSectors) {
        if (!ESSENTIAL_SERVICE_SECTORS.has(sectorName)) continue;

        const totalRevenue = sectorRevenue[sectorName] ?? 0;
        const laborCosts = sectorLaborCosts[sectorName] ?? 0;
        const inputCosts = sectorInputCosts[sectorName] ?? 0;
        const operatingCosts = laborCosts + inputCosts;
        const deficit = operatingCosts - totalRevenue;

        if (deficit > 0 && newTreasury >= deficit) {
            newMoney[sectorName] = (newMoney[sectorName] ?? 0) + deficit;
            newTreasury -= deficit;
            sectorRevenue[sectorName] = totalRevenue + deficit;
            subsidies.push({ sectorName, amount: deficit });

            if (!Number.isFinite(newMoney[sectorName]) || newMoney[sectorName] < 0) {
                throw new Error(`Sector money invalid after subsidy for ${sectorName}`);
            }
            if (!Number.isFinite(newTreasury) || newTreasury < 0) {
                throw new Error(`Treasury invalid after subsidy`);
            }
        }
    }

    const deprivation = computeDeprivation({
        previousDeprivation,
        goodsShortfall: unmetDemandQty,
        desiredDemand: populationConsumption,
        essentialGoods: ESSENTIAL_GOODS,
    });

    const grownPopulation: Population = { ...population };
    for (const [key, update] of Object.entries(populationUpdates) as [keyof Population, any][]) {
        if (!update) continue;

        grownPopulation[key] = {
            ...grownPopulation[key],
            ...(update.number !== undefined ? { number: update.number } : {}),
            ...(update.wealth !== undefined ? { wealth: update.wealth } : {}),
        };
    }

    const mortalityRateMap: Partial<Record<keyof Population, number>> = {};
    const { mortalityRate } = computeMortalityRates({
        deprivation,
        population: grownPopulation,
    });
    for (const [key, rate] of Object.entries(mortalityRate)) {
        mortalityRateMap[key as keyof Population] = rate;
    }

    const mortalityAdjustedPopulation = applyMortality({
        population: grownPopulation,
        mortalityRate: mortalityRateMap,
    });

    for (const [key, pop] of Object.entries(mortalityAdjustedPopulation) as [keyof Population, PopulationBreakdown][]) {
        const originalPop = population[key];
        if (!originalPop) continue;

        populationUpdates[key] = {
            ...populationUpdates[key],
            number: pop.number,
            wealth: pop.wealth ?? 0,
            populationChange: pop.number - originalPop.number,
        };
    }

    const finalPopulationCash = Object.values(mortalityAdjustedPopulation)
        .reduce((sum, pop) => sum + (pop.wealth ?? 0), 0);

    if (Math.abs(finalPopulationCash - newHouseholdMoney) > tolOf(finalPopulationCash)) {
        throw new Error(
            `Household cash mismatch for ${entityId}: population=${finalPopulationCash}, ` +
            `householdMoney=${newHouseholdMoney}`,
        );
    }

    for (const key of populationKeys) {
        const actualWealth = mortalityAdjustedPopulation[key].wealth ?? 0;
        const expectedWealth = populationUpdates[key]?.wealth ?? 0;

        if (Math.abs(actualWealth - expectedWealth) > TOLERANCE.ABS) {
            throw new Error(
                `Population wealth mismatch for ${entityId}.${key}: ` +
                `population=${actualWealth}, update=${expectedWealth}`,
            );
        }
    }

    const { newCapitalStock, moneySpent, purchasesBySector: capitalPurchasesBySector } = processCapital(
        activeSectors,
        capitalStock,
        sectorResults,
        prices,
        newMoney,
        goodsForCapital
    );

    for (const name of activeSectors) {
        const capitalCost = moneySpent[name] ?? 0;
        if (!Number.isFinite(capitalCost) || capitalCost < 0) {
            throw new Error(`Invalid capital cost for ${name}: ${capitalCost}`);
        }
        newMoney[name] = (newMoney[name] ?? 0) - capitalCost;
        if (!Number.isFinite(newMoney[name]) || newMoney[name] < -CASH_EPSILON) {
            throw new Error(`Sector money deficit for ${name}: ${newMoney[name]}`);
        }
    }

    const totalCapitalMoneySpent = Object.values(moneySpent).reduce((sum, v) => sum + v, 0);
    newTreasury += totalCapitalMoneySpent;
    if (!Number.isFinite(newTreasury)) {
        throw new Error(`Treasury overflow after capital purchases`);
    }

    for (const [name, balance] of Object.entries(newMoney)) {
        if (!Number.isFinite(balance) || balance < -TOLERANCE.ABS) {
            throw new Error(
                `Invalid closing sector balance for ${entityId}.${name}: ${balance}`,
            );
        }
        if (balance < 0) {
            newMoney[name] = 0;
        }
    }

    const capitalPurchasesByGood: Partial<Goods> = {};
    for (const [, goodPurchases] of Object.entries(capitalPurchasesBySector)) {
        for (const [goodKey, qty] of Object.entries(goodPurchases)) {
            const key = goodKey as keyof Goods;
            capitalPurchasesByGood[key] = (capitalPurchasesByGood[key] ?? 0) + qty;
        }
    }

    const totalGoodsRequirements: Goods = createEmptyWarehouse();
    for (const key of GOODS_KEYS) {
        totalGoodsRequirements[key] =
            (sumGoodsRequirements[key] ?? 0) +
            (capitalPurchasesByGood[key] ?? 0);
    }

    const colonyGoodsChanges = finalizeGoods(
        tickStartGoods,
        currentGoods,
        sumGoodsProduction,
        totalGoodsRequirements,
        capitalPurchasesByGood,
        fulfilledDemandQty,
        mortalityAdjustedPopulation
    );

    for (const goodKey of Object.keys(basePrices) as (keyof Goods)[]) {
        if (NON_CUMULATING_GOODS.has(goodKey) || goodKey === "waste") {
            continue;
        }

        const opening = tickStartGoods[goodKey] ?? 0;
        const production = sumGoodsProduction[goodKey] ?? 0;
        const inputsConsumed = sumGoodsRequirements[goodKey] ?? 0;
        const householdSales = fulfilledDemandQty[goodKey] ?? 0;
        const capitalPurchases = capitalPurchasesByGood[goodKey] ?? 0;

        const expectedClosing =
            opening + production - inputsConsumed - householdSales - capitalPurchases;

        const actualClosing = colonyGoodsChanges[goodKey] ?? 0;

        if (
            !Number.isFinite(expectedClosing) ||
            !Number.isFinite(actualClosing) ||
            !nearlyEqual(actualClosing, expectedClosing)
        ) {
            throw new Error(
                `Inventory conservation failed for ${goodKey}: ` +
                `expected=${expectedClosing}, actual=${actualClosing}`,
            );
        }
    }

    for (const goodKey of Object.keys(basePrices) as (keyof Goods)[]) {
        if (!NON_CUMULATING_GOODS.has(goodKey) || goodKey === "waste") {
            continue;
        }

        const production = sumGoodsProduction[goodKey] ?? 0;
        const requirements = sumGoodsRequirements[goodKey] ?? 0;
        const householdConsumption = fulfilledDemandQty[goodKey] ?? 0;

        const expectedClosing = production - requirements - householdConsumption;
        const actualClosing = colonyGoodsChanges[goodKey] ?? 0;

        if (
            !Number.isFinite(expectedClosing) ||
            !Number.isFinite(actualClosing) ||
            actualClosing < -TOLERANCE.ABS ||
            !nearlyEqual(actualClosing, expectedClosing)
        ) {
        }
    }

    const sectorAccounts = new Set<string>([
        ...Object.keys(tickStartMoney),
        ...Object.keys(newMoney),
        ...activeSectors,
    ]);

    const ledger = new TransactionLedger();

    const openingBalancesForLedger: Record<string, number> = {};
    for (const name of sectorAccounts) {
        openingBalancesForLedger[name] = (tickStartMoney as Record<string, number>)[name] ?? 0;
    }
    openingBalancesForLedger["colony_treasury"] = openingTreasury;
    openingBalancesForLedger["household_sales"] = 0;
    for (const key of populationKeys) {
        const account = `population:${key}`;
        openingBalancesForLedger[account] = population[key].wealth ?? 0;
    }
    for (const [, goodProvenance] of Object.entries(purchaseProvenance)) {
        for (const [, sourceAllocation] of Object.entries(goodProvenance)) {
            if (sourceAllocation.warehouse > 0) {
                openingBalancesForLedger["colony_treasury"] = openingBalancesForLedger["colony_treasury"] ?? 0;
            }
            for (const [producer] of Object.entries(sourceAllocation.producers)) {
                openingBalancesForLedger[producer] = openingBalancesForLedger[producer] ?? 0;
            }
        }
    }
    for (const [, goodRefunded] of Object.entries(refunded)) {
        for (const [, sourceAllocation] of Object.entries(goodRefunded)) {
            if (sourceAllocation.warehouse > 0) {
                openingBalancesForLedger["colony_treasury"] = openingBalancesForLedger["colony_treasury"] ?? 0;
            }
            for (const [producer] of Object.entries(sourceAllocation.producers)) {
                openingBalancesForLedger[producer] = openingBalancesForLedger[producer] ?? 0;
            }
        }
    }
    for (const { sectorName } of subsidies) {
        openingBalancesForLedger[sectorName] = openingBalancesForLedger[sectorName] ?? 0;
    }
    for (const [sectorName] of Object.entries(capitalPurchasesBySector)) {
        openingBalancesForLedger[sectorName] = openingBalancesForLedger[sectorName] ?? 0;
    }

    ledger.initializeWithOpeningBalances(openingBalancesForLedger);

    for (const [consumingSector, goodProvenance] of Object.entries(purchaseProvenance)) {
        for (const [goodKey, sourceAllocation] of Object.entries(goodProvenance)) {
            const good = goodKey as keyof Goods;
            const price = currentPrices[good] ?? 0;

            if (sourceAllocation.warehouse > 0) {
                ledger.record({
                    tick,
                    type: "goods_purchase",
                    buyerId: consumingSector,
                    sellerId: "colony_treasury",
                    goodId: good,
                    quantity: sourceAllocation.warehouse,
                    unitPrice: price,
                    amount: sourceAllocation.warehouse * price,
                });
            }

            for (const [producingSector, quantity] of Object.entries(sourceAllocation.producers)) {
                if (quantity > 0) {
                    ledger.record({
                        tick,
                        type: "goods_purchase",
                        buyerId: consumingSector,
                        sellerId: producingSector,
                        goodId: good,
                        quantity,
                        unitPrice: price,
                        amount: quantity * price,
                    });
                }
            }
        }
    }

    for (const [consumingSector, goodRefunded] of Object.entries(refunded)) {
        for (const [goodKey, sourceAllocation] of Object.entries(goodRefunded)) {
            const good = goodKey as keyof Goods;
            const price = currentPrices[good] ?? 0;

            if (sourceAllocation.warehouse > 0) {
                const amount = sourceAllocation.warehouse * price;
                ledger.record({
                    tick,
                    type: "input_refund",
                    buyerId: "colony_treasury",
                    sellerId: consumingSector,
                    goodId: good,
                    quantity: sourceAllocation.warehouse,
                    unitPrice: price,
                    amount,
                });
            }

            for (const [producingSector, quantity] of Object.entries(sourceAllocation.producers)) {
                if (quantity > 0) {
                    const amount = quantity * price;
                    ledger.record({
                        tick,
                        type: "input_refund",
                        buyerId: producingSector,
                        sellerId: consumingSector,
                        goodId: good,
                        quantity,
                        unitPrice: price,
                        amount,
                    });
                }
            }
        }
    }

    for (const { sectorName, amount } of subsidies) {
        if (amount > 0) {
            ledger.record({
                tick,
                type: "treasury_subsidy",
                buyerId: "colony_treasury",
                sellerId: sectorName,
                amount,
            });
        }
    }

    for (const name of activeSectors) {
        const result = sectorResults[name];
        const workersEmployed = result?.workersEmployed ?? {};
        for (const key of populationKeys) {
            const employed = workersEmployed[key] ?? 0;
            const salary = finalSalaries[key] ?? 0;
            const wage = employed * salary;

            if (!Number.isFinite(wage) || wage < 0) {
                throw new Error(`Invalid wage payment for ${name}/${key}: ${wage}`);
            }

            if (wage > 0) {
                ledger.record({
                    tick,
                    type: "wage_payment",
                    buyerId: name,
                    sellerId: `population:${key}`,
                    amount: wage,
                });
            }
        }
    }

    for (const key of populationKeys) {
        const spending = spendingByPop[key] ?? 0;
        if (spending > 0) {
            ledger.record({
                tick,
                type: "population_spending",
                buyerId: `population:${key}`,
                sellerId: "household_sales",
                amount: spending,
            });
        }
    }

    for (const [sectorName, revenue] of Object.entries(popSalesRevenue)) {
        if (revenue > 0) {
            ledger.record({
                tick,
                type: "population_spending",
                buyerId: "household_sales",
                sellerId: sectorName,
                amount: revenue,
            });
        }
    }

    if (warehouseRevenue > 0) {
        ledger.record({
            tick,
            type: "population_spending",
            buyerId: "household_sales",
            sellerId: "colony_treasury",
            amount: warehouseRevenue,
        });
    }

    for (const [sectorName, goodPurchases] of Object.entries(capitalPurchasesBySector)) {
        for (const [goodKey, qtyVal] of Object.entries(goodPurchases)) {
            const good = goodKey as keyof Goods;
            const qty = Number(qtyVal);
            if (!Number.isFinite(qty) || qty <= 0) continue;

            const price = currentPrices[good] ?? 0;
            if (!Number.isFinite(price) || price < 0) continue;

            ledger.record({
                tick,
                type: "goods_purchase",
                buyerId: sectorName,
                sellerId: "colony_treasury",
                goodId: good,
                quantity: qty,
                unitPrice: price,
                amount: qty * price,
            });
        }
    }

    const openingBalances: Record<string, number> = {};
    const closingBalances: Record<string, number> = {};

    for (const name of sectorAccounts) {
        openingBalances[name] = (tickStartMoney as Record<string, number>)[name] ?? 0;
        closingBalances[name] = (newMoney as Record<string, number>)[name] ?? 0;
    }
    openingBalances["colony_treasury"] = openingTreasury;
    closingBalances["colony_treasury"] = newTreasury;
    openingBalances["household_sales"] = 0;
    closingBalances["household_sales"] = 0;
    for (const key of populationKeys) {
        const account = `population:${key}`;
        openingBalances[account] = population[key].wealth ?? 0;
        closingBalances[account] = mortalityAdjustedPopulation[key].wealth ?? 0;
    }

    const conservation = ledger.verifyConservation(openingBalances, closingBalances);
    if (!conservation.valid) {
    }

    const householdSalesDelta = ledger.getAccountDeltas().get("household_sales") ?? 0;
    const totalFlow = Math.max(
        Object.values(spendingByPop).reduce((sum, v) => sum + v, 0),
        Object.values(popSalesRevenue).reduce((sum, v) => sum + v, 0) + warehouseRevenue
    );
    const tolerance = tolOf(totalFlow);
    if (Math.abs(householdSalesDelta) > tolerance) {
        throw new Error(
            `Household_sales clearing account delta not zero: ${householdSalesDelta} (tolerance: ${tolerance})`
        );
    }

    const verifiedTotalPopulationSpending = Object.values(spendingByPop).reduce((sum, v) => sum + v, 0);
    const verifiedTotalSalesRevenue = Object.values(popSalesRevenue).reduce((sum, v) => sum + v, 0) + warehouseRevenue;
    if (Math.abs(verifiedTotalPopulationSpending - verifiedTotalSalesRevenue) > tolOf(verifiedTotalPopulationSpending)) {
        throw new Error(
            `Household spending/revenue mismatch: spending=${verifiedTotalPopulationSpending}, revenue=${verifiedTotalSalesRevenue}`
        );
    }

    for (const key of populationKeys) {
        const openingWealth = population[key].wealth ?? 0;
        const wages = (population[key].number * (adjustedSalaries[key] ?? 0));
        const spending = spendingByPop[key] ?? 0;
        const expectedClosingWealth = openingWealth + wages - spending;
        const actualClosingWealth = mortalityAdjustedPopulation[key].wealth ?? 0;

        if (Math.abs(expectedClosingWealth - actualClosingWealth) > tolerance) {
            throw new Error(
                `Population cash reconciliation failed for ${key}: ` +
                `expected=${expectedClosingWealth}, actual=${actualClosingWealth}, ` +
                `opening=${openingWealth}, wages=${wages}, spending=${spending}`
            );
        }
    }

    for (const name of activeSectors) {
        const totalRevenue = sectorRevenue[name] ?? 0;
        const laborCosts = sectorLaborCosts[name] ?? 0;
        const inputCosts = sectorInputCosts[name] ?? 0;
        sectorProfits[name] = totalRevenue - inputCosts - laborCosts;
    }

    const householdSalesByGood = (() => {
        const byGood: Partial<Goods> = {};
        for (const sectorSales of Object.values(salesQty)) {
            for (const [goodKey, qty] of Object.entries(sectorSales)) {
                byGood[goodKey as keyof Goods] =
                    (byGood[goodKey as keyof Goods] ?? 0) + (qty ?? 0);
            }
        }
        for (const [goodKey, qty] of Object.entries(warehouseSalesQty)) {
            byGood[goodKey as keyof Goods] =
                (byGood[goodKey as keyof Goods] ?? 0) + (qty ?? 0);
        }
        return byGood;
    })();

    const treasurySubsidies = Object.fromEntries(subsidies.map(s => [s.sectorName, s.amount]));

    const householdSalesRevenue = Object.values(householdSalesByGood).reduce((sum, v) => sum + v, 0);
    const capitalPurchasesRevenue = Object.values(capitalPurchasesByGood).reduce((sum, v) => sum + v, 0);

    const treasuryRevenue = householdSalesRevenue + capitalPurchasesRevenue;
    const treasuryExpenditure = Object.values(treasurySubsidies).reduce((sum, v) => sum + v, 0);

    const result: IndustryTickResult = {
        entityId,
        goodsRequirements: aggregateGoodsRequirements(sumGoodsRequirements, populationConsumption),
        goodsProduction: sumGoodsProduction,
        workingWorkers: workingWorkers as Population,
        freeWorkers: remainingWorkers,
        population: mortalityAdjustedPopulation,
        populationUpdates,
        goods: colonyGoodsChanges,
        sectorProfits,
        sectorRevenue,
        sectorLaborCosts,
        sectorInputCosts,
        populationProfits: {},
        sectorUtilization,
        sectorStopReason,
        wages: finalSalaries,
        sectorResults,
        capitalStock: newCapitalStock,
        money: newMoney,
        colonyTreasury: newTreasury,
        treasuryRevenue,
        treasuryExpenditure,
        householdMoney: newHouseholdMoney,
        settlementType,
        allowedSectors,
        unmetDemand: unmetDemandQty,
        deprivation,
        accounting: {
            sectorProductionSalesByGood: (() => {
                const byGood: Partial<Goods> = {};
                for (const sectorSales of Object.values(salesQty)) {
                    for (const [goodKey, qty] of Object.entries(sectorSales)) {
                        byGood[goodKey as keyof Goods] =
                            (byGood[goodKey as keyof Goods] ?? 0) + (qty ?? 0);
                    }
                }
                return byGood;
            })(),
            householdSalesByGood: (() => {
                const byGood: Partial<Goods> = {};
                for (const sectorSales of Object.values(salesQty)) {
                    for (const [goodKey, qty] of Object.entries(sectorSales)) {
                        byGood[goodKey as keyof Goods] =
                            (byGood[goodKey as keyof Goods] ?? 0) + (qty ?? 0);
                    }
                }
                for (const [goodKey, qty] of Object.entries(warehouseSalesQty)) {
                    byGood[goodKey as keyof Goods] =
                        (byGood[goodKey as keyof Goods] ?? 0) + (qty ?? 0);
                }
                return byGood;
            })(),
            sectorInputsConsumedByGood: sumGoodsRequirements,
            sectorProductionByGood: sumGoodsProduction,
            capitalPurchasesByGood: capitalPurchasesByGood,
            wagesByPop: Object.fromEntries(
                populationKeys.map(k => [k, (population[k].number * (adjustedSalaries[k] ?? 0))])
            ) as Record<keyof Population, number>,
            spendingByPop,
            sectorInputsPurchasedBySector: purchasedBySector,
            sectorInputsConsumedBySector: (() => {
                const bySector: Record<string, Partial<Goods>> = {};
                for (const bid of finalSectorBids) {
                    bySector[bid.name] = sectorResults[bid.name]?.consumedGoods ?? {};
                }
                return bySector;
            })(),
            sectorInputRefundsBySector: refundBySector,
            sectorInputRefundQuantitiesBySector: (() => {
                const bySector: Record<string, Partial<Goods>> = {};
                for (const bid of finalSectorBids) {
                    const sectorName = bid.name;
                    const purchases = purchasedBySector?.[sectorName] ?? {};
                    const consumed = sectorResults[sectorName]?.consumedGoods ?? {};
                    bySector[sectorName] = {};
                    for (const [goodKey, purchasedQty] of Object.entries(purchases)) {
                        const gKey = goodKey as keyof Goods;
                        const purchased = Number(purchasedQty);
                        const consumedQty = Number(consumed[gKey] ?? 0);
                        const refundedQty = purchased - consumedQty;
                        if (refundedQty > TOLERANCE.FLOAT_EPSILON) {
                            bySector[sectorName][gKey] = refundedQty;
                        }
                    }
                }
                return bySector;
            })(),
            sectorInputRefundAmountsBySector: (() => {
                const bySector: Record<string, number> = {};
                for (const bid of finalSectorBids) {
                    const sectorName = bid.name;
                    const purchases = purchasedBySector?.[sectorName] ?? {};
                    const consumed = sectorResults[sectorName]?.consumedGoods ?? {};
                    let sectorRefundAmount = 0;
                    for (const [goodKey, purchasedQty] of Object.entries(purchases)) {
                        const gKey = goodKey as keyof Goods;
                        const purchased = Number(purchasedQty);
                        const consumedQty = Number(consumed[gKey] ?? 0);
                        const refundedQty = purchased - consumedQty;
                        if (refundedQty > TOLERANCE.FLOAT_EPSILON) {
                            const price = prices[gKey] ?? 0;
                            sectorRefundAmount += refundedQty * price;
                        }
                    }
                    if (sectorRefundAmount > 0) {
                        bySector[sectorName] = sectorRefundAmount;
                    }
                }
                return bySector;
            })(),
            returnedInputsByGood: returnedGoods,
            sectorInputPaymentBreakdown,
            purchaseProvenance,
            treasurySubsidiesPaid: Object.fromEntries(subsidies.map(s => [s.sectorName, s.amount])),
        },
    };

    if (!validateTickResult(result)) {
        console.error(`[IndustryTick] Invalid committed state for ${entityId}, rejecting tick`);
        return { patch: null, result: null, wageMemory: {}, deprivation: {} };
    }

    const patch = buildPatch(last, result, tick);

    return { patch, result, wageMemory: { ...wageMemory }, deprivation: { ...deprivation } };
}

function validatePrices(
    prices: Record<keyof Goods, number>
): Record<keyof Goods, number> {
    const validated = { ...prices };

    for (const key of GOODS_KEYS) {
        const value = validated[key];

        if (!Number.isFinite(value) || value < 0) {
            throw new Error(`Invalid or missing price for ${key}: ${value}`);
        }
    }

    return validated;
}

function aggregateGoodsRequirements(
    ...sources: Partial<Goods>[]
): Partial<Goods> {
    const result: Partial<Goods> = {};
    for (const source of sources) {
        for (const [key, amount] of Object.entries(source)) {
            const goodKey = key as keyof Goods;
            result[goodKey] = (result[goodKey] ?? 0) + (amount ?? 0);
        }
    }
    return result;
}

function calculateMarketRatios(
    sectorBids: SectorBid[],
    population: Population,
): { workerMarketRatios: Record<keyof Population, number> } {
    const totalIdealWorkerDemand = {} as Record<keyof Population, number>;

    for (const bid of sectorBids) {
        for (const [key, value] of Object.entries(bid.idealWorkerDemand)) {
            totalIdealWorkerDemand[key as keyof Population] = (totalIdealWorkerDemand[key as keyof Population] ?? 0) + value;
        }
    }

    const workerAvailable = {} as Record<keyof Population, number>;
    for (const [key, pop] of Object.entries(population)) {
        workerAvailable[key as keyof Population] = pop.number;
    }

    return {
        workerMarketRatios: computeMarketRatios(totalIdealWorkerDemand, workerAvailable),
    };
}

function finalizeGoods(
    openingGoods: Goods,
    currentGoods: Goods,
    sumGoodsProduction: Goods,
    totalGoodsRequirements: Goods,
    capitalPurchasesByGood: Partial<Goods>,
    householdConsumption: Partial<Goods>,
    population: Population
): Goods {
    const epsilon = TOLERANCE.FLOAT_EPSILON;
    const finalGoods = { ...openingGoods } as Goods;

    for (const goodKey of Object.keys(basePrices) as (keyof Goods)[]) {
        const production = sumGoodsProduction[goodKey] ?? 0;
        const totalRequirements = totalGoodsRequirements[goodKey] ?? 0;
        const capitalPurchases = capitalPurchasesByGood[goodKey] ?? 0;
        const hhConsumption = householdConsumption[goodKey] ?? 0;
        const opening = openingGoods[goodKey] ?? 0;

        for (const [label, value] of [
            ["production", production],
            ["totalRequirements", totalRequirements],
            ["capital purchases", capitalPurchases],
            ["household consumption", hhConsumption],
        ] as const) {
            if (!Number.isFinite(value) || value < 0) {
                throw new Error(`Invalid ${label} for ${goodKey}: ${value}`);
            }
        }

        if (goodKey === "waste") continue;

        const isNonCumulative = NON_CUMULATING_GOODS.has(goodKey);
        let closing: number;

        if (isNonCumulative) {
            // For non-cumulative: production - sectorRequirements - householdConsumption
            // totalRequirements includes capitalPurchases, so subtract it out
            const sectorRequirements = totalRequirements - capitalPurchases;
            closing = production - sectorRequirements - hhConsumption;
        } else {
            // For cumulative: opening + production - totalRequirements - householdConsumption
            // totalRequirements already includes capitalPurchases
            closing = opening + production - totalRequirements - hhConsumption;
        }

        if (!Number.isFinite(closing)) {
            throw new Error(`Inventory overflow for ${goodKey}`);
        }

        if (closing < -epsilon) {
            closing = 0;
        }

        finalGoods[goodKey] = Math.max(0, closing);
    }

    const totalPopulation = Object.values(population).reduce((sum, pop) => {
        if (!Number.isFinite(pop.number) || pop.number < 0) {
            throw new Error("Invalid population while calculating waste");
        }
        return sum + pop.number;
    }, 0);

    if (!Number.isFinite(totalPopulation)) {
        throw new Error("Total population overflow while calculating waste");
    }

    if (
        !Number.isFinite(wastePerPerson) ||
        wastePerPerson < 0 ||
        !Number.isFinite(wasteDecayRate) ||
        wasteDecayRate < 0 ||
        wasteDecayRate > 1
    ) {
        throw new Error("Invalid waste generation or decay configuration");
    }

    const openingWaste = currentGoods.waste ?? 0;
    if (!Number.isFinite(openingWaste) || openingWaste < 0) {
        throw new Error("Invalid opening waste inventory");
    }

    const populationWaste = totalPopulation * wastePerPerson;
    const productionWaste = sumGoodsProduction.waste ?? 0;
    const closingWaste =
        openingWaste +
        populationWaste +
        productionWaste -
        wasteDecayRate * openingWaste;

    if (!Number.isFinite(closingWaste)) {
        throw new Error("Waste inventory overflow");
    }

    finalGoods.waste = Math.max(0, closingWaste);

    return finalGoods;
}

function validateTickResult(result: IndustryTickResult): boolean {
    for (const [key, value] of Object.entries(result.goods)) {
        if (!Number.isFinite(value) || value < 0) {
            console.error(`[IndustryTick] Invalid goods value for ${result.entityId}.${key}: ${value}`);
            return false;
        }
    }
    for (const [key, value] of Object.entries(result.goodsRequirements)) {
        if (!Number.isFinite(value) || value < 0) {
            console.error(`[IndustryTick] Invalid goodsRequirements value for ${result.entityId}.${key}: ${value}`);
            return false;
        }
    }
    for (const [key, value] of Object.entries(result.goodsProduction)) {
        if (!Number.isFinite(value) || value < 0) {
            console.error(`[IndustryTick] Invalid goodsProduction value for ${result.entityId}.${key}: ${value}`);
            return false;
        }
    }

    for (const [name, value] of Object.entries(result.money)) {
        if (!Number.isFinite(value) || value < 0) {
            console.error(`[IndustryTick] Invalid money value for ${result.entityId}.${name}: ${value}`);
            return false;
        }
    }
    if (!Number.isFinite(result.colonyTreasury) || result.colonyTreasury < 0) {
        console.error(`[IndustryTick] Invalid colonyTreasury for ${result.entityId}: ${result.colonyTreasury}`);
        return false;
    }
    if (!Number.isFinite(result.householdMoney) || result.householdMoney < 0) {
        console.error(`[IndustryTick] Invalid householdMoney for ${result.entityId}: ${result.householdMoney}`);
        return false;
    }

    for (const [sectorName, stock] of Object.entries(result.capitalStock)) {
        for (const [key, value] of Object.entries(stock)) {
            if (!Number.isFinite(value) || value < 0) {
                console.error(`[IndustryTick] Invalid capital stock for ${result.entityId}.${sectorName}.${key}: ${value}`);
                return false;
            }
        }
    }

    for (const [key, pop] of Object.entries(result.population)) {
        if (!Number.isFinite(pop.number) || pop.number < 0) {
            console.error(`[IndustryTick] Invalid population number for ${result.entityId}.${key}: ${pop.number}`);
            return false;
        }
        if (!Number.isFinite(pop.wealth) || pop.wealth < 0) {
            console.error(`[IndustryTick] Invalid population wealth for ${result.entityId}.${key}: ${pop.wealth}`);
            return false;
        }
    }

    const populationCash = Object.values(result.population)
        .reduce((sum, pop) => sum + pop.wealth, 0);

    if (Math.abs(populationCash - result.householdMoney) > tolOf(populationCash)) {
        console.error(
            `[IndustryTick] Household cash does not match population wealth for ${result.entityId}: ` +
            `population=${populationCash}, householdMoney=${result.householdMoney}`,
        );
        return false;
    }

    for (const [key, update] of Object.entries(result.populationUpdates)) {
        if (!update) continue;

        if (update.wealth !== undefined &&
            (!Number.isFinite(update.wealth) || update.wealth < 0)) {
            console.error(`[IndustryTick] Invalid population update wealth for ${result.entityId}.${key}`);
            return false;
        }

        if (update.number !== undefined &&
            (!Number.isFinite(update.number) || update.number < 0)) {
            console.error(`[IndustryTick] Invalid population update number for ${result.entityId}.${key}`);
            return false;
        }
    }

    for (const [key, value] of Object.entries(result.wages)) {
        if (!Number.isFinite(value) || value < 0) {
            console.error(`[IndustryTick] Invalid wage value for ${result.entityId}.${key}: ${value}`);
            return false;
        }
    }

    const accountingFields: Record<string, Record<string, number> | undefined> = {
        sectorProductionByGood: result.accounting.sectorProductionByGood,
        sectorInputsConsumedByGood: result.accounting.sectorInputsConsumedByGood,
        householdSalesByGood: result.accounting.householdSalesByGood,
        sectorProductionSalesByGood: result.accounting.sectorProductionSalesByGood,
        capitalPurchasesByGood: result.accounting.capitalPurchasesByGood,
        wagesByPop: result.accounting.wagesByPop,
        spendingByPop: result.accounting.spendingByPop,
    };
    for (const [fieldName, field] of Object.entries(accountingFields)) {
        if (!field) continue;
        for (const [key, value] of Object.entries(field)) {
            if (!Number.isFinite(value) || value < 0) {
                console.error(
                    `[IndustryTick] Invalid accounting value for ${result.entityId}.${fieldName}.${key}: ${value}`,
                );
                return false;
            }
        }
    }

    const refundQuantitiesField = result.accounting.sectorInputRefundQuantitiesBySector;
    if (refundQuantitiesField) {
        for (const [sectorName, goodMap] of Object.entries(refundQuantitiesField)) {
            if (!goodMap || typeof goodMap !== "object") {
                console.error(`[IndustryTick] Malformed sectorInputRefundQuantitiesBySector for ${result.entityId}.${sectorName}`);
                return false;
            }
            for (const [goodKey, value] of Object.entries(goodMap)) {
                if (!Number.isFinite(value) || value < 0) {
                    console.error(
                        `[IndustryTick] Invalid sectorInputRefundQuantitiesBySector value for ${result.entityId}.${sectorName}.${goodKey}: ${value}`,
                    );
                    return false;
                }
            }
        }
    }

    const refundAmountsField = result.accounting.sectorInputRefundAmountsBySector;
    if (refundAmountsField) {
        for (const [sectorName, value] of Object.entries(refundAmountsField)) {
            if (!Number.isFinite(value) || value < 0) {
                console.error(
                    `[IndustryTick] Invalid sectorInputRefundAmountsBySector value for ${result.entityId}.${sectorName}: ${value}`,
                );
                return false;
            }
        }
    }

    const purchasedBySector = result.accounting.sectorInputsPurchasedBySector;
    const consumedBySector = result.accounting.sectorInputsConsumedBySector;
    const refundQuantitiesBySector = result.accounting.sectorInputRefundQuantitiesBySector;

    if (purchasedBySector && consumedBySector && refundQuantitiesBySector) {
        for (const [sectorName, purchases] of Object.entries(purchasedBySector)) {
            const consumedByGood = consumedBySector[sectorName] ?? {};
            const refundedByGood = refundQuantitiesBySector[sectorName] ?? {};

            if (!purchases || typeof purchases !== "object" ||
                !consumedByGood || typeof consumedByGood !== "object" ||
                !refundedByGood || typeof refundedByGood !== "object") {
                console.error(`[IndustryTick] Malformed reconciliation data for ${result.entityId}.${sectorName}`);
                return false;
            }

            const allGoods = new Set<keyof Goods>([
                ...Object.keys(purchases) as (keyof Goods)[],
                ...Object.keys(consumedByGood) as (keyof Goods)[],
                ...Object.keys(refundedByGood) as (keyof Goods)[],
            ]);

            for (const goodKey of allGoods) {
                const purchased = purchases[goodKey] ?? 0;
                const consumedQty = consumedByGood[goodKey] ?? 0;
                const refundedQty = refundedByGood[goodKey] ?? 0;

                if (!Number.isFinite(purchased) || purchased < 0 ||
                    !Number.isFinite(consumedQty) || consumedQty < 0 ||
                    !Number.isFinite(refundedQty) || refundedQty < 0) {
                    console.error(`[IndustryTick] Invalid reconciliation values for ${result.entityId}.${sectorName}.${goodKey}`);
                    return false;
                }

                const expected = consumedQty + refundedQty;
                if (!nearlyEqual(purchased, expected)) {
                    console.error(
                        `[IndustryTick] Reconciliation failed for ${result.entityId}.${sectorName}.${goodKey}: ` +
                        `purchased=${purchased}, consumed=${consumedQty}, refunded=${refundedQty}, expected=${expected}`
                    );
                    return false;
                }
            }
        }
    }

    return true;
}

function buildPatch(last: IndustryTickResult | undefined, result: IndustryTickResult, tick: number): IndustryTickPatch | null {
    const patch: IndustryTickPatch = { entityId: result.entityId, tick };
    let hasChanged = false;

    hasChanged = trySetPatchField(patch as any, "goods", last?.goods, result.goods, shallowDiff) || hasChanged;
    hasChanged = trySetPatchField(patch as any, "goodsRequirements", last?.goodsRequirements, result.goodsRequirements, shallowDiff) || hasChanged;
    hasChanged = trySetPatchField(patch as any, "goodsProduction", last?.goodsProduction, result.goodsProduction, shallowDiff) || hasChanged;
    hasChanged = trySetPatchField(patch as any, "workingWorkers", last?.workingWorkers, result.workingWorkers, populationDiff) || hasChanged;
    hasChanged = trySetPatchField(patch as any, "freeWorkers", last?.freeWorkers, result.freeWorkers, populationDiff) || hasChanged;

    if (last?.populationUpdates !== result.populationUpdates) {
        const updatedPop: IndustryTickPatch["populationUpdates"] = {};
        let popChanged = false;
        for (const key in result.populationUpdates) {
            const oldUpdate = last?.populationUpdates[key as keyof Population];
            const newUpdate = result.populationUpdates[key as keyof Population];
            if (!oldUpdate || populationUpdateDiff(oldUpdate, newUpdate)) {
                updatedPop[key as keyof Population] = newUpdate;
                popChanged = true;
            }
        }
        if (popChanged) {
            patch.populationUpdates = updatedPop;
            hasChanged = true;
        }
    }

    hasChanged = trySetPatchField(patch as any, "sectorProfits", last?.sectorProfits, result.sectorProfits, shallowDiff) || hasChanged;
    hasChanged = trySetPatchField(patch as any, "sectorRevenue", last?.sectorRevenue, result.sectorRevenue, shallowDiff) || hasChanged;
    hasChanged = trySetPatchField(patch as any, "wages", last?.wages, result.wages, shallowDiff) || hasChanged;
    hasChanged = trySetPatchField(patch as any, "sectorLaborCosts", last?.sectorLaborCosts, result.sectorLaborCosts, shallowDiff) || hasChanged;
    hasChanged = trySetPatchField(patch as any, "sectorInputCosts", last?.sectorInputCosts, result.sectorInputCosts, shallowDiff) || hasChanged;
    hasChanged = trySetPatchField(patch as any, "populationProfits", last?.populationProfits, result.populationProfits, shallowDiff) || hasChanged;
    hasChanged = trySetPatchField(patch as any, "sectorUtilization", last?.sectorUtilization, result.sectorUtilization, shallowDiff) || hasChanged;
    hasChanged = trySetPatchField(patch as any, "sectorStopReason", last?.sectorStopReason, result.sectorStopReason, shallowDiff) || hasChanged;
    hasChanged = trySetPatchField(patch as any, "capitalStock", last?.capitalStock, result.capitalStock, shallowDiff) || hasChanged;
    hasChanged = trySetPatchField(patch as any, "money", last?.money, result.money, shallowDiff) || hasChanged;
    if (last?.colonyTreasury !== result.colonyTreasury) {
        patch.colonyTreasury = result.colonyTreasury;
        hasChanged = true;
    }
    if (last?.householdMoney !== result.householdMoney) {
        patch.householdMoney = result.householdMoney;
        hasChanged = true;
    }

    const sectorResultsPatch = buildSectorResultsPatch(last?.sectorResults, result.sectorResults);
    if (sectorResultsPatch) { patch.sectorResults = sectorResultsPatch; hasChanged = true; }

    patch.metrics = {
        populationUpdates: result.populationUpdates,
        workingWorkers: result.workingWorkers,
        freeWorkers: result.freeWorkers,
        goodsProduction: result.goodsProduction,
        goodsRequirements: result.goodsRequirements,
        sectorResults: result.sectorResults,
        sectorUtilization: result.sectorUtilization,
        sectorLaborCosts: result.sectorLaborCosts,
        sectorInputCosts: result.sectorInputCosts,
        accounting: result.accounting,
        money: result.money,
        colonyTreasury: result.colonyTreasury,
        treasuryRevenue: result.treasuryRevenue,
        treasuryExpenditure: result.treasuryExpenditure,
    };
    hasChanged = true;

    return hasChanged ? patch : null;
}

self.onmessage = (event: MessageEvent<IndustryMainToWorkerMessage>) => {
    const data = event.data;

    if (data.type === "tick") {
        handleTickBatch(data);
    } else if (data.type === "commit") {
        handleCommit(data);
    } else if (data.type === "abort") {
        handleAbort(data);
    }
};

function handleTickBatch(data: IndustryWorkerBatchMessage) {
    const { batchId, jobs } = data;
    const outcomes: IndustryWorkerOutcome[] = [];

    const activeEntityIds = new Set<string>();
    for (const job of jobs) {
        activeEntityIds.add(job.entityId);
    }

    pruneMemory(colonyWageMemory, activeEntityIds);
    pruneMemory(colonyDeprivationMemory, activeEntityIds);
    pruneMemory(lastResults, activeEntityIds);

    for (const job of jobs) {
        const { jobId, entityId, simulationTick, input } = job;

        try {
            if (!input.entityId || !input.goods || !input.population) {
                throw new Error(`Invalid input for entity ${entityId}: missing required fields`);
            }

            const inputCopy = {
                ...input,
                goods: { ...input.goods },
                population: { ...input.population },
                activeSectors: new Set(input.activeSectors),
                activeLaws: new Set(input.activeLaws),
                techMultipliers: { ...input.techMultipliers },
                capitalStock: Object.fromEntries(
                    Object.entries(input.capitalStock).map(([k, v]) => [k, { ...v }])
                ) as Record<keyof IndustrialSectors, Partial<Goods>>,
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

            const { patch, result, wageMemory: newWageMemory, deprivation: newDeprivation } = processIndustry(inputCopy, lastResults);

            if (patch && result) {
                pendingStates.set(jobId, {
                    jobId,
                    entityId,
                    simulationTick,
                    result,
                    wageMemory: newWageMemory,
                    deprivation: newDeprivation,
                });

                outcomes.push({
                    jobId,
                    entityId,
                    simulationTick,
                    status: "success",
                    patch,
                });
            } else {
                outcomes.push({
                    jobId,
                    entityId,
                    simulationTick,
                    status: "success",
                    patch: { entityId, tick: simulationTick },
                });
            }
        } catch (err) {
            console.error(`[IndustryTick] Industry ${entityId} failed:`, err);
            outcomes.push({
                jobId,
                entityId,
                simulationTick,
                status: "failure",
                error: err instanceof Error ? err.message : String(err),
            });
        }
    }

    // Add hash to successful outcomes for determinism tracking
    for (const outcome of outcomes) {
        if (outcome.status === "success" && outcome.patch) {
            const { hash, json } = computeDetailedStateHash(outcome.patch);
            (outcome as any).hash = hash;
            (outcome as any).hashJson = json;
        }
    }

    self.postMessage({
        type: "result",
        batchId,
        outcomes,
    } as IndustryWorkerToMainMessage);
}

function handleCommit(data: IndustryWorkerCommitMessage) {
    const { batchId, jobIds } = data;

    for (const jobId of jobIds) {
        const state = pendingStates.get(jobId);
        if (!state) {
            console.warn(`Commit for unknown job ${jobId} in batch ${batchId}`);
            continue;
        }

        lastResults.set(state.entityId, state.result);
        colonyWageMemory.set(state.entityId, state.wageMemory);
        colonyDeprivationMemory.set(state.entityId, state.deprivation);
        pendingStates.delete(jobId);
    }
}

function handleAbort(data: IndustryWorkerAbortMessage) {
    const { batchId, jobIds } = data;

    for (const jobId of jobIds) {
        const state = pendingStates.get(jobId);
        if (!state) {
            console.warn(`Abort for unknown job ${jobId} in batch ${batchId}`);
            continue;
        }

        pendingStates.delete(jobId);
    }
}