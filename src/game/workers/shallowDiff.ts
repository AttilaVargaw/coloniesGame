import { RecordPatch } from "./IndustryTickPatch";

export function shallowDiff<T extends Record<string, any>>(oldObj: T | undefined, newObj: T): RecordPatch<T> | null {
    if(!oldObj) return { updates: newObj, deletedKeys: [] };
    const updates: Partial<T> = {};
    const deletedKeys: Array<keyof T> = [];
    let hasChanged = false;
    
    for(const key in newObj) {
        if(oldObj[key as keyof T] !== newObj[key as keyof T]) {
            updates[key as keyof T] = newObj[key as keyof T];
            hasChanged = true;
        }
    }
    
    for(const key in oldObj) {
        if(!(key in newObj)) {
            deletedKeys.push(key as keyof T);
            hasChanged = true;
        }
    }
    
    return hasChanged ? { updates, deletedKeys } : null;
}
