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

  it('ok on a trimmed real 2.1.332 log (one module per chain line)', () => {
    expect(checkChain(fixture('debug-chain-ok.txt'))).toEqual({ aheadOfGuard: [], linesSeen: 9 });
  });

  it('a deciding id ahead of orchtopus-guard@inline is reported', () => {
    expect(checkChain(fixture('debug-chain-ahead.txt'))).toEqual({
      aheadOfGuard: ['acme-probe@acme-market'],
      linesSeen: 1,
    });
  });

  it('reports each id once, in order, across events and CRLF lines', () => {
    const text = [
      line('acme-b@acme-market, acme-a@synced, orchtopus-guard@inline', 'tool.check'),
      line('acme-a@synced, orchtopus-guard@inline', 'tool.judge'),
      line('acme-c@acme-market, orchtopus-guard@inline', 'tool.run'),
    ].join('\r\n');
    expect(checkChain(text)).toEqual({
      aheadOfGuard: ['acme-b@acme-market', 'acme-a@synced', 'acme-c@acme-market'],
      linesSeen: 3,
    });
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

  it('a classic.* chain without the guard reports nothing (the guard does not hook it)', () => {
    expect(checkChain(line('acme-a@acme-market', 'classic.PreToolUse'))).toEqual({
      aheadOfGuard: [],
      linesSeen: 1,
    });
  });

  it('cc-plugin-* built-ins are ignored', () => {
    const text = line(`cc-plugin-privacy@builtin, cc-plugin-acme, ${GUARD_ID}, acme-a@acme-market`);
    expect(checkChain(text).aheadOfGuard).toEqual([]);
  });

  it('a cc-plugin-* id from a marketplace is a user mod and is reported', () => {
    expect(checkChain(line(`cc-plugin-x@acme-market, ${GUARD_ID}`)).aheadOfGuard).toEqual([
      'cc-plugin-x@acme-market',
    ]);
  });

  it('only real debug lines count: a chain text elsewhere in a line is ignored', () => {
    const text = [
      `[DEBUG] tool output: hooks module acme-a@acme-market, ${GUARD_ID} tool.call settled`,
      `2026-11-30T09:00:00.000Z [INFO] hooks module acme-a@acme-market, ${GUARD_ID} tool.call settled`,
      `echo 2026-11-30T09:00:00.000Z [DEBUG] hooks module acme-a@acme-market tool.call settled`,
    ].join('\n');
    expect(checkChain(text)).toEqual({ aheadOfGuard: [], linesSeen: 0 });
  });

  it('a log without chain lines has linesSeen 0, so the caller can treat it as unverified', () => {
    expect(checkChain('')).toEqual({ aheadOfGuard: [], linesSeen: 0 });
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
    expect(checkChain(text)).toEqual({ aheadOfGuard: [], linesSeen: 0 });
  });
});
