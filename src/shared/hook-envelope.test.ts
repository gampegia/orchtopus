import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { canonicalJson } from './canonical-json';
import { hashToolInput, sha256Hex } from './hash';
import {
  HOOK_FIELDS,
  hookFieldValue,
  MAX_ASSISTANT_MESSAGE_LENGTH,
  MAX_FIELD_LENGTH,
  MAX_MEMORY_TOOL_INPUT,
  MAX_REASON_INPUT_LENGTH,
  MEMORY_ONLY_FIELDS,
  memoryOnlyFields,
  memoryToolInputOf,
  parseEnvelope,
  TRUNCATED_MARKER,
  type HookEnvelope,
} from './hook-envelope';

const FIXTURES = join(__dirname, '..', '..', 'tooling', 'fake-claude', 'fixtures', '2.1.332');

function fixture(name: string): Record<string, unknown> {
  const text = readFileSync(join(FIXTURES, name), 'utf8').replace(/^\uFEFF/, '');
  return JSON.parse(text) as Record<string, unknown>;
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
}

/**
 * An envelope as the helper sends it for a fixture: the plain fields copied, plus the fields
 * the helper derives. `extra` holds raw input fields a careless sender might add.
 */
function envelopeFor(input: Record<string, unknown>, fields: Record<string, unknown>): unknown {
  return {
    v: 1,
    id: 'f0f0f0f0-0000-4000-8000-000000000001',
    at: '2026-12-01T10:00:00.000Z',
    mode: 'hook',
    hook: input['hook_event_name'],
    sessionId: input['session_id'],
    cwd: input['cwd'],
    fields,
  };
}

function parsed(value: unknown): HookEnvelope {
  const envelope = parseEnvelope(value);
  if (envelope === null) throw new Error('envelope refused');
  return envelope;
}

describe('HOOK_FIELDS', () => {
  it('lists the M2 fields', () => {
    for (const field of [
      'tool_use_id',
      'tool_timeout_ms',
      'background_running',
      'input_hash',
      'prompt_sha256',
    ]) {
      expect(HOOK_FIELDS).toContain(field);
    }
    expect(HOOK_FIELDS).not.toContain('tool_input');
    expect(HOOK_FIELDS).not.toContain('prompt');
  });

  it('last_assistant_message is memory only, never a kept field', () => {
    expect(MEMORY_ONLY_FIELDS).toEqual(['last_assistant_message', 'tool_input']);
    expect(HOOK_FIELDS).not.toContain('last_assistant_message');
    const envelope = parsed({
      ...(envelopeFor(fixture('Stop.final.json'), {}) as object),
      fields: { stop_hook_active: false, last_assistant_message: 'DONE' },
    });
    expect(envelope.fields).toEqual({ stop_hook_active: false });
  });

  it('input_hash and prompt_sha256 are kept only as 64 lowercase hex characters', () => {
    const input = fixture('PreToolUse.bash.json');
    const good = 'a'.repeat(64);
    const envelope = parsed(
      envelopeFor(input, {
        input_hash: good,
        prompt_sha256: 'A'.repeat(64),
      }),
    );
    expect(envelope.fields).toEqual({ input_hash: good });
    const short = parsed(envelopeFor(input, { input_hash: 'abc', prompt_sha256: good }));
    expect(short.fields).toEqual({ prompt_sha256: good });
  });
});

