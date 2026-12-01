import { describe, expect, it } from 'vitest';
import { stripCredentials as shared } from '../../shared/redact';
import { stripCredentials } from './remote-url';

// The URL cases moved to src/shared/redact.test.ts with the helpers.
describe('remote-url', () => {
  it('re-exports stripCredentials from the one redaction helper', () => {
    expect(stripCredentials).toBe(shared);
    expect(stripCredentials('https://x-access-token:FAKE_TOKEN@github.com/acme/acme-app.git')).toBe(
      'https://github.com/acme/acme-app.git',
    );
  });
});
