import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { hashToolInput, sha256Hex } from './hash';
import { HOOK_FIELDS, parseEnvelope, type HookEnvelope } from './hook-envelope';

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
      'last_assistant_message',
    ]) {
      expect(HOOK_FIELDS).toContain(field);
    }
    expect(HOOK_FIELDS).not.toContain('tool_input');
    expect(HOOK_FIELDS).not.toContain('prompt');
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
