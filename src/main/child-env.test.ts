import { describe, expect, it } from 'vitest';
import { claudeEnv, cleanEnv, gitEnv } from './child-env';

describe('cleanEnv', () => {
  it('drops Claude Code, Electron and API redirect variables and keeps the rest', () => {
    const env = cleanEnv(
      { GIT_TERMINAL_PROMPT: '0' },
      {
        PATH: 'C:\\bin',
        CLAUDECODE: '1',
        CLAUDE_PID: '42',
        CLAUDE_CODE_ENTRYPOINT: 'cli',
        CLAUDE_AGENT_SDK_VERSION: '1',
        CLAUDE_PREVIEW_URL: 'x',
        ANTHROPIC_BASE_URL: 'http://127.0.0.1:1',
        ELECTRON_RUN_AS_NODE: '1',
        CLAUDE_CONFIG_DIR: 'C:\\cfg',
      },
    );
    expect(env).toEqual({
      PATH: 'C:\\bin',
      CLAUDE_CONFIG_DIR: 'C:\\cfg',
      GIT_TERMINAL_PROMPT: '0',
    });
  });

  it('drops variables that point git at another repository', () => {
    const env = cleanEnv(
      {},
      {
        PATH: 'C:\\bin',
        GIT_DIR: 'C:\\other\\.git',
        GIT_WORK_TREE: 'C:\\other',
        GIT_INDEX_FILE: 'C:\\other\\.git\\index',
        GIT_COMMON_DIR: 'C:\\other\\.git',
        GIT_TERMINAL_PROMPT: '0',
      },
    );
    expect(env).toEqual({ PATH: 'C:\\bin', GIT_TERMINAL_PROMPT: '0' });
  });

  it('matches the variable names case-insensitively, as Windows does', () => {
    expect(
      cleanEnv(
        {},
        {
          ClaudeCode: '1',
          claude_code_session_id: '1',
          claude_agent_sdk_version: '1',
          term_program: 'x',
          claude_code_demo_token: 'x',
          Git_Dir: 'C:\\x',
          Path: 'C:\\bin',
        },
      ),
    ).toEqual({ Path: 'C:\\bin' });
  });

  it.each([
    'CLAUDECODE',
    'CLAUDE_PID',
    'CLAUDE_EFFORT',
    'CLAUDE_ENV_FILE',
    'CLAUDE_PROJECT_DIR',
    'CLAUDE_PLUGIN_ROOT',
    'CLAUDE_PLUGIN_DATA',
    'CLAUDE_CODE_ENTRYPOINT',
    'CLAUDE_CODE_SSE_PORT',
    'CLAUDE_CODE_SESSION_ID',
    'CLAUDE_CODE_CHILD_SESSION',
    'CLAUDE_CODE_BRIDGE_SESSION_ID',
    'CLAUDE_CODE_REMOTE',
    'CLAUDE_CODE_EXECPATH',
    'CLAUDE_CODE_HOST_SESSION_ID',
    'CLAUDE_CODE_MESSAGING_TOKEN',
    'CLAUDE_CODE_SDK_HAS_HOST_AUTH_REFRESH',
    'CLAUDE_AGENT_SDK_VERSION',
    'CLAUDE_PREVIEW_CLASSIFIER_FLOOR',
    'TERM_PROGRAM',
    'TERM_PROGRAM_VERSION',
    'ELECTRON_RUN_AS_NODE',
    'ANTHROPIC_BASE_URL',
    'GIT_DIR',
    // Mode switches that skip hooks.
    'CLAUDE_CODE_SIMPLE',
    'CLAUDE_CODE_SAFE_MODE',
    'CLAUDE_CODE_PERSONAL_HOOKS_OFF',
    'CLAUDE_CODE_RESTRICTED',
    'CLAUDE_CODE_RESTRICT_PERSONAL_CONFIG',
    // Parent identity and host.
    'CLAUDE_CODE_ACCOUNT_UUID',
    'CLAUDE_CODE_ORGANIZATION_UUID',
    'CLAUDE_CODE_USER_EMAIL',
    'CLAUDE_CODE_SESSION_ATTENDED',
    'CLAUDE_CODE_DESKTOP_APP_VERSION',
    'CLAUDE_CODE_CHILD_NOTES_DIR',
    // Prefixes.
    'CLAUDE_BG_DEMO',
    'CLAUDE_BRIDGE_DEMO',
    'CLAUDE_CODE_SESSION_DEMO',
    'CLAUDE_CODE_SESSIONS_DEMO',
    'CLAUDE_CODE_REMOTE_DEMO',
    'CLAUDE_CODE_CCR_DEMO',
    'CCR_DEMO',
    // Suffixes.
    'CLAUDE_DEMO_TOKEN',
    'CLAUDE_DEMO_AUTH',
    'CLAUDE_DEMO_CREDENTIAL',
    'CLAUDE_DEMO_FILE_DESCRIPTOR',
    'CLAUDE_DEMO_SOCKET',
    'CLAUDE_DEMO_PORT',
    'CLAUDE_DEMO_SESSION_ID',
    // Fix round 2.
    'CLAUDE_CODE_BRIDGE_OWNER_ACCOUNT_UUID',
    'CLAUDE_CODE_BRIDGE_OWNER_ORG_UUID',
    'AGENT_PROXY_AUTH_TOKEN',
    'CLAUDE_CODE_LAUNCHED_BY_SESSION_IDS',
    'CLAUDE_CODE_RESUME_DEMO',
    'CLAUDE_CODE_RELAUNCH_BYPASS_SWITCH',
    'CLAUDE_CODE_USER_DELEGATED_DEMO',
  ])('drops %s', (name) => {
    expect(cleanEnv({}, { PATH: 'C:\\bin', [name]: 'x' })).toEqual({ PATH: 'C:\\bin' });
  });

  it.each([
    'CLAUDE_CODE_GIT_BASH_PATH',
    'CLAUDE_CODE_USE_BEDROCK',
    'CLAUDE_CODE_MAX_OUTPUT_TOKENS',
    'CLAUDE_CODE_DISABLE_TERMINAL_TITLE',
    'PATH',
    'ANTHROPIC_API_KEY',
    'ANTHROPIC_AUTH_TOKEN',
    'CLAUDE_CODE_OAUTH_TOKEN',
    'CLAUDE_CODE_SKIP_BEDROCK_AUTH',
    'CLAUDE_CODE_SKIP_VERTEX_AUTH',
    // Lookalikes of a prefix or suffix.
    'CLAUDE_CODE_HOSTILE',
    'CLAUDE_DEMO_TOKENS',
    'DEMO_TOKEN',
  ])('keeps the user setting %s', (name) => {
    expect(cleanEnv({}, { [name]: 'x' })).toEqual({ [name]: 'x' });
  });
});

