// zod schemas for request bodies of the local API. Each later task adds the schemas of its
// routes here. Handlers validate with parseBody, which answers invalid input with 422.
import { isAbsolute } from 'node:path';
import { z } from 'zod';
import { CLASSIFY_HOSTS } from '../../shared/cases';
import { FIRST_PROMPT_MAX } from '../../shared/new-session-form';
import { validateTaskName } from '../../shared/task-name';
import { branchPrefixSchema, copyListEntrySchema } from '../projects/project-config';
import { POLL_S } from '../timings';
import { HttpError } from './router';

/** Parses a request body; on failure throws HttpError 422 naming the first invalid field. */
export function parseBody<S extends z.ZodType>(schema: S, body: unknown): z.output<S> {
  const result = schema.safeParse(body);
  if (result.success) return result.data;
  const issue = result.error.issues[0];
  const field = issue?.path.map(String).join('.') ?? '';
  throw new HttpError(422, issue?.message ?? 'Invalid request', field === '' ? undefined : field);
}

// Project routes (Task 8).

/** A local drive path such as `C:\x` or `C:/x`. Rejects UNC (`\\host`, `//host`), device
 *  (`\\?\`, `//./`) and drive-less rooted paths before any file system call touches them, so
 *  git and fs never reach a network host (which could leak the NTLM hash). */
export const DRIVE_PATH = /^[A-Za-z]:[\\/]/;

/** An absolute local folder path on a drive. */
export const folderPathSchema = z
  .string()
  .min(1)
  .max(1024)
  .refine((p) => DRIVE_PATH.test(p) && isAbsolute(p) && !p.includes('\0'), {
    error: 'Use an absolute folder path on a local drive',
  });

/** Ids that clients make up for idempotent requests; they become part of event ids. */
export const requestIdSchema = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9-]{7,63}$/, { error: 'Use 8 to 64 letters, digits or dashes' });

/** A check command; blank text means "no command". */
const checkCommandSchema = z
  .string()
  .max(1000)
  .nullable()
  .transform((c) => (c === null || c.trim() === '' ? null : c.trim()));

export const inspectProjectSchema = z.object({ path: folderPathSchema });

export const addProjectSchema = z.object({
  path: folderPathSchema,
  checkCommands: z.object({
    test: checkCommandSchema,
    lint: checkCommandSchema,
    typecheck: checkCommandSchema,
  }),
  copyList: z.array(copyListEntrySchema).max(200),
  branchPrefix: branchPrefixSchema,
  requestId: requestIdSchema,
});
// Terminal stream client frames (Task 10). Input is limited to MAX_TERMINAL_INPUT_BYTES of
// UTF-8 by the stream handler; the schema only fixes the shape.
export const terminalClientMessageSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('input'), data: z.string() }),
  z.strictObject({
    type: z.literal('resize'),
    cols: z.int().min(1).max(500),
    rows: z.int().min(1).max(300),
  }),
]);

export type TerminalClientMessage = z.output<typeof terminalClientMessageSchema>;

/** POST /v1/terminals/trust */
export const trustTerminalBodySchema = z.strictObject({ path: z.string().min(1).max(4096) });

// Session routes (Task 12).

const taskNameSchema = z.string().superRefine((value, ctx) => {
  const error = validateTaskName(value);
  if (error !== null) ctx.addIssue({ code: 'custom', message: error });
});

/** POST /v1/sessions. The first prompt is optional (check T3). */
export const startSessionSchema = z.object({
  projectId: z.string().min(1).max(128),
  task: taskNameSchema,
  branch: z.string().min(1).max(255),
  base: z.enum(['remote', 'local']),
  prompt: z
    .string()
    .refine((text) => text.length <= FIRST_PROMPT_MAX, {
      error: 'The first prompt is too long. Shorten it, or paste it after the session starts.',
    })
    .refine((text) => !text.includes('\0'), {
      error: 'The first prompt cannot contain a NUL character.',
    })
    .nullable(),
  model: z
    .string()
    .regex(/^[A-Za-z0-9][A-Za-z0-9._:[\]-]{0,127}$/, { error: 'Use a model name such as opus' })
    .nullable(),
  effort: z.enum(['low', 'medium', 'high', 'xhigh', 'max']).nullable(),
  mode: z.enum(['auto', 'manual']),
  requestId: requestIdSchema,
});

/** POST /v1/sessions/:id/open */
export const openSessionSchema = z.object({
  cols: z.int().min(1).max(500),
  rows: z.int().min(1).max(300),
  /** Only the Resume button sends true: opening a stopped session never starts it otherwise. */
  resume: z.boolean().optional(),
});

/** DELETE /v1/sessions/:id */
export const removeSessionSchema = z.object({
  confirm: z.literal(true, { error: 'Confirm the removal' }),
  /** The digest of the ignored-files list the user confirmed (from the 409). */
  deleteIgnored: z
    .object({ digest: z.string().regex(/^[0-9a-f]{64}$/, 'Invalid digest') })
    .optional(),
});

/** POST /v1/sessions/starts/:requestId/cancel: no fields. */
export const cancelStartSchema = z.strictObject({});

