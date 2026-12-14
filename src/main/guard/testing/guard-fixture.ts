// A state folder, a building-blocks folder and a guard build folder for the install, integrity
// and watch tests. The register.mjs here is a stand-in text: these tests check bytes, not the
// guard's behaviour (register.test.ts builds the real one). Test-only.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { statePaths } from '../../data-folder';
import { makeTempDir, type TempDir } from '../../store/testing';
import type { BinFiles, GuardPaths } from '../manifest';

export const BLOCKS_DIR = resolve(import.meta.dirname, '../../../../building-blocks');
export const KEY_PEM =
  '-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEAacmeappdemokey=\n-----END PUBLIC KEY-----\n';

export const BIN_FILES: BinFiles = {
  'bin\\orchtopus-hook.cmd': Buffer.from('@echo off\r\nrem acme-app launcher\r\n'),
  'bin\\hook-helper.js': Buffer.from('// helper\n'),
  'bin\\web-tree-sitter.wasm': Buffer.from([0, 97, 115, 109, 1, 0, 0, 0]),
  'bin\\tree-sitter-powershell.wasm': Buffer.from([0, 97, 115, 109, 1, 0, 0, 1]),
};

export interface GuardFixture {
  temp: TempDir;
  paths: GuardPaths;
  buildDir: string;
}

export function guardFixture(): GuardFixture {
  const temp = makeTempDir();
  const paths = statePaths(join(temp.dir, 'state'));
  const buildDir = join(temp.dir, 'guard-build');
  mkdirSync(buildDir, { recursive: true });
  writeFileSync(join(buildDir, 'register.mjs'), 'export function register(on) {}\n');
  return { temp, paths, buildDir };
}
