import { Population, PopulationBreakdown } from "../data/Population";
import { populationGroupDiff } from "./populationGroupDiff";
import { RecordPatch } from "./IndustryTickPatch";

export function populationDiff(old: Population | undefined, newPop: Population): RecordPatch<Population> | null {
    if(!old) return { updates: newPop as Partial<Population>, deletedKeys: [] };
    const updates: Partial<Population> = {};
    const deletedKeys: Array<keyof Population> = [];
    let hasChanged = false;
    for(const key in newPop) {
        const oldGroup = old[key as keyof Population];
        const newGroup = newPop[key as keyof Population];
        const groupDiff = populationGroupDiff(oldGroup, newGroup);
        if(groupDiff) {
            updates[key as keyof Population] = groupDiff as PopulationBreakdown;
            hasChanged = true;
        }
    }
    
    for(const key in old) {
        if(!(key in newPop)) {
            deletedKeys.push(key as keyof Population);
            hasChanged = true;
        }
    }
    
    return hasChanged ? { updates, deletedKeys } : null;
}
