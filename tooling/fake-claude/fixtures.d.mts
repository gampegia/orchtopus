export type FixtureVariant = 'plain' | 'bom' | 'crlf';

export interface LoadFixtureOptions {
  sessionId?: string;
  cwd?: string;
  toolUseId?: string;
  variant?: FixtureVariant;
}

export function formatFixture(payload: Record<string, unknown>, variant?: FixtureVariant): string;

export function loadFixture(name: string, options?: LoadFixtureOptions): string;
