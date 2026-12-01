import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { checkChain, GUARD_ID } from './chain-check';

const FIXTURES = join(import.meta.dirname, 'fixtures');
const fixture = (name: string): string => readFileSync(join(FIXTURES, name), 'utf8');

function line(chain: string, event = 'tool.call'): string {
  return `2026-11-30T09:00:00.000Z [DEBUG] hooks module ${chain} ${event} settled in 1.0ms`;
}

describe('checkChain', () => {
  it('names the guard id of spec 2.3', () => {
    expect(GUARD_ID).toBe('orchtopus-guard@inline');
  });

  it('ok when the guard is first', () => {
    expect(checkChain(fixture('debug-chain-ok.log'))).toEqual({ aheadOfGuard: [] });
  });

  it('a deciding id ahead of orchtopus-guard@inline is reported', () => {
    expect(checkChain(fixture('debug-chain-ahead.log'))).toEqual({
      aheadOfGuard: ['acme-probe@acme-market'],
    });
  });

  it('reports each id once, in order, across events and CRLF lines', () => {
    const text = [
      line('acme-b@acme-market, acme-a@synced, orchtopus-guard@inline', 'tool.check'),
      line('acme-a@synced, orchtopus-guard@inline', 'tool.judge'),
      line('acme-c@acme-market, orchtopus-guard@inline', 'tool.run'),
    ].join('\r\n');
    expect(checkChain(text).aheadOfGuard).toEqual([
      'acme-b@acme-market',
      'acme-a@synced',
      'acme-c@acme-market',
    ]);
  });

  it('every deciding pattern counts', () => {
    for (const event of [
      'tool.call',
      'tool.check',
      'tool.judge',
      'tool.run',
      'classic.PreToolUse',
      'classic.PermissionRequest',
      'plugin.register',
    ]) {
      expect(
        checkChain(line(`acme-a@acme-market, ${GUARD_ID}`, event)).aheadOfGuard,
        event,
      ).toEqual(['acme-a@acme-market']);
    }
  });

  it('a guard-hooked chain without the guard reports every mod in it', () => {
    expect(checkChain(line('acme-a@acme-market')).aheadOfGuard).toEqual(['acme-a@acme-market']);
  });

  it('cc-plugin-* built-ins are ignored', () => {
    const text = line(`cc-plugin-privacy@builtin, cc-plugin-acme, ${GUARD_ID}, acme-a@acme-market`);
    expect(checkChain(text)).toEqual({ aheadOfGuard: [] });
  });

  it('unrelated lines are ignored', () => {
    const text = [
      '2026-11-30T09:00:00.000Z [DEBUG] hooks module acme-a@acme-market loaded (worker, tier user)',
      line(`acme-a@acme-market, ${GUARD_ID}`, 'fs.write'),
      line(`acme-a@acme-market, ${GUARD_ID}`, 'session.start'),
      '2026-11-30T09:00:00.000Z [DEBUG] tool.check Bash: allow -> deny by plugins acme-a, orchtopus-guard',
      '# a comment line',
      '',
    ].join('\n');
    expect(checkChain(text)).toEqual({ aheadOfGuard: [] });
  });
});
