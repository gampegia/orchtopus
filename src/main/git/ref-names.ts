// Branch and remote names that reach git as plain arguments. A name that starts with a dash is
// read as an option (`--upload-pack=<cmd>` runs a program on fetch), so it is refused before any
// git call. The texts never echo the name: it is untrusted and may hold control characters.

/** Returns a plain reason when the name is unusable as a branch or remote name, else null. */
export function refNameProblem(kind: 'branch' | 'remote', name: string): string | null {
  if (name === '') return `The ${kind} name is empty.`;
  // eslint-disable-next-line no-control-regex -- the point is to catch control characters
  if (/[\u0000-\u001f\u007f]/.test(name)) {
    return `The ${kind} name contains a control character.`;
  }
  if (name.startsWith('-')) return `The ${kind} name must not start with a dash.`;
  return null;
}
