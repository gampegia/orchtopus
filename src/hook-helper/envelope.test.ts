// The helper's envelope and live body (M3 wave 1, A1): `PermissionDenied` carries `input_hash`,
// and its tool call travels as the memory-only `tool_input` in the live body only, within
// MAX_MEMORY_TOOL_INPUT. The spool gets the envelope alone.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { statePaths } from '../main/data-folder';
import { makeTempDir, type TempDir } from '../main/store/testing';
import { canonicalJson } from '../shared/canonical-json';
import { hashToolInput } from '../shared/hash';
import { MAX_MEMORY_TOOL_INPUT, type HookEnvelope } from '../shared/hook-envelope';
import { buildEnvelope, liveBody } from './envelope';
import { spoolEnvelope } from './park-spool';
import { fixture } from './testing/rig';

const AT = new Date('2026-12-14T10:00:00.000Z');

function payload(name: string, patch: Record<string, unknown> = {}): Record<string, unknown> {
  return JSON.parse(fixture(name, patch)) as Record<string, unknown>;
}

function envelopeOf(input: Record<string, unknown>): HookEnvelope {
  const env = buildEnvelope('hook', input, AT);
  if (env === null) throw new Error('no envelope');
  return env;
}

function bodyFields(body: string): Record<string, unknown> {
  return (JSON.parse(body) as { fields: Record<string, unknown> }).fields;
}

/**
 * A tool whose name ends in a surrogate pair. `tool` is the last key of
 * `canonicalJson({ tool, input })`, so the pair sits at the end of the whole canonical string,
 * right before `"}` (spec review N1a).
 */
const PAIR_TOOL = 'mcp__acme__note\u{1F600}';

/** A PermissionDenied whose `canonicalJson({ tool, input })` is `length` UTF-16 code units long. */
function callOfLength(length: number): Record<string, unknown> {
  const base = canonicalJson({ tool: PAIR_TOOL, input: { data: '' } }).length;
  return payload('PermissionDenied.classifier', {
    tool_name: PAIR_TOOL,
    tool_input: { data: 'a'.repeat(length - base) },
  });
}

let temp: TempDir | null = null;

afterEach(() => {
  temp?.remove();
  temp = null;
});

describe('buildEnvelope and liveBody (A1)', () => {
  it('PermissionDenied gives input_hash', () => {
    const fx = payload('PermissionDenied.classifier');
    const env = envelopeOf(fx);
    expect(env.fields.input_hash).toBe(hashToolInput(String(fx['tool_name']), fx['tool_input']));
  });

  it('the live body carries tool_input for PermissionDenied only', () => {
    const fx = payload('PermissionDenied.classifier');
    const denied = bodyFields(liveBody(envelopeOf(fx), fx));
    expect(denied['tool_input']).toEqual({ tool: fx['tool_name'], input: fx['tool_input'] });

    const pre = payload('PreToolUse.bash');
    expect(bodyFields(liveBody(envelopeOf(pre), pre))).not.toHaveProperty('tool_input');
    const post = payload('PostToolUse.bash');
    expect(bodyFields(liveBody(envelopeOf(post), post))).not.toHaveProperty('tool_input');
    const stop = payload('Stop.final', { tool_name: 'Bash', tool_input: { command: 'ls' } });
    expect(bodyFields(liveBody(envelopeOf(stop), stop))).not.toHaveProperty('tool_input');
  });

  it('a 2 MB Write input sends no tool_input and the body stays under 1 MiB', () => {
    const fx = payload('PermissionDenied.classifier', {
      tool_name: 'Write',
      tool_input: {
        file_path: 'C:\\work\\acme-app\\big.txt',
        content: 'x'.repeat(2 * 1024 * 1024),
      },
    });
    const env = envelopeOf(fx);
    const body = liveBody(env, fx);
    expect(bodyFields(body)).not.toHaveProperty('tool_input');
    expect(bodyFields(body)['input_hash']).toBe(hashToolInput('Write', fx['tool_input']));
    expect(Buffer.byteLength(JSON.stringify(body))).toBeLessThan(1024 * 1024);
  });

  it('tool_input at 16,000 code units is sent, at 16,001 with a surrogate pair at the edge it is not', () => {
    const exact = callOfLength(MAX_MEMORY_TOOL_INPUT);
    const exactValue = { tool: PAIR_TOOL, input: exact['tool_input'] };
    expect(canonicalJson(exactValue)).toHaveLength(16_000);
    expect(bodyFields(liveBody(envelopeOf(exact), exact))['tool_input']).toEqual(exactValue);

    // 16,001 code units but 16,000 code points: the cap counts code units.
    const over = callOfLength(MAX_MEMORY_TOOL_INPUT + 1);
    const overText = canonicalJson({ tool: PAIR_TOOL, input: over['tool_input'] });
    expect(overText).toHaveLength(16_001);
    expect(overText.endsWith('\u{1F600}"}')).toBe(true);
    expect(Array.from(overText)).toHaveLength(16_000);
    expect(bodyFields(liveBody(envelopeOf(over), over))).not.toHaveProperty('tool_input');
  });

  it('a shell call without a command text has no input_hash and sends no tool_input', () => {
    const fx = payload('PermissionDenied.classifier', { tool_input: { description: 'x' } });
    const env = envelopeOf(fx);
    expect(env.fields).not.toHaveProperty('input_hash');
    expect(bodyFields(liveBody(env, fx))).not.toHaveProperty('tool_input');
  });

  it('a spooled envelope never holds tool_input', () => {
    temp = makeTempDir();
    const paths = statePaths(join(temp.dir, 'state'));
    const fx = payload('PermissionDenied.classifier');
    const env = envelopeOf(fx);
    // The live body has it; the spool line of the same envelope does not.
    expect(bodyFields(liveBody(env, fx))).toHaveProperty('tool_input');
    expect(spoolEnvelope(paths, env)).toBe(true);
    const spoolLine = readFileSync(paths.spoolFile, 'utf8').trim();
    expect(JSON.stringify(spoolLine)).not.toContain('tool_input');
    expect(spoolLine).not.toContain('paste.acme-collect.invalid');
    expect((JSON.parse(spoolLine) as HookEnvelope).fields['input_hash']).toBe(
      env.fields.input_hash,
    );
  });
});
