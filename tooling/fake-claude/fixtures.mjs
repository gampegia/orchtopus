// Recorded 2.1.332 hook fixture loader for fake-claude scenarios and tests.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES_DIR = path.join(HERE, 'fixtures', '2.1.332');
const DEMO_SESSION_ID = '11111111-1111-4111-8111-111111111111';
const VARIANTS = new Set(['plain', 'bom', 'crlf']);

function baseName(name) {
  return name.replace(/(?:\.(?:bom|crlf))?\.json$/, '');
}

function replaceSessionId(value, sessionId) {
  if (typeof value !== 'string') return value;
  return value.replaceAll(DEMO_SESSION_ID, sessionId);
}

/** Formats a fixture payload using the requested encoding variant (`plain`, `bom`, `crlf`). */
export function formatFixture(payload, variant = 'plain') {
  if (!VARIANTS.has(variant)) {
    throw new Error(`fake claude: unknown fixture variant '${String(variant)}'`);
  }
  if (variant === 'bom') return `\uFEFF${JSON.stringify(payload)}`;
  if (variant === 'crlf') return `${JSON.stringify(payload, null, 2).replaceAll('\n', '\r\n')}\r\n`;
  return JSON.stringify(payload);
}

/**
 * Loads a 2.1.332 hook fixture, fills `session_id`, `cwd`, and optional `tool_use_id`,
 * and returns the serialized stdin text in the requested variant (`plain`, `bom`, `crlf`).
 */
export function loadFixture(name, options = {}) {
  const { sessionId, cwd, toolUseId, variant = 'plain' } = options;
  if (!VARIANTS.has(variant)) {
    throw new Error(`fake claude: unknown fixture variant '${String(variant)}'`);
  }
  const base = baseName(name);
  const file = variant === 'plain' ? `${base}.json` : `${base}.${variant}.json`;
  const fullPath = path.join(FIXTURES_DIR, file);
  const raw = fs.readFileSync(fullPath, 'utf8').replace(/^\uFEFF/, '');
  const payload = JSON.parse(raw);

  if (sessionId !== undefined) {
    payload.session_id = sessionId;
    if (payload.transcript_path !== undefined) {
      payload.transcript_path = replaceSessionId(payload.transcript_path, sessionId);
    }
    if (payload.scratchpad_dir !== undefined) {
      payload.scratchpad_dir = replaceSessionId(payload.scratchpad_dir, sessionId);
    }
  }
  if (cwd !== undefined) payload.cwd = cwd;
  if (toolUseId !== undefined) payload.tool_use_id = toolUseId;

  return formatFixture(payload, variant);
}