describe('memoryOnlyFields', () => {
  it('reads last_assistant_message from the raw body', () => {
    expect(memoryOnlyFields({ fields: { last_assistant_message: 'Which one?' } })).toEqual({
      last_assistant_message: 'Which one?',
    });
    expect(memoryOnlyFields({ fields: { last_assistant_message: 5 } })).toEqual({});
    expect(memoryOnlyFields({ fields: null })).toEqual({});
    expect(memoryOnlyFields(null)).toEqual({});
  });

  it('truncates a 20,000-unit message to the cap with the marker', () => {
    const text = 'x'.repeat(20_000);
    const kept = memoryOnlyFields({ fields: { last_assistant_message: text } });
    expect(kept.last_assistant_message).toHaveLength(MAX_ASSISTANT_MESSAGE_LENGTH);
    expect(kept.last_assistant_message?.endsWith(TRUNCATED_MARKER)).toBe(true);
    const exact = 'y'.repeat(MAX_ASSISTANT_MESSAGE_LENGTH);
    expect(memoryOnlyFields({ fields: { last_assistant_message: exact } })).toEqual({
      last_assistant_message: exact,
    });
  });

  it('never cuts a surrogate pair in half', () => {
    const cut = MAX_ASSISTANT_MESSAGE_LENGTH - TRUNCATED_MARKER.length;
    const text = `${'x'.repeat(cut - 1)}😀${'z'.repeat(100)}`;
    const kept = memoryOnlyFields({ fields: { last_assistant_message: text } });
    expect(kept.last_assistant_message?.isWellFormed()).toBe(true);
    expect(kept.last_assistant_message?.endsWith(`x${TRUNCATED_MARKER}`)).toBe(true);
  });

  it('tool_input is read as { tool, input } within its cap, and never enters an envelope (M3 wave 1)', () => {
    expect(MAX_MEMORY_TOOL_INPUT).toBe(16_000);
    const toolInput = { tool: 'Bash', input: { command: 'rm -rf build' } };
    expect(memoryOnlyFields({ fields: { tool_input: toolInput } })).toEqual({
      tool_input: toolInput,
    });
    expect(
      memoryOnlyFields({ fields: { last_assistant_message: 'Done.', tool_input: toolInput } }),
    ).toEqual({ last_assistant_message: 'Done.', tool_input: toolInput });
    // Not the shape: no tool name, no input, or a list.
    expect(memoryOnlyFields({ fields: { tool_input: { input: { command: 'ls' } } } })).toEqual({});
    expect(memoryOnlyFields({ fields: { tool_input: { tool: 'Bash' } } })).toEqual({});
    expect(memoryOnlyFields({ fields: { tool_input: [toolInput] } })).toEqual({});
    expect(memoryOnlyFields({ fields: { tool_input: 'rm -rf build' } })).toEqual({});
    // Over the cap (UTF-16 code units of canonicalJson({ tool, input })), or no JSON form.
    const big = { tool: 'Write', input: { content: 'x'.repeat(MAX_MEMORY_TOOL_INPUT) } };
    expect(memoryOnlyFields({ fields: { tool_input: big } })).toEqual({});
    expect(memoryOnlyFields({ fields: { tool_input: { tool: 'Bash', input: 1n } } })).toEqual({});
    const envelope = parsed({
      ...(envelopeFor(fixture('Stop.final.json'), {}) as object),
      fields: { stop_hook_active: false, tool_input: toolInput },
    });
    expect(envelope.fields).toEqual({ stop_hook_active: false });
  });

  it('the receiver keeps tool_input at exactly 16,000 code units and drops 16,001 with a surrogate pair at the end', () => {
    // `tool` is the last key of canonicalJson({ tool, input }): a name ending in a surrogate
    // pair puts the pair at the end of the whole canonical string, right before `"}`.
    const tool = 'mcp__acme__note\u{1F600}';
    const base = canonicalJson({ tool, input: { data: '' } }).length;
    const ofLength = (length: number) => ({ tool, input: { data: 'a'.repeat(length - base) } });

    const exact = ofLength(MAX_MEMORY_TOOL_INPUT);
    expect(canonicalJson(exact)).toHaveLength(16_000);
    // Through the wire, as the route reads it.
    const exactBody: unknown = JSON.parse(JSON.stringify({ fields: { tool_input: exact } }));
    expect(memoryOnlyFields(exactBody)).toEqual({ tool_input: exact });

    const over = ofLength(MAX_MEMORY_TOOL_INPUT + 1);
    const overText = canonicalJson(over);
    expect(overText).toHaveLength(16_001);
    expect(overText.endsWith('\u{1F600}"}')).toBe(true);
    expect(Array.from(overText)).toHaveLength(16_000);
    const overBody: unknown = JSON.parse(JSON.stringify({ fields: { tool_input: over } }));
    expect(memoryOnlyFields(overBody)).toEqual({});
  });

  it('memoryToolInputOf is the one shape and cap check of sender and receiver', () => {
    expect(memoryToolInputOf('Bash', { command: 'ls' })).toEqual({
      tool: 'Bash',
      input: { command: 'ls' },
    });
    expect(memoryToolInputOf(5, { command: 'ls' })).toBeNull();
    expect(memoryToolInputOf('Bash', undefined)).toBeNull();
    expect(memoryToolInputOf('Bash', { n: Number.NaN })).toBeNull();
  });
});

describe('parseEnvelope with the K7 fixtures', () => {
  it('keeps tool_use_id, tool_timeout_ms, background_running and prompt_sha256 from the K7 fixtures', () => {
    const pre = fixture('PreToolUse.bash-timeout.json');
    const timeout = record(pre['tool_input'])['timeout'];
    expect(typeof timeout).toBe('number');
    const preEnvelope = parsed(
      envelopeFor(pre, { tool_use_id: pre['tool_use_id'], tool_timeout_ms: timeout }),
    );
    expect(preEnvelope.fields).toEqual({
      tool_use_id: 'toolu_01DEMO00000000000001',
      tool_timeout_ms: 5000,
    });

    const stop = fixture('Stop.background-task-running.json');
    const tasks = stop['background_tasks'] as unknown[];
    const running = tasks.filter((task) => record(task)['status'] === 'running').length;
    expect(parsed(envelopeFor(stop, { background_running: running })).fields).toEqual({
      background_running: 1,
    });

    const prompt = fixture('UserPromptSubmit.prompt.bom.json');
    const promptSha = sha256Hex(String(prompt['prompt']));
    expect(parsed(envelopeFor(prompt, { prompt_sha256: promptSha })).fields).toEqual({
      prompt_sha256: promptSha,
    });
  });

  it('keeps input_hash for PreToolUse and PostToolUse and never tool_input', () => {
    for (const name of [
      'PreToolUse.bash.json',
      'PostToolUse.bash.crlf.json',
      'PreToolUse.edit.json',
    ]) {
      const input = fixture(name);
      const inputHash = hashToolInput(String(input['tool_name']), input['tool_input']);
      const envelope = parsed(
        envelopeFor(input, {
          tool_name: input['tool_name'],
          input_hash: inputHash,
          tool_input: input['tool_input'],
          tool_response: input['tool_response'],
        }),
      );
      expect(envelope.fields).toEqual({ tool_name: input['tool_name'], input_hash: inputHash });
      expect(JSON.stringify(envelope)).not.toContain('tool_input');
    }
  });

  it('never keeps the prompt or tool_input', () => {
    const prompt = fixture('UserPromptSubmit.prompt.json');
    const pre = fixture('PreToolUse.bash.json');
    const command = String(record(pre['tool_input'])['command']);
    const envelope = parsed(
      envelopeFor(prompt, {
        prompt: prompt['prompt'],
        tool_input: command,
        command,
        permission_mode: prompt['permission_mode'],
      }),
    );
    expect(envelope.fields).toEqual({ permission_mode: 'default' });
    const text = JSON.stringify(envelope);
    expect(text).not.toContain(String(prompt['prompt']).slice(0, 40));
    expect(text).not.toContain(command);
  });
});