/** POST /v1/sessions/:id/reveal */
export const revealSessionSchema = z.object({ target: z.enum(['explorer', 'vscode']) });

// Case routes (M2 Task 5). Everything a hook client sends is untrusted (spec 1.2): strict
// objects, size caps, and the app hashes the input itself.

/** The asker's fresh nonce: hex, as the hello check takes it. */
const askerNonceSchema = z
  .string()
  .regex(/^[0-9a-f]{32,64}$/, { error: 'Use 32 to 64 lowercase hex characters' });
const caseSessionIdSchema = z.string().min(1).max(128);
const toolNameSchema = z.string().min(1).max(128);
const cwdSchema = z
  .string()
  .min(1)
  .max(4096)
  .refine((p) => !p.includes('\0'), { error: 'The folder cannot contain a NUL character' });
const toolInputSchema = z
  .unknown()
  .refine((value) => value !== undefined, { error: 'The tool input is missing' });
/** 0 to 10 minutes of holding the danger button, or null when no hold was needed. */
const holdMsSchema = z.int().min(0).max(600_000).nullable();

/** POST /v1/cases (`OpenCaseRequest`). */
export const openCaseSchema = z.strictObject({
  v: z.literal(1),
  kind: z.enum(['permission', 'question', 'danger']),
  sessionId: caseSessionIdSchema,
  via: z.enum(['helper', 'guard']),
  toolUseId: z.string().min(1).max(256).nullable(),
  tool: toolNameSchema,
  input: toolInputSchema,
  inputHash: z.string().regex(/^[0-9a-f]{64}$/, { error: 'Use a SHA-256 in lowercase hex' }),
  cwd: cwdSchema,
  askerNonce: askerNonceSchema,
  commandFull: z
    .string()
    .max(256 * 1024)
    .nullable(),
  commandRedacted: z
    .string()
    .max(256 * 1024)
    .nullable(),
  description: z.string().max(4000).nullable(),
  ruleIds: z.array(z.string().min(1).max(128)).max(64),
  permissionSuggestions: z.array(z.unknown()).max(32),
  questions: z.array(z.unknown()).max(16).nullable(),
  deadlineAt: z.iso.datetime(),
  lookupOnly: z.boolean(),
});

/** GET /v1/cases/:id/answer?nonce&waitSeconds (query strings). */
export const answerQuerySchema = z.strictObject({
  nonce: askerNonceSchema,
  waitSeconds: z
    .string()
    .regex(/^\d{1,3}$/, { error: 'Use whole seconds' })
    .transform(Number)
    .pipe(z.int().min(0).max(POLL_S)),
});

export const decisionSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('allow') }),
  z.strictObject({ kind: z.literal('allow-always'), rule: z.string().min(1).max(1000) }),
  z.strictObject({
    kind: z.literal('deny'),
    note: z.string().max(2000).nullable(),
    stop: z.boolean(),
  }),
  z.strictObject({
    kind: z.literal('answer'),
    answers: z
      .record(z.string().max(2000), z.string().max(2000))
      .refine((a) => Object.keys(a).length <= 64, { error: 'Too many answers' }),
  }),
  z.strictObject({ kind: z.literal('dismiss') }),
]);

/** A server-measured hold (M3 wave 1, A8): 16 random bytes as lowercase hex. */
export const holdIdSchema = z
  .string()
  .regex(/^[0-9a-f]{32}$/, { error: 'Use 32 lowercase hex characters' });

/** DELETE /v1/cases/:id/hold/:holdId: the path parameter, checked before the service sees it. */
export const holdParamsSchema = z.object({ holdId: holdIdSchema });

/** POST /v1/cases/:id/hold (M3 wave 1, A8): no fields; a body, if sent, is `{}`. */
export const holdStartBodySchema = z.strictObject({}).optional();

/** POST /v1/cases/:id/decision. A danger allow below HOLD_MS is refused by the service (422). */
export const decisionBodySchema = z.strictObject({
  decision: decisionSchema,
  holdMs: holdMsSchema,
  holdId: holdIdSchema.nullable().optional(),
});

/** POST /v1/cases/:id/redeliver (ruling C3). */
export const redeliverBodySchema = z.strictObject({
  holdMs: holdMsSchema,
  holdId: holdIdSchema.nullable().optional(),
});

/** POST /v1/cases/:id/trust (M3 wave 1, C3c): the trust action needs a live hold. */
export const trustBodySchema = z.strictObject({ holdId: holdIdSchema });

/** POST /v1/projects/:id/detector (M3 wave 1, C3c). */
export const detectorSettingsBodySchema = z.strictObject({ holdUnknownPrograms: z.boolean() });

/** POST /v1/danger/classify (`ClassifyRequest`). `host` absent means `tool-call`. */
export const classifyRequestSchema = z.strictObject({
  v: z.literal(1),
  sessionId: caseSessionIdSchema,
  tool: toolNameSchema,
  input: toolInputSchema,
  cwd: cwdSchema,
  askerNonce: askerNonceSchema,
  host: z.enum(CLASSIFY_HOSTS).optional(),
});
