import { describe, expect, expectTypeOf, it } from 'vitest';
import {
  assertSupportedClaudeVersion,
  ClaudeVersionError,
  compareVersions,
  MIN_CLAUDE_VERSION,
} from './claude-version';

describe('claude version (EV-H10)', () => {
  it('pins the minimum version', () => {
    expect(MIN_CLAUDE_VERSION).toBe('2.1.332');
  });

  it('compares versions numerically', () => {
    expect(compareVersions('2.1.332', '2.1.295')).toBeGreaterThan(0);
    expect(compareVersions('2.10.0', '2.9.999')).toBeGreaterThan(0);
    expect(compareVersions('2.1.295', '2.1.295')).toBe(0);
  });
});

describe('assertSupportedClaudeVersion', () => {
  it('2.1.331 is refused with the reason and the update command', () => {
    expect(() => {
      assertSupportedClaudeVersion('2.1.331');
    }).toThrow(ClaudeVersionError);
    expect(() => {
      assertSupportedClaudeVersion('2.1.331');
    }).toThrow(
      'Claude Code 2.1.331 is older than 2.1.332, the minimum for Orchtopus sessions. Update it with: claude update',
    );
  });

  it('2.1.332 and 2.2.0 pass', () => {
    expect(() => {
      assertSupportedClaudeVersion('2.1.332');
    }).not.toThrow();
    expect(() => {
      assertSupportedClaudeVersion('2.2.0');
    }).not.toThrow();
  });

  it('null is refused', () => {
    expect(() => {
      assertSupportedClaudeVersion(null);
    }).toThrow(ClaudeVersionError);
    expect(() => {
      assertSupportedClaudeVersion(null);
    }).toThrow(UNREADABLE);
  });

  it.each(['2.1.100-beta', '2.1.400-beta', 'garbage', '2.1', '2.1.400.1', ' 2.1.400', ''])(
    'a version that is not plain x.y.z (%j) is refused as unreadable',
    (version) => {
      expect(() => {
        assertSupportedClaudeVersion(version);
      }).toThrow(new ClaudeVersionError(UNREADABLE));
    },
  );

  it('narrows the version to a string', () => {
    const version: string | null = '2.1.332';
    assertSupportedClaudeVersion(version);
    expectTypeOf(version).toEqualTypeOf<string>();
  });
});

const UNREADABLE =
  'The Claude Code version could not be read; Orchtopus sessions need 2.1.332 or newer. Update it with: claude update';
