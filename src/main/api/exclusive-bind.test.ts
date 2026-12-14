// Spec 5.1, `SO_EXCLUSIVEADDRUSE`: can a second socket with SO_REUSEADDR bind the address the API
// listens on? Both outcomes pass; the result is evidence (EV-I21), not a requirement, because the
// hello check and signed decisions make a taken port harmless under the threat model.
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import { systemRootDir } from '../system-root';
import { startTestApi } from './testing';

const run = promisify(execFile);

/** Binds 127.0.0.1:<port> with ReuseAddress and prints BOUND or the socket error code. */
function bindScript(port: number): string {
  return [
    '$s = New-Object System.Net.Sockets.Socket(',
    '[System.Net.Sockets.AddressFamily]::InterNetwork,',
    '[System.Net.Sockets.SocketType]::Stream,',
    '[System.Net.Sockets.ProtocolType]::Tcp);',
    'try {',
    '$s.SetSocketOption([System.Net.Sockets.SocketOptionLevel]::Socket,',
    '[System.Net.Sockets.SocketOptionName]::ReuseAddress, $true);',
    `$s.Bind((New-Object System.Net.IPEndPoint([System.Net.IPAddress]::Parse('127.0.0.1'), ${String(port)})));`,
    "'BOUND'",
    '} catch {',
    '$e = $_.Exception; while ($e.InnerException) { $e = $e.InnerException };',
    "'ERROR ' + $e.SocketErrorCode",
    '} finally { $s.Close() }',
  ].join(' ');
}

function electronVersion(): string {
  const file = join(
    import.meta.dirname,
    '..',
    '..',
    '..',
    'node_modules',
    'electron',
    'package.json',
  );
  return (JSON.parse(readFileSync(file, 'utf8')) as { version: string }).version;
}

describe.runIf(process.platform === 'win32')('SO_EXCLUSIVEADDRUSE', () => {
  it('records whether a second socket with SO_REUSEADDR can bind the API port', async () => {
    const api = await startTestApi();
    let outcome: string;
    try {
      const powershell = join(
        systemRootDir(),
        'System32',
        'WindowsPowerShell',
        'v1.0',
        'powershell.exe',
      );
      const { stdout } = await run(
        powershell,
        ['-NoProfile', '-NonInteractive', '-Command', bindScript(api.server.port)],
        { windowsHide: true, timeout: 60_000 },
      );
      outcome = stdout.trim();
    } finally {
      await api.stop();
    }
    expect(outcome).toMatch(/^(BOUND|ERROR \w+)$/);
    const dir = process.env['ORCHTOPUS_EVIDENCE_DIR'];
    if (dir !== undefined && dir !== '') {
      await mkdir(resolve(dir), { recursive: true });
      const note = [
        '# SO_EXCLUSIVEADDRUSE on the API port',
        '',
        `Written by \`src/main/api/exclusive-bind.test.ts\` on ${new Date().toISOString().slice(0, 10)}.`,
        '',
        `- Node: ${process.versions.node}`,
        `- Electron (installed package): ${electronVersion()}`,
        `- Test: the API server listens on 127.0.0.1 (port 0); a PowerShell socket sets SO_REUSEADDR and binds the same address and port.`,
        `- Outcome: ${outcome === 'BOUND' ? 'the second socket bound the port (BOUND)' : `the bind was refused (${outcome})`}`,
        '',
        'hello check and signed decisions make a taken port harmless (spec 5.1)',
        '',
      ].join('\n');
      await writeFile(join(resolve(dir), 'so-exclusiveaddruse.md'), note);
    }
  }, 90_000);
});