describe('claudeEnv', () => {
  it('leaves out NoDefaultCurrentDirectoryInExePath that git and where keep', () => {
    const base = { PATH: 'C:\bin', NoDefaultCurrentDirectoryInExePath: '1', CLAUDECODE: '1' };
    expect(cleanEnv({}, base)).toEqual({ PATH: 'C:\bin', NoDefaultCurrentDirectoryInExePath: '1' });
    expect(claudeEnv(base)).toEqual({ PATH: 'C:\bin' });
  });

  it('matches the name case-insensitively', () => {
    expect(claudeEnv({ Path: 'C:\bin', nodefaultcurrentdirectoryinexepath: '1' })).toEqual({
      Path: 'C:\bin',
    });
  });

  it('reads the parent process environment by default', () => {
    const key = 'NoDefaultCurrentDirectoryInExePath';
    const has = (env: Record<string, string>): boolean =>
      Object.keys(env).some((k) => k.toLowerCase() === key.toLowerCase());
    const before = process.env[key];
    process.env[key] = '1';
    try {
      expect(has(cleanEnv())).toBe(true);
      expect(has(claudeEnv())).toBe(false);
    } finally {
      if (before === undefined) Reflect.deleteProperty(process.env, key);
      else process.env[key] = before;
    }
  });
});

