// @ts-nocheck
import type { IndustryTickInput } from "../../../workers/IndustryTickInput";
import { IndustryComponent } from "@game/components/industryComponent";
import { Goods } from "@game/data/Goods";
import { Population, baseSalaries } from "@game/data/Population";
import { createEmptyWarehouse } from "@game/factories/createStarterWarehouse";
import { createStarterPopulation } from "@game/data/getPopulationBreakdown";
import { PriceSnapshot } from "../../../workers/IndustryTickInput";
import { ColonyType } from "@game/constants";
import type { IndustrialSectors } from "@game/components/Factories";
import { generateJobId } from "../../../workers/IndustryWorkerMessages";
import { basePrices } from "@game/data/Goods";
import { Entity } from "@engine/entities/entity";

export function createTestGoods(overrides: Partial<Goods> = {}): Goods {
    const defaultGoods: Goods = {
        food: 1000,
        water: 1000,
        energy: 1000,
        healthcare: 500,
        agriculturalGoods: 500,
        consumerGoods: 300,
        constructionMaterials: 300,
        electronics: 100,
        luxuryGoods: 50,
        services: 200,
        rawMaterials: 500,
        refinedMaterials: 300,
        fuel: 300,
        chemicals: 200,
        metals: 300,
        textiles: 200,
        waste: 0,
        tourism: 0,
        militaryEquipment: 0,
        buildings: 0,
        software: 0,
        research: 0,
        entertainment: 0,
        education: 0,
        financialServices: 0,
        biotechnology: 0,
        nanotechnology: 0,
        robotics: 0,
        aerospace: 0,
    };
    return { ...defaultGoods, ...overrides };
}

export function createTestPopulation(overrides: Partial<Population> = {}): Population {
    const createPop = (number: number, wealth: number) => ({
        number,
        qol: 1,
        expectedQol: 1,
        populationChange: 0,
        wealth,
        requirements: {},
    });

    const defaultPop: Population = {
        worker: createPop(1000, 1000),
        stayAtHome: createPop(100, 500),
        retired: createPop(50, 2000),
        student: createPop(200, 0),
        clergy: createPop(20, 500),
        clerks: createPop(100, 1000),
        engineer: createPop(50, 2000),
        farmer: createPop(300, 800),
        miner: createPop(100, 1200),
        soldier: createPop(50, 1500),
        scientist: createPop(30, 3000),
        merchant: createPop(80, 2000),
        artisan: createPop(50, 1500),
        noble: createPop(10, 10000),
        entertainer: createPop(20, 2000),
        bureaucrat: createPop(30, 2000),
        physician: createPop(20, 3000),
        teacher: createPop(50, 1500),
        lawyer: createPop(20, 3000),
        banker: createPop(10, 5000),
        pilot: createPop(20, 2000),
        politician: createPop(10, 5000),
    };
    return { ...defaultPop, ...overrides };
}

export function createTestPriceSnapshot(entityId: string, effectiveTick: number): PriceSnapshot {
    return {
        entityId,
        sourceTick: effectiveTick - 1,
        effectiveTick,
        prices: { ...basePrices },
    };
}

export function createTestIndustryComponent(overrides: Partial<IndustryComponent> = {}): IndustryComponent {
    const activeSectors = new Set<keyof IndustrialSectors>(["construction", "farm", "powerPlant"]);
    const goods = createTestGoods();
    const population = createTestPopulation();

    const component = new IndustryComponent(
        activeSectors,
        goods,
        population,
        "colony",
        "colony",
        { construction: 10000, farm: 10000, powerPlant: 10000 },
        { construction: {}, farm: {}, powerPlant: {} },
        100000,
        { construction: {}, farm: {}, powerPlant: {} }
    );

    component.techMultipliers = { construction: 1, farm: 1, powerPlant: 1 };
    component.workerEfficiencyMultipliers = {};
    component.materialRequirementMultipliers = {};
    component.capitalMultipliers = { construction: 1, farm: 1, powerPlant: 1 };
    component.selectedMethod = { construction: null, farm: null, powerPlant: null };
    component.sectorInvestment = { construction: 1000, farm: 1000, powerPlant: 1000 };
    component.activeLaws = new Set();
    component.producerInventories = {};

    // Apply overrides directly to the component instance
    Object.assign(component, overrides);
    return component;
}

export function createTestIndustryInput(overrides: Partial<IndustryTickInput> = {}): IndustryTickInput {
    const entityId = overrides.entityId ?? "test-colony";
    const tick = overrides.tick ?? 1;

    return {
        entityId,
        jobId: generateJobId(),
        activeSectors: new Set(["construction", "farm", "powerPlant"]),
        goods: createTestGoods(),
        population: createTestPopulation(),
        techMultipliers: { construction: 1, farm: 1, powerPlant: 1 },
        capitalStock: { construction: {}, farm: {}, powerPlant: {} },
        money: { construction: 10000, farm: 10000, powerPlant: 10000 },
        settlementType: "colony",
        allowedSectors: ["construction", "farm", "powerPlant"],
        workerEfficiencyMultipliers: {},
        materialRequirementMultipliers: {},
        capitalMultipliers: { construction: 1, farm: 1, powerPlant: 1 },
        selectedMethod: { construction: null, farm: null, powerPlant: null },
        colonyTreasury: 100000,
        sectorInvestment: { construction: 1000, farm: 1000, powerPlant: 1000 },
        activeLaws: new Set(),
        tick,
        producerInventories: {},
        prices: createTestPriceSnapshot(entityId, tick),
        governanceCapacity: 1000,
        totalGovernanceDemand: 500,
        lawEnforcementCapacity: 1000,
        totalLawEnforcementDemand: 500,
        defenseCapacity: 1000,
        totalDefenseDemand: 500,
        ...overrides,
    };
}

export function createTestColony(id: string = "test-colony") {
    const industry = createTestIndustryComponent();
    return {
        id,
        industry,
        latestAppliedTick: 0,
        inFlightTick: undefined as number | undefined,
        inFlightJobId: undefined as string | undefined,
        targetTick: 0,
        retryCount: 0,
    };
}

export function createMockEntity(id: string, industry?: IndustryComponent) {
    const entity = new Entity(id);
    if (industry) {
        entity.addComponent(industry);
    }
    return entity;
}