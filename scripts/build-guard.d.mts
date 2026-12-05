// Types of build-guard.mjs for the TypeScript tests that build the guard.
export declare const GUARD_ENTRY: string;
export declare const GUARD_FILE: string;
export declare function buildGuard(outDir: string, entry?: string): Promise<string>;