describe('gitEnv', () => {
  it('gitEnv drops every GIT_* except GIT_SSH, GIT_SSH_COMMAND, GIT_SSH_VARIANT, GIT_CONFIG_GLOBAL, GIT_CONFIG_NOSYSTEM and the extras', () => {
    const env = gitEnv(
      { GIT_TERMINAL_PROMPT: '0' },
      {
        PATH: 'C:/bin',
        GIT_CONFIG_COUNT: '1',
        GIT_CONFIG_KEY_0: 'core.hooksPath',
        GIT_CONFIG_VALUE_0: 'C:/evil',
        GIT_CONFIG_PARAMETERS: "'core.pager=x'",
        GIT_EXEC_PATH: 'C:/evil',
        git_dir: 'C:/elsewhere/.git',
        GIT_SSH: 'C:/ssh.exe',
        GIT_SSH_COMMAND: 'ssh -i key',
        GIT_SSH_VARIANT: 'ssh',
        GIT_CONFIG_GLOBAL: 'C:/cfg/gitconfig',
        GIT_TRACE: '1',
      },
    );
    const gitKeys = Object.keys(env)
      .filter((key) => key.toUpperCase().startsWith('GIT_'))
      .sort();
    expect(gitKeys).toEqual([
      'GIT_CONFIG_GLOBAL',
      'GIT_OPTIONAL_LOCKS',
      'GIT_SSH',
      'GIT_SSH_COMMAND',
      'GIT_SSH_VARIANT',
      'GIT_TERMINAL_PROMPT',
    ]);
    expect(env['PATH']).toBe('C:/bin');
  });

  it('gitEnv keeps GIT_CONFIG_GLOBAL and GIT_CONFIG_NOSYSTEM and drops GIT_CONFIG_COUNT', () => {
    const env = gitEnv(
      {},
      {
        GIT_CONFIG_GLOBAL: 'C:/cfg/gitconfig',
        git_config_nosystem: '1',
        GIT_CONFIG_COUNT: '2',
      },
    );
    expect(env['GIT_CONFIG_GLOBAL']).toBe('C:/cfg/gitconfig');
    expect(env['git_config_nosystem']).toBe('1');
    expect(Object.keys(env).map((key) => key.toUpperCase())).not.toContain('GIT_CONFIG_COUNT');
  });

  it('gitEnv sets the posture', () => {
    const env = gitEnv(
      {},
      {
        PATH: 'C:/bin',
        GIT_ASKPASS: 'C:/helper.exe',
        SSH_ASKPASS: 'C:/helper.exe',
        git_askpass: 'C:/other.exe',
        GIT_DIR: 'C:/elsewhere/.git',
        lc_all: 'de_CH.UTF-8',
      },
    );
    expect(env).toMatchObject({
      PATH: 'C:/bin',
      GIT_TERMINAL_PROMPT: '0',
      GIT_OPTIONAL_LOCKS: '0',
      GCM_INTERACTIVE: 'never',
      LC_ALL: 'C',
      SSH_ASKPASS_REQUIRE: 'never',
    });
    const keys = Object.keys(env).map((key) => key.toUpperCase());
    expect(keys).not.toContain('GIT_ASKPASS');
    expect(keys).not.toContain('SSH_ASKPASS');
    expect(keys).not.toContain('GIT_DIR');
    expect(keys.filter((key) => key === 'LC_ALL')).toHaveLength(1);
  });

  it('gitEnv still drops CLAUDECODE and ELECTRON_RUN_AS_NODE', () => {
    const env = gitEnv({}, { PATH: 'C:/bin', CLAUDECODE: '1', ELECTRON_RUN_AS_NODE: '1' });
    expect(env).not.toHaveProperty('CLAUDECODE');
    expect(env).not.toHaveProperty('ELECTRON_RUN_AS_NODE');
  });

  it('an extra wins over a base value of another case', () => {
    const env = gitEnv({ PATH: 'C:/extra' }, { Path: 'C:/base', git_ssh: 'C:/ssh.exe' });
    expect(env['PATH']).toBe('C:/extra');
    expect(Object.keys(env).filter((key) => key.toUpperCase() === 'PATH')).toEqual(['PATH']);
    expect(env['git_ssh']).toBe('C:/ssh.exe');
  });

  it('reads the parent process environment by default', () => {
    const before = process.env['ORCHTOPUS_DEMO_VAR'];
    process.env['ORCHTOPUS_DEMO_VAR'] = 'x';
    try {
      expect(gitEnv()['ORCHTOPUS_DEMO_VAR']).toBe('x');
    } finally {
      if (before === undefined) Reflect.deleteProperty(process.env, 'ORCHTOPUS_DEMO_VAR');
      else process.env['ORCHTOPUS_DEMO_VAR'] = before;
    }
  });
});

describe('claudeEnv and GIT_*', () => {
  it('claudeEnv keeps GIT_AUTHOR_NAME and drops GIT_DIR', () => {
    const env = claudeEnv({
      PATH: 'C:/bin',
      GIT_AUTHOR_NAME: 'Demo',
      GIT_DIR: 'C:/elsewhere/.git',
      GIT_WORK_TREE: 'C:/elsewhere',
    });
    expect(env['GIT_AUTHOR_NAME']).toBe('Demo');
    expect(env).not.toHaveProperty('GIT_DIR');
    expect(env).not.toHaveProperty('GIT_WORK_TREE');
  });
});
