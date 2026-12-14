// The danger-rules rewrite (spec 3, plan Task 8 and 20c): a changed project rules file reaches the
// context.json of every running session of the project before the app's classify answers, so the
// helper (which reads context.json) and the app never judge with two rule sets.
import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { SessionContextFile } from '../base-setup/settings';
import { hookTokenFile, projectRulesFile, sessionFiles } from '../data-folder';
import { getSession } from '../store/projections';
import type { RunningApp } from '../startup';
import { buildAppAssets, createAppRig, type AppAssets, type AppRig } from './testing';

let assets: AppAssets;
let rig: AppRig;

beforeAll(async () => {
  assets = await buildAppAssets();
}, 120_000);

afterAll(() => {
  assets.dir.remove();
});

beforeEach(async () => {
  rig = await createAppRig(assets);
});

afterEach(async () => {
  await rig.close();
});

const DEPLOY_RULE = {
  id: 'custom-deploy',
  kind: 'hold',
  default: true,
  title: 'Custom deploy',
  plain: 'Runs acme-deploy.',
  match: [{ program: ['acme-deploy'] }],
};

function writeRules(projectId: string, rules: unknown[]): void {
  const file = projectRulesFile(rig.paths, projectId);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ rules }), 'utf8');
}

function context(sessionId: string): SessionContextFile {
  return JSON.parse(
    readFileSync(sessionFiles(rig.paths, sessionId).context, 'utf8'),
  ) as SessionContextFile;
}

/** POST /v1/danger/classify as the session's hook, like the guard does. */
async function classify(app: RunningApp, sessionId: string, command: string): Promise<unknown> {
  const worktree = getSession(app.store.db, sessionId)?.worktreePath ?? '';
  const token = readFileSync(hookTokenFile(rig.paths, sessionId), 'utf8').trim();
  const res = await fetch(`http://127.0.0.1:${String(app.api.port)}/v1/danger/classify`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      v: 1,
      sessionId,
      tool: 'Bash',
      input: { command },
      cwd: worktree,
      askerNonce: randomBytes(16).toString('hex'),
    }),
  });
  expect(res.status).toBe(200);
  return res.json();
}

async function twoSessions(): Promise<{ app: RunningApp; projectId: string; ids: string[] }> {
  const app = await rig.start();
  const projectId = await rig.addProject(app);
  const ids: string[] = [];
  for (const task of ['upload-fix', 'report-export']) {
    ids.push((await app.sessions.start(rig.startInput(projectId, task))).id);
  }
  return { app, projectId, ids };
}

describe('danger rules rewrite', { timeout: 120_000 }, () => {
  it("a changed danger-rules.json reaches every running session's context.json before the app's classify answers", async () => {
    const { app, projectId, ids } = await twoSessions();
    for (const id of ids) expect(context(id).projectRules).toEqual([]);
    writeRules(projectId, [DEPLOY_RULE]);
    const verdict = await classify(app, ids[0] ?? '', 'acme-deploy --prod');
    expect(JSON.stringify(verdict)).toContain('custom-deploy');
    for (const id of ids) {
      expect(context(id).projectRules.map((rule) => rule.id)).toEqual(['custom-deploy']);
    }
  });

  it('an unchanged file writes no session file', async () => {
    const { app, projectId, ids } = await twoSessions();
    writeRules(projectId, [DEPLOY_RULE]);
    await classify(app, ids[0] ?? '', 'npm test');
    const stamps = ids.flatMap((id) => {
      const files = sessionFiles(rig.paths, id);
      return [files.context, files.settings, files.modsAllowed, files.systemPrompt].map(
        (file) => statSync(file).mtimeMs,
      );
    });
    // Same bytes written again: the file did not change, so nothing may be rewritten.
    writeRules(projectId, [DEPLOY_RULE]);
    await classify(app, ids[1] ?? '', 'npm test');
    const after = ids.flatMap((id) => {
      const files = sessionFiles(rig.paths, id);
      return [files.context, files.settings, files.modsAllowed, files.systemPrompt].map(
        (file) => statSync(file).mtimeMs,
      );
    });
    expect(after).toEqual(stamps);
  });
});