describe('reason in parseEnvelope (D1)', () => {
  /** A token in a known shape, built here so no secret scanner reads one; `redact` replaces it whole. */
  const TOKEN = `npm_${'Ab3'.repeat(12)}`;

  /** The envelope of a body or spool line whose sender did not redact the reason. */
  function storedEnvelope(raw: unknown): HookEnvelope {
    const line = JSON.stringify(
      envelopeFor(fixture('PermissionDenied.classifier.json'), { reason: raw }),
    );
    return parsed(JSON.parse(line));
  }

  function storedReason(raw: unknown): unknown {
    return storedEnvelope(raw).fields['reason'];
  }

  it('a reason with a seeded token is stored as [redacted], from a live body and from a spool line', () => {
    expect(storedReason(`[Credential Leakage] sends ${TOKEN} to a host`)).toBe(
      '[Credential Leakage] sends [redacted] to a host',
    );
  });

  it('a 400-character reason is kept, capped', () => {
    const reason = String(storedReason('x'.repeat(400)));
    expect(reason.length).toBe(256);
    expect(reason.endsWith(TRUNCATED_MARKER)).toBe(true);
    expect(storedReason('x'.repeat(MAX_FIELD_LENGTH))).toBe('x'.repeat(MAX_FIELD_LENGTH));
  });

  it('a token that straddles the cap never appears in part: redacted first, then cut', () => {
    // 230: over the cut before the marker (244) and over 256. 250: over 256 only.
    for (const start of [230, 250]) {
      const reason = String(storedReason(`${'x'.repeat(start - 1)} ${TOKEN} ${'y'.repeat(60)}`));
      expect(reason).toHaveLength(MAX_FIELD_LENGTH);
      expect(reason).not.toContain('npm_');
    }
  });

  it('a reason over 100,000 characters is stored as a fixed text and the event survives', () => {
    // Unbounded, `redact` runs out of stack on the first one and the whole event is lost.
    const text = `${'x'.repeat(230)} ${TOKEN} `;
    for (const raw of [
      `KEY="${'v'.repeat(10_000_000)}`,
      text.padEnd(MAX_REASON_INPUT_LENGTH + 1, 'y'),
    ]) {
      const env = storedEnvelope(raw);
      expect(env.hook).toBe('PermissionDenied');
      expect(env.fields['reason']).toBe('[redacted] [truncated]');
    }
    // At the bound the text is still redacted, then cut.
    const atBound = storedEnvelope(text.padEnd(MAX_REASON_INPUT_LENGTH, 'y'));
    expect(String(atBound.fields['reason'])).toHaveLength(MAX_FIELD_LENGTH);
    expect(String(atBound.fields['reason'])).not.toContain('npm_');
  });

  it('the second pass, over a reason the helper already treated, stays within the cap', () => {
    // Cuts right behind `KEY=` and inside `[redacted]`: the second pass redacts there again.
    const cut = MAX_FIELD_LENGTH - TRUNCATED_MARKER.length;
    for (const [before, end] of [
      [cut - 5, ' KEY= [redacted]'],
      [cut - 9, ` KEY=[red${TRUNCATED_MARKER}`],
    ] as const) {
      const once = hookFieldValue('reason', `${'x'.repeat(before)} KEY=vvvvvvvv ${'y'.repeat(60)}`);
      const twice = String(storedReason(once));
      expect(twice.length).toBeLessThanOrEqual(MAX_FIELD_LENGTH);
      expect(twice).toBe(`${'x'.repeat(before)}${end}`);
    }
  });

  it('only a text reason is cut: another field over the cap is still dropped', () => {
    const long = 'x'.repeat(MAX_FIELD_LENGTH + 1);
    expect(hookFieldValue('tool_name', long)).toBeUndefined();
    expect(hookFieldValue('reason', [long])).toBeUndefined();
    expect(hookFieldValue('reason', null)).toBeNull();
  });
});
