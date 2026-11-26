import { DeterminismComparison, DeterminismReport } from "./determinismHarness";

export interface DivergenceAnalysis {
    firstDivergentTick: number | null;
    firstDivergentEntity: string | null;
    firstDivergentField: string | null;
    expectedValue: any;
    actualValue: any;
    allDivergences: DeterminismComparison[];
}

export function analyzeDivergence(report: DeterminismReport): DivergenceAnalysis {
    const divergentComparisons = report.comparisons.filter(c => !c.match);
    
    if (divergentComparisons.length === 0) {
        return {
            firstDivergentTick: null,
            firstDivergentEntity: null,
            firstDivergentField: null,
            expectedValue: null,
            actualValue: null,
            allDivergences: [],
        };
    }

    // Sort by tick, then by entity ID to find the first divergence
    divergentComparisons.sort((a, b) => {
        if (a.tick !== b.tick) return a.tick - b.tick;
        return a.entityId.localeCompare(b.entityId);
    });

    const first = divergentComparisons[0];
    const firstDivergentField = first.divergentFields[0] || 'unknown';
    
    // Parse the JSON to get expected and actual values for the first divergent field
    let expectedValue: any = null;
    let actualValue: any = null;
    
    if (firstDivergentField !== 'unknown') {
        try {
            const objA = JSON.parse(first.jsonA);
            const objB = JSON.parse(first.jsonB);
            
            function getValue(obj: any, path: string): any {
                const parts = path.split('.');
                let current = obj;
                for (const part of parts) {
                    if (current === null || current === undefined) return undefined;
                    const arrayMatch = part.match(/^(.+)\[(\d+)\]$/);
                    if (arrayMatch) {
                        current = current[arrayMatch[1]];
                        if (current === null || current === undefined) return undefined;
                        current = current[parseInt(arrayMatch[2])];
                    } else {
                        current = current[part];
                    }
                }
                return current;
            }
            
            expectedValue = getValue(objA, firstDivergentField);
            actualValue = getValue(objB, firstDivergentField);
        } catch (e) {
            // Ignore parsing errors
        }
    }

    return {
        firstDivergentTick: first.tick,
        firstDivergentEntity: first.entityId,
        firstDivergentField,
        expectedValue,
        actualValue,
        allDivergences: divergentComparisons,
    };
}

export function printDivergenceReport(analysis: DivergenceAnalysis): string {
    if (analysis.firstDivergentTick === null) {
        return "No divergences detected - all states match perfectly.";
    }

    let output = "=== DIVERGENCE ANALYSIS ===\n";
    output += `First divergent tick: ${analysis.firstDivergentTick}\n`;
    output += `First divergent entity: ${analysis.firstDivergentEntity}\n`;
    output += `First divergent field: ${analysis.firstDivergentField}\n`;
    output += `Expected value: ${JSON.stringify(analysis.expectedValue)}\n`;
    output += `Actual value: ${JSON.stringify(analysis.actualValue)}\n`;
    output += `\nAll divergences (${analysis.allDivergences.length}):\n`;
    
    for (const div of analysis.allDivergences) {
        output += `  Tick ${div.tick}, Entity ${div.entityId}: ${div.divergentFields.join(', ')}\n`;
    }
    
    return output;
}

export function findDivergenceByField(report: any, fieldPath: string): any[] {
    const results = [];
    
    for (const comparison of report.comparisons) {
        if (!comparison.match) {
            try {
                const objA = JSON.parse(comparison.jsonA);
                const objB = JSON.parse(comparison.jsonB);
                
                function getValue(obj: any, path: string): any {
                    const parts = path.split('.');
                    let current = obj;
                    for (const part of parts) {
                        if (current === null || current === undefined) return undefined;
                        const arrayMatch = part.match(/^(.+)\[(\d+)\]$/);
                        if (arrayMatch) {
                            current = current[arrayMatch[1]];
                            if (current === null || current === undefined) return undefined;
                            current = current[parseInt(arrayMatch[2])];
                        } else {
                            current = current[part];
                        }
                    }
                    return current;
                }
                
                const expectedValue = getValue(objA, fieldPath);
                const actualValue = getValue(objB, fieldPath);
                
                if (expectedValue !== actualValue) {
                    results.push({
                        tick: comparison.tick,
                        entityId: comparison.entityId,
                        field: fieldPath,
                        expected: expectedValue,
                        actual: actualValue,
                    });
                }
            } catch (e) {
                // Ignore parsing errors
            }
        }
    }
    
    return results;
}

export function compareDetailedState(jsonA: string, jsonB: string, maxDepth: number = 10): string {
    const objA = JSON.parse(jsonA);
    const objB = JSON.parse(jsonB);
    
    const differences: string[] = [];
    
    function compare(a: any, b: any, path: string = '', depth: number = 0) {
        if (depth > maxDepth) return;
        
        if (a === b) return;
        
        if (a === null || a === undefined || b === null || b === undefined) {
            differences.push(`${path}: ${a} !== ${b}`);
            return;
        }
        
        if (typeof a !== typeof b) {
            differences.push(`${path}: type ${typeof a} !== ${typeof b}`);
            return;
        }
        
        if (Array.isArray(a) && Array.isArray(b)) {
            const maxLen = Math.max(a.length, b.length);
            for (let i = 0; i < maxLen; i++) {
                compare(a[i], b[i], `${path}[${i}]`, depth + 1);
            }
            return;
        }
        
        if (typeof a === 'object') {
            const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
            for (const key of keys) {
                compare(a[key], b[key], path ? `${path}.${key}` : key, depth + 1);
            }
            return;
        }
        
        differences.push(`${path}: ${a} !== ${b}`);
    }
    
    compare(objA, objB);
    
    if (differences.length === 0) {
        return "States are identical.";
    }
    
    return differences.join('\n');
}