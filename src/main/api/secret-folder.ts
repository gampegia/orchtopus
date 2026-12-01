// The secret folder `<state>\secret\` (spec 5.1): created empty, then restricted to one
// inheritable full-control ACE for the current user. Windows checks access only when a file is
// opened, so the ACL must be right before any secret file exists. A folder with a wider ACL is
// recreated; the caller then rewrites every hook token.
import { existsSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { defaultAclTools, type AclTools } from './acl';

export type { AclTools } from './acl';

/**
 * One ACE, the SID's inheritable (OI CI) full control, under a protected (P) DACL. A trailing
 * SACL part (`S:...`, which `icacls /save` adds when it runs elevated) may hold audit ACEs (`AU`)
 * only: they log and grant nothing. Any other SACL ACE fails the check, a mandatory integrity
 * label (`ML`) above all, since a low label would let a low-integrity process write here.
 * Anything else around the DACL fails the check too.
 */
export function isRestrictedSddl(sddl: string, sid: string): boolean {
  const match = /^D:([A-Z]*)((?:\([^()]*\))+)(?:S:[A-Z]*(?:\(AU;[^()]*\))*)?$/.exec(sddl.trim());
  if (match === null) return false;
  const [, flags = '', aces = ''] = match;
  if (!flags.includes('P')) return false;
  return aces === `(A;OICI;FA;;;${sid})`;
}

async function createRestricted(dir: string, tools: AclTools, sid: string): Promise<void> {
  await mkdir(dir, { recursive: true });
  await tools.reset(dir);
  await tools.grant(dir, sid);
}

export async function prepareSecretFolder(
  dir: string,
  deps?: AclTools,
): Promise<{ recreated: boolean }> {
  if (deps === undefined && process.platform !== 'win32') {
    // No Windows ACLs: the folder is private by its mode.
    await mkdir(dir, { recursive: true, mode: 0o700 });
    return { recreated: false };
  }
  const tools = deps ?? defaultAclTools();
  const sid = await tools.currentSid();
  if (!existsSync(dir)) {
    await createRestricted(dir, tools, sid);
    return { recreated: false };
  }
  if (isRestrictedSddl(await tools.readSddl(dir), sid)) return { recreated: false };
  await tools.remove(dir);
  await createRestricted(dir, tools, sid);
  return { recreated: true };
}
