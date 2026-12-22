import { describe, expect, it } from 'vitest';
import { join, resolve } from 'node:path';
import { createParserHost } from './detector/parser-host';
import rulesJson from './detector/rules.json';
import type { NormalCall } from './detector/types';
import { PR_API_MUTATIONS } from './pr-api';
import {
  detectPrCommand,
  matchesPrTool,
  normaliseApiPath,
  prApiKind,
  PR_API_PATHS,
} from './pr-block';

const parsers = createParserHost({
  powershellWasm: join(
    resolve(import.meta.dirname, '..', '..'),
    'node_modules',
    'tree-sitter-powershell',
    'tree-sitter-powershell.wasm',
  ),
});

describe('detectPrCommand', () => {
  it('a failure inside the matcher becomes a rejection, never a sync throw', async () => {
    let pending: Promise<unknown> | undefined;
    expect(() => {
      pending = detectPrCommand(null as unknown as string);
    }).not.toThrow();
    await expect(pending).rejects.toThrow(TypeError);
  });

  it('is async, so the detector can sit behind it later', async () => {
    const pending = detectPrCommand('gh pr create');
    expect(pending).toBeInstanceOf(Promise);
    expect(await pending).toEqual({ kind: 'gh-pr-create' });
  });

  it.each([
    ['gh pr create --draft', 'gh-pr-create'],
    ['gh pr merge 12', 'gh-pr-merge'],
    ['gh -R acme/acme-app pr create', 'gh-pr-create'],
    ['gh.exe pr create', 'gh-pr-create'],
    ['cd x && gh pr create', 'gh-pr-create'],
    ['glab mr create', 'glab-mr-create'],
    ['glab mr merge 3', 'glab-mr-merge'],
    ['"gh" pr create', 'gh-pr-create'],
  ])('matches %s', async (command, kind) => {
    expect(await detectPrCommand(command)).toEqual({ kind });
  });

  it.each([
    'gh pr list',
    'gh pr view 3',
    'git commit -m "gh pr create later"',
    'echo glab mr',
    'ghq pr create',
  ])('does not match %s', async (command) => {
    expect(await detectPrCommand(command)).toBeNull();
  });

  it.each([
    ['/usr/bin/gh pr merge 3 --squash', 'gh-pr-merge'],
    ['git push -u origin upload-fix; gh pr create --fill', 'gh-pr-create'],
    ['git push | gh pr create', 'gh-pr-create'],
    ['echo $(gh pr create)', 'gh-pr-create'],
    ['GH_TOKEN=x gh pr create', 'gh-pr-create'],
    ['gh --repo acme/acme-app pr merge 4', 'gh-pr-merge'],
    ['gh pr -R acme/acme-app create', 'gh-pr-create'],
    ['gh pr new', 'gh-pr-create'],
    ['glab mr new', 'glab-mr-create'],
    ['GLAB.EXE mr create', 'glab-mr-create'],
    ['bash -c "gh pr create --draft"', 'gh-pr-create'],
    ['pwsh -Command "gh pr merge 2"', 'gh-pr-merge'],
    ['cmd /c gh pr create', 'gh-pr-create'],
    ['git status\ngh pr create', 'gh-pr-create'],
    ['glab mr accept 3', 'glab-mr-merge'],
    ['if git push; then gh pr create; fi', 'gh-pr-create'],
    ['if gh pr create; then echo ok; fi', 'gh-pr-create'],
    ['for b in x; do gh pr merge; done', 'gh-pr-merge'],
    ['while true; do gh pr merge 1; done', 'gh-pr-merge'],
    ['until false; do glab mr merge 1; done', 'glab-mr-merge'],
    ['! gh pr create', 'gh-pr-create'],
    ['if false; then :; else gh pr create; fi', 'gh-pr-create'],
    ['if false; then :; elif gh pr create; then :; fi', 'gh-pr-create'],
    ['{ gh pr create; }', 'gh-pr-create'],
  ])('also matches %s', async (command, kind) => {
    expect(await detectPrCommand(command, 'Bash', parsers)).toEqual({ kind });
  });

  it.each([
    'gh issue create --title "pr create"',
    'git push -u origin upload-fix',
    'echo "& gh pr create"',
    'gh mr accept 3',
    'echo if gh pr create',
    '',
  ])('also does not match %s', async (command) => {
    expect(await detectPrCommand(command)).toBeNull();
  });

  it.each([
    ['bash -lc "gh pr create"', 'gh-pr-create'],
    ['sh -ec "gh pr merge 1"', 'gh-pr-merge'],
    ['zsh -ic "glab mr create"', 'glab-mr-create'],
  ])('matches combined shell flags in %s', async (command, kind) => {
    expect(await detectPrCommand(command)).toEqual({ kind });
  });

  it.each([
    ['nice -n 10 gh pr create', 'gh-pr-create'],
    ['sudo -u x gh pr merge 2', 'gh-pr-merge'],
    ['env -u GH_TOKEN gh pr create', 'gh-pr-create'],
    ['timeout 30 gh pr create', 'gh-pr-create'],
    ['timeout -s KILL 30s glab mr merge 3', 'glab-mr-merge'],
    ['echo 3 | xargs -n 1 gh pr merge', 'gh-pr-merge'],
    ['npx gh pr create', 'gh-pr-create'],
    ['wsl -d Ubuntu gh pr create', 'gh-pr-create'],
    ['wsl -e bash -c "gh pr merge 1"', 'gh-pr-merge'],
    ['sudo env A=1 nice -n 5 gh pr create', 'gh-pr-create'],
  ])('matches through the wrapper in %s', async (command, kind) => {
    expect(await detectPrCommand(command)).toEqual({ kind });
  });

  it.each(['nice -n 10 gh pr list', 'timeout 30 git push', 'npx prettier --check .'])(
    'does not match %s',
    async (command) => {
      expect(await detectPrCommand(command)).toBeNull();
    },
  );

  it('blocks a command nested deeper than it reads', async () => {
    let command = 'echo hi';
    for (let i = 0; i < 7; i++) command = `bash -c ${JSON.stringify(command)}`;
    expect(await detectPrCommand(command)).toEqual({ kind: 'too-deep' });
    expect(await detectPrCommand('bash -c "echo hi"')).toBeNull();
  });

  it.each([
    ['gh pr $ACTION', 'unreadable'],
    ['$TOOL pr create', 'unreadable'],
    ['eval "$CMD"', 'unreadable'],
    ['bash -c "$SCRIPT"', 'unreadable'],
  ])('blocks %s that it cannot read as %s', async (command, kind) => {
    expect(await detectPrCommand(command)).toEqual({ kind });
  });

  it.each([
    ['& gh pr create', 'gh-pr-create'],
    ['C:\\tools\\gh.exe pr create', 'gh-pr-create'],
  ])('matches the PowerShell form %s', async (command, kind) => {
    expect(await detectPrCommand(command, 'PowerShell', parsers)).toEqual({ kind });
  });

  it('an unknown-option report alone stays readable: the PR kind or null', async () => {
    expect(await detectPrCommand('timeout --bogus 5 gh pr create')).toEqual({
      kind: 'gh-pr-create',
    });
    expect(await detectPrCommand('timeout --bogus 5 echo hi')).toBeNull();
  });

  it('a leading & is a Bash syntax error, so it is unreadable and still blocked', async () => {
    expect(await detectPrCommand('& gh pr create')).toEqual({ kind: 'unreadable' });
  });

  it('reads PowerShell text with the M2 parser', async () => {
    expect(await detectPrCommand('& gh pr create; Write-Host ok', 'PowerShell', parsers)).toEqual({
      kind: 'gh-pr-create',
    });
    expect(await detectPrCommand('gh pr list', 'PowerShell', parsers)).toBeNull();
  });

  it('without a PowerShell parser PowerShell text is unreadable and blocked', async () => {
    expect(await detectPrCommand('gh pr list', 'PowerShell')).toEqual({ kind: 'unreadable' });
    expect(await detectPrCommand('pwsh -Command "gh pr list"')).toEqual({ kind: 'unreadable' });
  });

  it('matches mcp__github__create_pull_request', () => {
    expect(matchesPrTool('mcp__github__create_pull_request')).toBe(true);
    expect(matchesPrTool('mcp__github__merge_pull_request')).toBe(true);
    expect(matchesPrTool('mcp__gitlab__create_merge_request')).toBe(true);
    expect(matchesPrTool('mcp__gitlab__merge_merge_request')).toBe(true);
  });

  it('passes mcp__github__list_pull_requests', () => {
    expect(matchesPrTool('mcp__github__list_pull_requests')).toBe(false);
    expect(matchesPrTool('create_pull_request')).toBe(false);
    expect(matchesPrTool('mcp__github__create_pull_request_review')).toBe(false);
  });

  it('M8: matches the _with_ variants, not list_, get_ or note tools', () => {
    expect(matchesPrTool('mcp__github__create_pull_request_with_copilot')).toBe(true);
    expect(matchesPrTool('mcp__github__merge_pull_request_with_checks')).toBe(true);
    expect(matchesPrTool('mcp__gitlab__create_merge_request_with_template')).toBe(true);
    expect(matchesPrTool('mcp__gitlab__merge_merge_request_with_pipeline')).toBe(true);
    expect(matchesPrTool('mcp__github__get_pull_request')).toBe(false);
    expect(matchesPrTool('mcp__gitlab__list_merge_requests')).toBe(false);
    expect(matchesPrTool('mcp__gitlab__get_merge_request')).toBe(false);
    expect(matchesPrTool('mcp__gitlab__create_merge_request_note')).toBe(false);
    expect(matchesPrTool('mcp__gitlab__create_merge_request_thread')).toBe(false);
  });

  it('C1: gh api with a body option to pulls creates a pull request', async () => {
    expect(await detectPrCommand('gh api repos/acme/acme-app/pulls -f title=x')).toEqual({
      kind: 'gh-pr-create',
    });
  });

  it.each([
    ['gh api -X POST repos/{owner}/{repo}/pulls', 'gh-pr-create'],
    ['gh api repos/acme/acme-app/pulls/7/merge -X PUT', 'gh-pr-merge'],
    ['gh api --method=PUT repos/acme/acme-app/pulls/7/auto-merge', 'auto-merge'],
    ['gh api -XPOST repos/acme/acme-app/pulls', 'gh-pr-create'],
    ['glab api -X POST projects/:id/merge_requests', 'glab-mr-create'],
    ['glab api -X PUT projects/:id/merge_requests/7/merge', 'glab-mr-merge'],
    ['glab api -X PUT projects/7/merge_requests/3/merge_when_pipeline_succeeds', 'auto-merge'],
    [
      "gh api graphql -f query='mutation{createPullRequest(input:{}){clientMutationId}}'",
      'gh-pr-create',
    ],
    [
      "gh api graphql -f query='mutation { mergePullRequest(input:{}) { clientMutationId } }'",
      'gh-pr-merge',
    ],
    [
      "glab api graphql -f query='mutation{mergeRequestSetAutoMerge(input:{}){errors}}'",
      'auto-merge',
    ],
    ['hub pull-request -m x', 'gh-pr-create'],
    ['hub merge https://github.com/acme/acme-app/pull/7', 'gh-pr-merge'],
    ['hub api -X POST repos/acme/acme-app/pulls', 'gh-pr-create'],
    ['curl -X POST https://ghe.acme.test/api/v3/repos/acme/acme-app/pulls', 'gh-pr-create'],
    ['curl -sSXPOST https://api.github.com/repos/acme/acme-app/pulls', 'gh-pr-create'],
    [
      'curl -H "Accept: x" -d @- https://gitlab.acme.test/api/v4/projects/7/merge_requests',
      'glab-mr-create',
    ],
    [
      'curl --request PUT --url https://api.github.com/repos/acme/acme-app/pulls/7/merge',
      'gh-pr-merge',
    ],
    [
      'curl -X POST https://acme.test/gitlab/api/v4/projects/acme%2Facme-app/merge_requests',
      'glab-mr-create',
    ],
    ['wget --method=POST https://api.github.com/repos/acme/acme-app/pulls', 'gh-pr-create'],
    ['wget --post-data=x https://api.github.com/repos/acme/acme-app/pulls', 'gh-pr-create'],
    ['git push -o merge_request.create', 'glab-mr-create'],
    ['git push --push-option=merge_request.create origin upload-fix', 'glab-mr-create'],
    ['git push -o merge_request.merge_when_pipeline_succeeds', 'auto-merge'],
    ['git -c push.pushOption=merge_request.create push', 'glab-mr-create'],
    ['git config push.pushOption merge_request.create', 'glab-mr-create'],
    ['git config --global --add push.pushoption merge_request.create', 'glab-mr-create'],
    ["gh alias set prc 'api -X POST repos/{owner}/{repo}/pulls'", 'gh-pr-create'],
    ["gh alias set --clobber prc 'pr create'", 'gh-pr-create'],
    ["glab alias set mrc 'mr merge'", 'glab-mr-merge'],
    // Fix round 1.
    ['glab api --output ndjson -X POST projects/7/merge_requests', 'glab-mr-create'],
    ['glab api projects/7/merge_requests --form title=x', 'glab-mr-create'],
    ['gh api -iX POST repos/acme/acme-app/pulls', 'gh-pr-create'],
    ['gh api -iXPOST repos/acme/acme-app/pulls', 'gh-pr-create'],
    [
      'gh api --hostname ghe.acme.test --unknown-flag -X POST repos/acme/acme-app/pulls',
      'gh-pr-create',
    ],
    ['git push -uo merge_request.create origin upload-fix', 'glab-mr-create'],
    ['git push -uomerge_request.create origin upload-fix', 'glab-mr-create'],
    [
      "gh api graphql -f query='mutation{enqueuePullRequest(input:{}){clientMutationId}}'",
      'gh-pr-merge',
    ],
    ['curl -X POST https://api.github.com/repositories/123/pulls -d x', 'gh-pr-create'],
    ['curl -X PUT https://api.github.com/repositories/123/pulls/7/merge', 'gh-pr-merge'],
    ['git pull-request -m x', 'gh-pr-create'],
    ['hub -C ../acme-web pull-request', 'gh-pr-create'],
    ["gh alias set --shell prs 'gh pr create'", 'gh-pr-create'],
    ["gh alias set prs '!gh pr create'", 'gh-pr-create'],
    ["gh alias set --shell prs 'git status && gh pr merge 7'", 'gh-pr-merge'],
    ["glab alias set --shell mrs 'glab mr create --fill'", 'glab-mr-create'],
  ])('C1: blocks %s as %s', async (command, kind) => {
    expect(await detectPrCommand(command, 'Bash', parsers)).toEqual({ kind });
  });

  it.each([
    ['irm -Method Post https://api.github.com/repos/acme/acme-app/pulls -Body $b', 'gh-pr-create'],
    ['iwr https://api.github.com/repos/acme/acme-app/pulls/7/merge -Method Put', 'gh-pr-merge'],
    [
      'Invoke-RestMethod -Uri:https://api.github.com/repos/acme/acme-app/pulls -Meth:POST',
      'gh-pr-create',
    ],
    [
      'Invoke-WebRequest https://api.github.com/repos/acme/acme-app/pulls -Body @{title="x"}',
      'gh-pr-create',
    ],
    // Fix round 1: common parameters, and an unknown parameter's value stays a URL candidate.
    [
      'Invoke-WebRequest -Verbose https://api.github.com/repos/acme/acme-app/pulls -Method Post',
      'gh-pr-create',
    ],
    [
      'Invoke-RestMethod -Debug https://api.github.com/repos/acme/acme-app/pulls -Method Post',
      'gh-pr-create',
    ],
    [
      'Invoke-RestMethod -ErrorAction Stop https://api.github.com/repos/acme/acme-app/pulls -Method Post',
      'gh-pr-create',
    ],
    // Fix round 1 (N4): not parsed by tree-sitter-powershell; the text read as Bash finds it.
    [
      "gh api graphql -f query='mutation{createPullRequest(input:{}){clientMutationId}}'",
      'gh-pr-create',
    ],
  ])('C1: blocks the PowerShell form %s as %s', async (command, kind) => {
    expect(await detectPrCommand(command, 'PowerShell', parsers)).toEqual({ kind });
  });

  it.each([
    'gh api repos/{owner}/{repo}/pulls',
    "gh api graphql -f query='query{viewer{login}}'",
    'gh api -X GET repos/acme/acme-app/pulls -f state=open',
    'gh api -X POST repos/acme/acme-app/issues -f title=x',
    'gh api "repos/$OWNER/acme-app/pulls"',
    'curl https://api.github.com/repos/acme/acme-app/pulls',
    'curl -G -d state=open https://api.github.com/repos/acme/acme-app/pulls',
    'curl -I https://api.github.com/repos/acme/acme-app/pulls',
    'curl -X POST -H "Authorization: token $T" https://api.github.com/repos/acme/acme-app/issues',
    'git push -o ci.skip origin upload-fix',
    'git config push.default current',
    "gh alias set --shell ok 'gh pr list'",
    // Fix round 1: a computed read passes (B1 keeps the spec's computed-read pass).
    'curl -s $URL',
    'curl $ARGS',
    'gh api $EP',
    // Fix round 2.
    'CURL_HOME=. curl https://acme-app.test/health',
    'CURL_HOME=. curl -q https://api.github.com/repos/acme/acme-app/pulls',
    'CURL_HOME=. curl --disable https://api.github.com/repos/acme/acme-app/pulls',
    'MY_CURL_HOME=. curl https://api.github.com/repos/acme/acme-app/pulls',
    "curl --variable %H --expand-url 'https://{{H}}/health'",
    "curl --expand-output '{{O}}' https://api.github.com/repos/acme/acme-app/pulls",
    'curl --variable v=1 -X POST https://acme-app.test/api -d x',
    "curl 'https://acme-app.test/items/[1-3]'",
    "curl -g -X POST 'https://acme-app.test/items?filter[a]=1' -d x",
    "curl -X POST http://[::1]:3000/api/items -d '{\"a\":[1]}' -w '%{http_code}'",
    'wget -nv -qO- https://acme-app.test/health',
    'wget -qO- https://api.github.com/repos/acme/acme-app/pulls',
    // Closing commit: code F4 and F5, and an include on a call that does not push.
    "curl 'https://api.github.com/repos/acme/acme-app/pulls?home=1'",
    "curl -X POST 'https://acme-app.test/items?filter[a]=1' -d x",
    'git -c include.path=../mr.cfg fetch',
  ])('C1: a read or another call passes: %s', async (command) => {
    expect(await detectPrCommand(command, 'Bash', parsers)).toBeNull();
  });

  it.each([
    'gh api graphql -F query=@q.graphql',
    'gh api graphql --input q.json',
    'gh api graphql -f query="$Q"',
    'curl -X POST "$URL"',
    'gh api -X POST "$ENDPOINT"',
    'gh api -X "$METHOD" repos/acme/acme-app/pulls',
    'curl -K req.cfg -X POST',
    'wget -i urls.txt --post-data=x',
    'curl https://api.github.com/graphql -d @query.json',
    'git push -o "$OPTION" origin upload-fix',
    'git config push.pushOption "$OPTION"',
    // Fix round 1.
    'curl -X POST https://api.github.com/repos/$OWNER/$REPO/pulls -d x',
    'curl -X POST $API/repos/acme/acme-app/pulls -d x',
    'curl -d x $URL',
    'wget --post-data x $URL',
    'gh api -X PUT repos/acme/acme-app/pulls/$N/merge',
    'gh api -X POST $EP -f title=x',
    'gh api --method POST $EP',
    'glab api -X POST projects/$PID/merge_requests',
    'curl -K pr.cfg',
    'curl --config pr.cfg https://api.github.com/repos/acme/acme-app/pulls',
    'MRO=merge_request.create git --config-env=push.pushOption=MRO push origin upload-fix',
    'git --config-env push.pushOption=MRO push',
    'gh alias set prs "$CMD"',
    "gh alias set prc2 - <<< 'pr create'",
    // Fix round 2: a config location on the line, curl expansions and globs, wget bundles.
    'CURL_HOME=. curl https://api.github.com/repos/acme/acme-app/pulls',
    'export CURL_HOME=.; curl https://api.github.com/repos/acme/acme-app/pulls',
    'env HOME=. curl "https://api.github.com/repos/$OWNER/acme-app/pulls"',
    "bash -c 'XDG_CONFIG_HOME=. curl https://api.github.com/repos/acme/acme-app/pulls'",
    'CURL_HOME=. curl https://api.github.com/graphql',
    'wget --config=pr.rc https://api.github.com/repos/acme/acme-app/pulls',
    'wget --config pr.rc https://api.github.com/repos/acme/acme-app/pulls',
    'WGETRC=pr.rc wget https://api.github.com/repos/acme/acme-app/pulls',
    'wget -e method=POST https://api.github.com/repos/acme/acme-app/pulls',
    'wget -qe method=POST https://api.github.com/repos/acme/acme-app/pulls',
    "curl --variable %URL --expand-url '{{URL}}' -X POST -d x",
    "curl --variable %URL --expand-url='{{URL}}' -d x",
    "curl --expand-request '{{M}}' https://api.github.com/repos/acme/acme-app/pulls",
    "curl --expand-unknown '{{O}}' https://api.github.com/repos/acme/acme-app/pulls",
    "curl --expand-config '{{C}}'",
    "curl -X POST 'https://api.github.com/repos/acme/acme-app/{pulls}' -d x",
    "curl -X POST 'https://api.github.com/repos/acme/acme-app/pull[s-s]' -d x",
    "curl -d x --url 'https://{api.github.com/repos/acme/acme-app/pulls}'",
    "curl -d x 'https://api.github.com/repos/acme/acme-app/{pulls}' --next -g https://acme-app.test",
    'wget -qi urls.txt --post-data=x',
    'wget -nvi urls.txt --post-data=x',
    // Closing commit: config from a file the reader does not see (security c); F4 and F5 bounds.
    'git -c include.path=../mr.cfg push origin upload-fix',
    'git -c "include.path=$CFG" push origin upload-fix',
    'git -c includeIf.onbranch:upload-fix.path=../mr.cfg push',
    'git --config-env=include.path=CFG push',
    'git --config-env include.path=CFG push',
    'true&CURL_HOME=. curl https://api.github.com/repos/acme/acme-app/pulls',
    "curl -d x 'https://api.github.com/repos/acme/acme-app/{pulls?a=1,issues}'",
  ])('C1: a computed or file-sourced part of a write call is unreadable: %s', async (command) => {
    expect(await detectPrCommand(command, 'Bash', parsers)).toEqual({ kind: 'unreadable' });
  });

  it('C1: prApiKind reads only provider API calls', () => {
    const call = (program: string, args: string[]): NormalCall => ({
      shell: 'bash',
      program,
      args,
      wild: args.map(() => null),
      globs: args.map(() => false),
      cwd: { kind: 'known', path: 'C:\\work\\acme-app' },
      text: '',
      fromPipe: null,
      stdinText: null,
      stdinDynamic: false,
      redirects: [],
      depth: 0,
      wrappers: [],
    });
    const names = rulesJson.prApiMutations.names;
    expect(prApiKind(call('gh', ['api', '-X', 'POST', 'repos/a/b/pulls']), names)).toBe(
      'gh-pr-create',
    );
    expect(prApiKind(call('gh', ['pr', 'create']), names)).toBeNull();
    expect(prApiKind(call('irm', ['-Method', 'Post', 'https://x/repos/a/b/pulls']), names)).toBe(
      'gh-pr-create',
    );
    // A mutation name outside the list given is not a PR mutation.
    const q = 'query=mutation{createPullRequest(input:{}){clientMutationId}}';
    expect(prApiKind(call('gh', ['api', 'graphql', '-f', q]), [])).toBeNull();
  });

  it('C1: the PR and MR API paths, and the lexer copy of the mutation list equals rules.json', () => {
    expect(PR_API_PATHS.map((p) => p.pattern)).toEqual([
      'repos/*/*/pulls',
      'repos/*/*/pulls/*/merge',
      'repos/*/*/pulls/*/auto-merge',
      'projects/*/merge_requests',
      'projects/*/merge_requests/*/merge',
      'projects/*/merge_requests/*/merge_when_pipeline_succeeds',
      // Fix round 1 (security N2): GitHub's repository-id routes.
      'repositories/*/pulls',
      'repositories/*/pulls/*/merge',
      'repositories/*/pulls/*/auto-merge',
    ]);
    expect(rulesJson.prApiMutations).toEqual({
      version: 1,
      names: [
        'createPullRequest',
        'mergePullRequest',
        'enablePullRequestAutoMerge',
        'mergeRequestCreate',
        'mergeRequestAccept',
        'mergeRequestSetAutoMerge',
        'enqueuePullRequest',
      ],
    });
    expect([...PR_API_MUTATIONS]).toEqual(rulesJson.prApiMutations.names);
  });
});

