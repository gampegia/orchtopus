// GET /v1/hello?nonce=<hex 32..64> (spec 5.1): no token, open before ready. The app signs nonce,
// port and pid, so an asker can tell that the server on the port in api.json is this app before
// it sends its hook token.
import type { HelloResponse } from '../../shared/api-types';
import type { HelloFields } from '../../shared/signed-types';
import { HttpError, type RouteHandler } from './router';

export type HelloSigner = (fields: HelloFields) => string;

const NONCE = /^[0-9a-f]{32,64}$/;

export function createHelloHandler(deps: {
  port: () => number;
  pid: number;
  sign: HelloSigner;
}): RouteHandler {
  return (req) => {
    const nonce = req.query['nonce'] ?? '';
    if (!NONCE.test(nonce)) {
      return Promise.reject(new HttpError(422, 'nonce must be 32 to 64 hex characters', 'nonce'));
    }
    const fields: HelloFields = { nonce, port: deps.port(), pid: deps.pid };
    const body: HelloResponse = {
      v: 1,
      port: fields.port,
      pid: fields.pid,
      sig: deps.sign(fields),
    };
    return Promise.resolve({ status: 200, body });
  };
}
