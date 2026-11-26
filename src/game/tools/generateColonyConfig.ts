import type { IndustrialSectors } from "../components/Factories";
import { SettlementType } from "../components/industryComponent";
import { createStarterPopulation } from "../data/getPopulationBreakdown";
import { Goods, basePrices } from "../data/Goods";
import { Population } from "../data/Population";
import { createStarterWarehouse } from "../factories/createStarterWarehouse";
import type { IndustryTickInput, PriceSnapshot } from "../workers/IndustryTickInput";
import { ColonyConfig, DEFAULT_CONFIG, seedCapitalStock } from "./economyConfigGenerator";
import { industrySectorBlueprints } from "../systems/sectorBlueprints";

export function generateColonyConfig(
	config: Partial<ColonyConfig> = {},
	capitalStockMultipliers?: Partial<Record<keyof IndustrialSectors, number>>,
	occupationStarterRatioOverride?: Partial<Record<keyof Population, number>>
): IndustryTickInput {
	const cfg = { ...DEFAULT_CONFIG, ...config };
	const { populationSize, activeSectors, starterMoneyPerSector, capitalStockMultiplier } = cfg;

	const goods = createStarterWarehouse(populationSize);
	for(const key of Object.keys(goods) as (keyof Goods)[]) {
		goods[key] *= cfg.initialGoodsMultipliers.get(key) ?? 91;
	}
	const population = createStarterPopulation(populationSize, occupationStarterRatioOverride);

	const money: Record<keyof IndustrialSectors, number> = {} as Record<keyof IndustrialSectors, number>;
	const capitalStock: Record<keyof IndustrialSectors, Partial<Goods>> = {} as Record<keyof IndustrialSectors, Partial<Goods>>;
	const techMultipliers: Record<keyof IndustrialSectors, number> = {} as Record<keyof IndustrialSectors, number>;
	const sectorInvestment: Record<keyof IndustrialSectors, number> = {} as Record<keyof IndustrialSectors, number>;
	const selectedMethod: Record<keyof IndustrialSectors, string | null> = {} as Record<keyof IndustrialSectors, string | null>;

	for(const sector of activeSectors) {
		const sectorMultiplier = capitalStockMultipliers?.[sector] ?? capitalStockMultiplier;
		money[sector] = starterMoneyPerSector * sectorMultiplier;
		capitalStock[sector] = seedCapitalStock(sector, sectorMultiplier);
		techMultipliers[sector] = 1;
		sectorInvestment[sector] = 0;
		selectedMethod[sector] = null;
	}

	const prices: PriceSnapshot = {
		entityId: "test-colony",
		sourceTick: 0,
		effectiveTick: 1,
		prices: { ...basePrices },
	};

	// Calculate governance capacity and demand
	let governanceCapacity = 0;
	let totalGovernanceDemand = 0;
	let lawEnforcementCapacity = 0;
	let totalLawEnforcementDemand = 0;
	let defenseCapacity = 0;
	let totalDefenseDemand = 0;
	for (const sector of activeSectors) {
		const blueprint = industrySectorBlueprints.get(sector);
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

	return {
		entityId: "test-colony",
		jobId: "test-job",
		activeSectors: new Set(activeSectors),
		goods,
		population,
		techMultipliers,
		capitalStock,
		money,
		settlementType: "colony" as SettlementType,
		allowedSectors: [...activeSectors],
		workerEfficiencyMultipliers: Object.fromEntries(
			Object.keys(population).map((k) => [k, 1])
		) as Record<keyof Population, number>,
		materialRequirementMultipliers: Object.fromEntries(
			Object.keys(goods).map((k) => [k, 1])
		) as Record<keyof Goods, number>,
		capitalMultipliers: Object.fromEntries(
			Array.from(activeSectors).map((k) => [k, 1])
		) as Record<keyof IndustrialSectors, number>,
		selectedMethod,
		colonyTreasury: 0,
		sectorInvestment,
		activeLaws: new Set(),
		tick: 0,
		producerInventories: {},
		prices,
		governanceCapacity,
		totalGovernanceDemand,
		lawEnforcementCapacity,
		totalLawEnforcementDemand,
		defenseCapacity,
		totalDefenseDemand,
	};
}