describe('normaliseApiPath', () => {
  it.each([
    ['repos/acme/acme-app/pulls', 'repos/acme/acme-app/pulls'],
    ['https://api.github.com/repos/acme/acme-app/pulls', 'repos/acme/acme-app/pulls'],
    ['/repos/acme/acme-app/pulls', 'repos/acme/acme-app/pulls'],
    ['repos/acme/acme-app/pulls?per_page=1#top', 'repos/acme/acme-app/pulls'],
    ['https://ghe.acme.test/api/v3/repos/acme/acme-app/pulls', 'repos/acme/acme-app/pulls'],
    ['https://gitlab.acme.test/api/v4/projects/7/merge_requests', 'projects/*/merge_requests'],
    ['projects/acme%2Facme-app/merge_requests', 'projects/acme/acme-app/merge_requests'],
    ['repos%2facme%2facme-app/pulls', 'repos/acme/acme-app/pulls'],
    ['repos/acme/acme-app/pull%73', 'repos/acme/acme-app/pulls'],
    ['repos/acme%252Facme-app/pulls', 'repos/acme%2facme-app/pulls'],
    ['repos/{owner}/{repo}/pulls/7/merge', 'repos/*/*/pulls/*/merge'],
    ['projects/:id/merge_requests/:iid/merge', 'projects/*/merge_requests/*/merge'],
    ['/Repos/ACME/acme-app/PULLS', 'repos/acme/acme-app/pulls'],
    ['repos/acme/acme-app/issues/../pulls/', 'repos/acme/acme-app/pulls'],
    ['graphql', 'graphql'],
  ])('%s → %s', (raw, path) => {
    expect(normaliseApiPath(raw)).toBe(path);
  });
});
