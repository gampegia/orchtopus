import { createServer, type Server } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { httpGet, TimeoutError } from './transport';

let server: Server | null = null;

afterEach(async () => {
  const open = server;
  server = null;
  if (open === null) return;
  await new Promise<void>((resolve) => {
    open.close(() => {
      resolve();
    });
    open.closeAllConnections();
  });
});

/** A local server that answers every request with `size` bytes, or never answers. */
async function serve(size: number | null): Promise<string> {
  const created = createServer((_req, res) => {
    if (size === null) return;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(Buffer.alloc(size, 0x20));
  });
  server = created;
  await new Promise<void>((resolve) => {
    created.listen(0, '127.0.0.1', resolve);
  });
  const address = created.address();
  if (address === null || typeof address === 'string') throw new Error('no port');
  return `http://127.0.0.1:${String(address.port)}/v1/hello`;
}

describe('transport', () => {
  it('reads a body of exactly 1 MiB', async () => {
    const url = await serve(1024 * 1024);
    const response = await httpGet(url, null, 5_000);
    expect(response.status).toBe(200);
    expect(response.body).toHaveLength(1024 * 1024);
  });

  it('rejects a response body over 1 MiB', async () => {
    const url = await serve(1024 * 1024 + 1);
    await expect(httpGet(url, null, 5_000)).rejects.toThrow('response too large');
  });

  it('rejects with a timeout when the server never answers', async () => {
    const url = await serve(null);
    await expect(httpGet(url, null, 200)).rejects.toBeInstanceOf(TimeoutError);
  });
});
