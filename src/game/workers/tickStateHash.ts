export function normalizeValue(value: any): any {
    if (value === null || value === undefined) {
        return value;
    }
    if (typeof value === 'number') {
        if (!Number.isFinite(value)) {
            return value.toString();
        }
        if (value === 0) {
            return 0;
        }
        return Number(value.toPrecision(12));
    }
    if (typeof value === 'string') {
        return value;
    }
    if (typeof value === 'boolean') {
        return value;
    }
    if (Array.isArray(value)) {
        return value.map(normalizeValue);
    }
    if (value instanceof Map) {
        const entries: [string, any][] = [];
        for (const [k, v] of value) {
            entries.push([String(k), normalizeValue(v)]);
        }
        entries.sort((a, b) => a[0].localeCompare(b[0]));
        return { __type: 'Map', entries };
    }
    if (value instanceof Set) {
        const values = Array.from(value).map(normalizeValue);
        values.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
        return { __type: 'Set', values };
    }
    if (typeof value === 'object') {
        const keys = Object.keys(value).sort();
        const result: Record<string, any> = {};
        for (const key of keys) {
            result[key] = normalizeValue(value[key]);
        }
        return result;
    }
    return String(value);
}

export function jsonStringifySorted(value: any): string {
    return JSON.stringify(normalizeValue(value));
}

export function hashString(str: string): string {
    let hash = 0;
    for (let i = 0; i < str.length; i++) {
        const char = str.charCodeAt(i);
        hash = ((hash << 5) - hash) + char;
        hash |= 0;
    }
    return Math.abs(hash).toString(36);
}

export function computeTickStateHash(state: any): string {
    const normalized = normalizeValue(state);
    const json = JSON.stringify(normalized);
    return hashString(json);
}

export function computeDetailedStateHash(state: any): { hash: string; json: string } {
    const normalized = normalizeValue(state);
    const json = JSON.stringify(normalized);
    return { hash: hashString(json), json };
}

export function compareStateHashes(hashA: string, hashB: string): boolean {
    return hashA === hashB;
}

export function extractDivergentFields(jsonA: string, jsonB: string): string[] {
    const objA = JSON.parse(jsonA);
    const objB = JSON.parse(jsonB);
    const divergent: string[] = [];
    
    function compare(a: any, b: any, path: string = '') {
        if (a === b) return;
        if (a === null || a === undefined || b === null || b === undefined) {
            divergent.push(path || 'root');
            return;
        }
        if (typeof a !== typeof b) {
            divergent.push(path || 'root');
            return;
        }
        if (Array.isArray(a) && Array.isArray(b)) {
            const maxLen = Math.max(a.length, b.length);
            for (let i = 0; i < maxLen; i++) {
                compare(a[i], b[i], `${path}[${i}]`);
            }
            return;
        }
        if (typeof a === 'object') {
            const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
            for (const key of keys) {
                compare(a[key], b[key], path ? `${path}.${key}` : key);
            }
            return;
        }
        divergent.push(path || 'root');
    }
    
    compare(objA, objB);
    return divergent;
}