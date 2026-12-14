// SHA-256 helpers for the app and the hook helper. Node-only (node:crypto): excluded from the
// web project; the guard hashes with crypto.subtle instead.
import { createHash } from 'node:crypto';
import { toolInputDigestText } from './tool-input';

/** SHA-256 of the UTF-8 text, as lowercase hex. */
export function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/** The tool input hash of spec 1.3; throws where `toolInputDigestText` throws. */
export function hashToolInput(tool: string, input: unknown): string {
  return sha256Hex(toolInputDigestText(tool, input));
}
