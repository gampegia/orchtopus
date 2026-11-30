// Spike check (review round 1): can a mod worker verify a signed hold decision with crypto.subtle?
// The public key and signature are throwaway test values made with node:crypto (ECDSA P-256,
// SHA-256, IEEE P1363 signature); the private key was not kept. For the trigger command the hook
// verifies the signature over the signed message and over a changed message, and reports both.
const JWK = {
  kty: 'EC',
  x: 'sPKrIsLjbmmmjBnTTFCfKi-8xIMlRQHvbdaWT7-TXWo',
  y: 'PJ3nCxss5Dx5gsVbkKuP2QM4e8nHBW5opFVo7VQ_jaM',
  crv: 'P-256',
};
const MESSAGE = 'hold-id:nonce:allow';
const SIGNATURE =
  'hWdhCr3OqYARLursD323KwsRfUPxXs75A4mCFQ3hKtaTOuqU6IEHxi6puNCelm9oVi44Z6MYTepEoiJ3x/wiSA==';

function bytes(b64) {
  return Uint8Array.from(atob(b64), (ch) => ch.charCodeAt(0));
}

export function register(on) {
  on('tool.call', { tool: 'Bash' }, async ($, e, next) => {
    if (!String(e.command ?? '').includes('ORCH_TRIGGER_crypto')) return next(e);
    const c = globalThis.crypto;
    const out = [
      `crypto: ${typeof c}`,
      `crypto members: ${c ? Object.getOwnPropertyNames(Object.getPrototypeOf(c) ?? c).join(',') : ''}`,
      `crypto.subtle: ${typeof c?.subtle}`,
      `crypto.subtle members: ${
        c?.subtle
          ? Object.getOwnPropertyNames(Object.getPrototypeOf(c.subtle) ?? c.subtle)
              .concat(Object.keys(c.subtle))
              .join(',')
          : ''
      }`,
      `crypto.subtle.verify: ${typeof c?.subtle?.verify}`,
      `crypto.getRandomValues: ${typeof c?.getRandomValues}`,
    ];
    try {
      const key = await crypto.subtle.importKey(
        'jwk',
        JWK,
        { name: 'ECDSA', namedCurve: 'P-256' },
        false,
        ['verify'],
      );
      const alg = { name: 'ECDSA', hash: 'SHA-256' };
      const enc = new TextEncoder();
      const good = await crypto.subtle.verify(alg, key, bytes(SIGNATURE), enc.encode(MESSAGE));
      const changed = MESSAGE.replace('allow', 'deny');
      const bad = await crypto.subtle.verify(alg, key, bytes(SIGNATURE), enc.encode(changed));
      out.push(`signed message: ${String(good)}`, `changed message: ${String(bad)}`);
    } catch (err) {
      out.push(`failed: ${String(err?.message ?? err)}`);
    }
    return { result: { stdout: out.join('\n'), stderr: '', interrupted: false } };
  });
}
