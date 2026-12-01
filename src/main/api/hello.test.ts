import { describe, expect, it } from 'vitest';
import { generateDecisionKeys, signHello, verifyHello } from '../../shared/decision-signing';
import type { HelloResponse } from '../../shared/api-types';
import { createHelloHandler } from './hello';
import { HttpError } from './router';
import { routeRequest } from './testing';

const keys = generateDecisionKeys();
const hello = createHelloHandler({
  port: () => 47620,
  pid: 4242,
  sign: (fields) => signHello(keys.privateKey, fields),
});

describe('createHelloHandler', () => {
  it('signs nonce, port and pid', async () => {
    const nonce = 'ab'.repeat(16);
    const result = await hello(routeRequest({ query: { nonce } }));
    const body = result.body as HelloResponse;
    expect(body).toMatchObject({ v: 1, port: 47620, pid: 4242 });
    expect(verifyHello(keys.publicKeyPem, body.sig, { nonce, port: 47620, pid: 4242 })).toBe(true);
  });

  it('refuses a missing or malformed nonce with 422', async () => {
    const queries: Record<string, string>[] = [
      {},
      { nonce: 'ab'.repeat(15) },
      { nonce: 'xy'.repeat(16) },
    ];
    for (const query of queries) {
      await expect(hello(routeRequest({ query }))).rejects.toThrow(HttpError);
    }
  });
});
