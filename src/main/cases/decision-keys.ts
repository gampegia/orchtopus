// The app's decision keys (spec 1.3): a new Ed25519 pair per app start. Only the public key is
// written, to `decisionKeyFile`; the private key stays in this closure and never touches disk.
import { mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import {
  generateDecisionKeys,
  signAnswer,
  signHello,
  signVerdict,
} from '../../shared/decision-signing';
import type {
  AnswerBody,
  HelloFields,
  SignedAnswer,
  SignedVerdict,
  VerdictBody,
} from '../../shared/signed-types';
import type { DataPaths } from '../data-folder';
import { writeFileAtomic } from '../fs-atomic';

export interface DecisionKeys {
  publicKeyPem: string;
  sign(body: AnswerBody): SignedAnswer;
  signVerdict(body: VerdictBody): SignedVerdict;
  signHello(h: HelloFields): string;
}

export async function createDecisionKeys(deps: { paths: DataPaths }): Promise<DecisionKeys> {
  const { privateKey, publicKeyPem } = generateDecisionKeys();
  await mkdir(dirname(deps.paths.decisionKeyFile), { recursive: true });
  await writeFileAtomic(deps.paths.decisionKeyFile, publicKeyPem);
  return {
    publicKeyPem,
    sign: (body) => signAnswer(privateKey, body),
    signVerdict: (body) => signVerdict(privateKey, body),
    signHello: (h) => signHello(privateKey, h),
  };
}
