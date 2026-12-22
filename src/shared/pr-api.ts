// The PR block's word-level check (spec 3.2, rule `pr-block`; M3 wave 1, spec C1): one program
// call's words in, the PR or MR it creates or merges out. Pure (imports nothing), so the
// detector's `prCommandKind` (src/shared/pr-block.ts) and the guard's lexer
// (src/guard-mod/pr-lexer.ts) read every form with the same code.
//
// Forms: `gh pr create|merge`, `glab mr create|merge|accept`, `hub pull-request|merge`; a write
// call of `gh api`, `glab api`, `hub api`, `curl`, `wget`, `Invoke-RestMethod`/`irm` and
// `Invoke-WebRequest`/`iwr` to a PR or MR path or with a GraphQL PR mutation; a GitLab push
// option `merge_request.*` (`git push -o`, `git -c push.pushOption=`, `git config
// push.pushOption`); a `gh`/`glab alias set` whose plain value is one of these. A write call
// whose URL, endpoint, method or GraphQL query is computed or comes from a file or stdin is
// `unreadable`; a read (no write method, no body option) is never a PR call.

/** What a PR call does. */
export type PrKind =
  'gh-pr-create' | 'gh-pr-merge' | 'glab-mr-create' | 'glab-mr-merge' | 'auto-merge';

/** A computed word: `any` may become an option, `pos` only a positional; null when literal. */
export type WordWild = 'any' | 'pos' | null;

/**
 * The GraphQL mutations that create or merge a PR or MR or turn on auto-merge. The detector reads
 * the versioned list in rules.json (`prApiMutations`); this copy serves the guard's lexer, which
 * may not load rules.json, and a test keeps the two equal.
 */
export const PR_API_MUTATIONS: readonly string[] = [
  'createPullRequest',
  'mergePullRequest',
  'enablePullRequestAutoMerge',
  'mergeRequestCreate',
  'mergeRequestAccept',
  'mergeRequestSetAutoMerge',
  // Fix round 1 (security N2): the merge queue merges the pull request.
  'enqueuePullRequest',
];

const MUTATION_KINDS: Readonly<Record<string, PrKind>> = {
  createpullrequest: 'gh-pr-create',
  mergepullrequest: 'gh-pr-merge',
  enablepullrequestautomerge: 'auto-merge',
  mergerequestcreate: 'glab-mr-create',
  mergerequestaccept: 'glab-mr-merge',
  mergerequestsetautomerge: 'auto-merge',
  enqueuepullrequest: 'gh-pr-merge',
};

/**
 * The six PR and MR API paths of spec C1, plus GitHub's repository-id routes (fix round 1,
 * security N2), after `normaliseApiPath`. `*` stands for one path segment; after `projects/`
 * it stands for one or more, because a GitLab project path such as `acme%2Facme-app` becomes
 * two segments once `%2F` is decoded.
 */
export const PR_API_PATHS: readonly { pattern: string; kind: PrKind }[] = [
  { pattern: 'repos/*/*/pulls', kind: 'gh-pr-create' },
  { pattern: 'repos/*/*/pulls/*/merge', kind: 'gh-pr-merge' },
  { pattern: 'repos/*/*/pulls/*/auto-merge', kind: 'auto-merge' },
  { pattern: 'projects/*/merge_requests', kind: 'glab-mr-create' },
  { pattern: 'projects/*/merge_requests/*/merge', kind: 'glab-mr-merge' },
  { pattern: 'projects/*/merge_requests/*/merge_when_pipeline_succeeds', kind: 'auto-merge' },
  { pattern: 'repositories/*/pulls', kind: 'gh-pr-create' },
  { pattern: 'repositories/*/pulls/*/merge', kind: 'gh-pr-merge' },
  { pattern: 'repositories/*/pulls/*/auto-merge', kind: 'auto-merge' },
];

/**
 * An API path or URL in the form the patterns compare: a full URL reduced to its path, query and
 * fragment dropped, percent escapes decoded once (`%2F` included), dot segments resolved, leading
 * `/` and an `api/v3` or `api/v4` prefix dropped, `{x}`, `:x` and numbers made `*`, lower case.
 */
export function normaliseApiPath(raw: string): string {
  let text = raw.trim().replace(/^[a-z][a-z0-9+.-]*:\/\/[^/?#]*/i, '');
  text = text.replace(/[?#][\s\S]*$/, '');
  text = text.replace(/%([0-9a-f]{2})/gi, (_m, hex: string) =>
    String.fromCharCode(parseInt(hex, 16)),
  );
  const segments: string[] = [];
  for (const segment of text.split('/')) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') segments.pop();
    else segments.push(segment);
  }
  const first = (segments[0] ?? '').toLowerCase();
  if (first === 'api' && /^v[34]$/i.test(segments[1] ?? '')) segments.splice(0, 2);
  return segments
    .map((s) => (/^\{[^}]*\}$/.test(s) || /^:./.test(s) || /^\d+$/.test(s) ? '*' : s.toLowerCase()))
    .join('/');
}

/** The PR kind of a normalised path; the pattern may start at any segment (a host or prefix). */
function pathKind(path: string): PrKind | null {
  const segs = path.split('/');
  for (const { pattern, kind } of PR_API_PATHS) {
    const p = pattern.split('/');
    for (let start = 0; start < segs.length; start++) {
      if (segs[start] !== p[0]) continue;
      if (p[0] === 'projects') {
        // `projects/<one or more>/merge_requests/...` to the end.
        const rest = p.slice(2);
        const from = segs.length - rest.length;
        if (from < start + 2) continue;
        if (rest.every((q, i) => q === '*' || q === segs[from + i])) return kind;
      } else if (
        segs.length - start === p.length &&
        p.every((q, i) => q === '*' || q === segs[start + i])
      ) {
        return kind;
      }
    }
  }
  return null;
}

function isGraphql(path: string): boolean {
  return path.split('/').pop() === 'graphql';
}

/** The PR kind of a GraphQL query text: `mutation` and one of the mutation names. */
function mutationKind(text: string, mutations: readonly string[]): PrKind | null {
  if (!/\bmutation\b/i.test(text)) return null;
  for (const name of mutations) {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (new RegExp(`\\b${escaped}\\b`, 'i').test(text)) {
      return MUTATION_KINDS[name.toLowerCase()] ?? 'gh-pr-create';
    }
  }
  return null;
}

/** A word with its computed mark. */
export interface Word {
  text: string;
  wild: WordWild;
}

/** What one API call does, read from its words. */
interface ApiRead {
  /** The explicit method, upper case; `?` when computed; null when none is given. */
  method: string | null;
  /** A body option is present (`-f`, `-d`, `-Body`, ...). */
  body: boolean;
  /** `curl -G` / `-I`: the data is a query, the method GET or HEAD. */
  readOnly: boolean;
  /** Body texts that may hold a GraphQL query. */
  queries: { text: string; computed: boolean; fromFile: boolean }[];
  urls: Word[];
  /** The URLs come from a file (`wget -i`). */
  urlFromFile: boolean;
  /** The URL, method and body may come from a file (`curl -K`): always unreadable (B3). */
  optionsFromFile: boolean;
  /** A computed word that may be an option (a write method, a body, a GET switch). */
  unknownOption: boolean;
  /** A config file the line selects can add the method and the body (fix round 2, R1). */
  configFile: boolean;
}

function emptyRead(): ApiRead {
  return {
    method: null,
    body: false,
    readOnly: false,
    queries: [],
    urls: [],
    urlFromFile: false,
    optionsFromFile: false,
    unknownOption: false,
    configFile: false,
  };
}

/** The PR kind of an API call, `unreadable`, or null for a read or another path. */
function apiDecision(read: ApiRead, mutations: readonly string[]): PrKind | 'unreadable' | null {
  // A curl config file can hold the URL, the method and the body (fix round 1, B3).
  if (read.optionsFromFile) return 'unreadable';
  const method = read.method;
  const unsure = method === '?' || read.unknownOption;
  const write =
    method !== null && method !== '?'
      ? method !== 'GET' && method !== 'HEAD'
      : read.body && !read.readOnly;
  if (!write && !unsure && !read.configFile) return null;
  if (read.urlFromFile) return 'unreadable';
  let unreadable = false;
  for (const url of read.urls) {
    if (url.wild !== null) {
      // A computed URL or endpoint of a write call; a computed read passes (B1).
      if (write || method === '?') unreadable = true;
      else if (read.configFile && pathKind(normaliseApiPath(url.text)) !== null) unreadable = true;
      continue;
    }
    const path = normaliseApiPath(url.text);
    if (isGraphql(path)) {
      if (read.queries.some((q) => q.computed || q.fromFile)) {
        unreadable = true;
        continue;
      }
      const kind = read.queries.reduce<PrKind | null>(
        (found, q) => found ?? mutationKind(q.text, mutations),
        null,
      );
      if (kind !== null) {
        if (!write || unsure) unreadable = true;
        else return kind;
      } else if (unsure || read.configFile) unreadable = true;
      continue;
    }
    const kind = pathKind(path);
    if (kind === null) continue;
    if (!write || unsure) unreadable = true;
    else return kind;
  }
  return unreadable ? 'unreadable' : null;
}

/** Splits `--name=value`; short options keep their attached text in `rest`. */
function longValue(word: string): { name: string; value: string | null } {
  const eq = word.indexOf('=');
  return eq === -1
    ? { name: word.toLowerCase(), value: null }
    : { name: word.slice(0, eq).toLowerCase(), value: word.slice(eq + 1) };
}

/**
 * `gh api`, `glab api`, `hub api` options that take a value and do not matter here. Their
 * literal value stays an endpoint candidate, so an option listed here by mistake cannot hide
 * the endpoint (fix round 1, B2). glab: `--output json|ndjson` (docs.gitlab.com/cli/api/).
 */
const CLI_API_VALUES = new Set([
  '-H',
  '--header',
  '-q',
  '--jq',
  '-t',
  '--template',
  '--hostname',
  '-p',
  '--preview',
  '--cache',
  '--output',
  '--placeholder',
]);
/** pflag short options of the api commands that take a value: `-X`, `-f`, `-F`, `-H`, `-q`, `-t`, `-p`. */
const CLI_API_SHORT_VALUES = new Set([...'XfFHqtp'.split('')]);

/**
 * `gh api`, `glab api`, `hub api`: the words after `api`. Options are case-sensitive.
 * Every positional and every computed word is an endpoint candidate (fix round 1, B1 and B2):
 * an unknown option is read as a switch, so it can only turn its value into an extra
 * candidate, never hide the endpoint. Short options bundle the pflag way (`-iX POST`).
 */
function readCliApi(words: readonly Word[]): ApiRead {
  const read = emptyRead();
  const field = (typed: boolean, value: Word): void => {
    read.body = true;
    const eq = value.text.indexOf('=');
    const key = eq === -1 ? '' : value.text.slice(0, eq).toLowerCase();
    const text = eq === -1 ? '' : value.text.slice(eq + 1);
    if (value.wild !== null && (eq === -1 || key.includes('$'))) {
      // A computed field may be the query.
      read.queries.push({ text: '', computed: true, fromFile: false });
    } else if (key === 'query') {
      // `-F query=@file` reads a file (`@-` stdin); `-f` sends the text as it is.
      read.queries.push({
        text,
        computed: value.wild !== null,
        fromFile: typed && text.startsWith('@'),
      });
    }
  };
  for (let i = 0; i < words.length; i++) {
    const w = words[i] as Word;
    if (w.wild === 'any') {
      read.unknownOption = true;
      read.urls.push(w);
      continue;
    }
    if (w.wild !== null || !w.text.startsWith('-') || w.text === '-') {
      read.urls.push(w);
      continue;
    }
    const takeNext = (): Word | null => {
      const n = words[i + 1];
      if (n === undefined) return null;
      i++;
      return n;
    };
    const handle = (name: string, attached: string | null): void => {
      const get = (): Word | null =>
        attached !== null ? { text: attached, wild: null } : takeNext();
      if (name === '-X' || name === '--method') {
        const v = get();
        if (v !== null) read.method = v.wild !== null ? '?' : v.text.toUpperCase();
      } else if (name === '-f' || name === '--raw-field') {
        const v = get();
        if (v !== null) field(false, v);
      } else if (name === '-F' || name === '--field' || name === '--form') {
        // glab `--form` sends a multipart body, so the default method becomes POST.
        const v = get();
        if (v !== null) field(true, v);
      } else if (name === '--input') {
        get();
        read.body = true;
        read.queries.push({ text: '', computed: false, fromFile: true });
      } else if (CLI_API_VALUES.has(name)) {
        const v = get();
        if (v !== null && v.wild === null) read.urls.push(v);
      }
    };
    if (w.text.startsWith('--')) {
      const { name, value } = longValue(w.text);
      handle(name, value);
      continue;
    }
    // A pflag short bundle (`-iX POST`, `-iXPOST`): a value option takes the rest or the next word.
    for (let j = 1; j < w.text.length; j++) {
      const letter = w.text.charAt(j);
      const rest = w.text.slice(j + 1);
      if (CLI_API_SHORT_VALUES.has(letter)) {
        handle(`-${letter}`, rest === '' ? null : rest);
        break;
      }
      handle(`-${letter}`, null);
    }
  }
  return read;
}

const CURL_METHOD = new Set(['-X', '--request']);
const CURL_BODY = new Set([
  '-d',
  '--data',
  '--data-raw',
  '--data-binary',
  '--data-ascii',
  '--data-urlencode',
  '--json',
  '-F',
  '--form',
  '--form-string',
  '-T',
  '--upload-file',
]);
/** Short curl options that take a value; the rest of a short group is that value. */
const CURL_SHORT_VALUES = new Set([...'XdFTHouAebcwmxUrECyYzQKPDt'.split('')]);
const CURL_LONG_VALUES = new Set([
  '--header',
  '--output',
  '--user',
  '--user-agent',
  '--referer',
  '--cookie',
  '--cookie-jar',
  '--write-out',
  '--max-time',
  '--connect-timeout',
  '--proxy',
  '--proxy-user',
  '--range',
  '--cert',
  '--key',
  '--cacert',
  '--capath',
  '--continue-at',
  '--retry',
  '--retry-delay',
  '--retry-max-time',
  '--speed-limit',
  '--speed-time',
  '--limit-rate',
  '--resolve',
  '--connect-to',
  '--interface',
  '--dns-servers',
  '--time-cond',
  '--max-filesize',
  '--max-redirs',
  '--quote',
  '--oauth2-bearer',
  '--aws-sigv4',
  '--url-query',
  '--variable',
  '--trace',
  '--trace-ascii',
  '--stderr',
  '--netrc-file',
  '--local-port',
  '--cert-type',
  '--key-type',
  '--pass',
  '--ciphers',
  '--unix-socket',
  '--abstract-unix-socket',
  '--proxy-header',
  '--socks4',
  '--socks4a',
  '--socks5',
  '--socks5-hostname',
  '--preproxy',
  '--noproxy',
  '--output-dir',
  '--doh-url',
  '--alt-svc',
  '--hsts',
  '--etag-save',
  '--etag-compare',
  '--ftp-port',
  '--tls-max',
  '--pinnedpubkey',
  '--proto',
  '--proto-redir',
  '--proto-default',
  '--login-options',
  '--create-file-mode',
  '--expect100-timeout',
  '--happy-eyeballs-timeout-ms',
  '--keepalive-time',
  '--rate',
  '--retry-all-errors-count',
  '--parallel-max',
]);

/** True when a curl body option reads its text from a file or stdin. */
function curlFromFile(name: string, text: string): boolean {
  if (name === '-T' || name === '--upload-file') return true;
  if (name === '-F' || name === '--form') return /=[@<]/.test(text);
  if (name === '--form-string' || name === '--data-raw') return false;
  // `--data-urlencode name@file` too.
  if (name === '--data-urlencode') return /^[^=]*@/.test(text);
  return text.startsWith('@');
}

function curlBody(name: string, value: Word, read: ApiRead): void {
  read.body = true;
  read.queries.push({
    text: value.text,
    computed: value.wild !== null,
    fromFile: value.wild === null && curlFromFile(name, value.text),
  });
}

/** An IPv6 host: its brackets are not a curl glob. */
const IPV6_HOST = /^(?:[a-z][a-z0-9+.-]*:\/\/)?(?:[^/@]*@)?\[[0-9a-f:.%]+\]/i;

/**
 * True when curl would expand `{a,b}` or `[1-3]` in the URL into a path the text does not show
 * (fix round 2, R3). A URL that names a PR path as written keeps its kind; a glob that starts in
 * the query or fragment cannot change the path.
 */
function hidesPathInGlob(url: Word): boolean {
  return (
    url.wild === null &&
    /^[^?#]*[{[]/.test(url.text.replace(IPV6_HOST, '')) &&
    pathKind(normaliseApiPath(url.text)) === null
  );
}

/** `curl`: method, body, URLs (positionals, `--url`, `--request-target`). */
function readCurl(words: readonly Word[]): ApiRead {
  const read = emptyRead();
  /** The words given as URLs, not the option values that are only URL candidates. */
  const given = new Set<Word>();
  const addUrl = (url: Word): void => {
    read.urls.push(url);
    given.add(url);
  };
  // `-g` counts for its own transfer only, so with `--next` it does not clear the others.
  const glob = { off: false, next: false };
  for (let i = 0; i < words.length; i++) {
    const w = words[i] as Word;
    if (w.wild === 'any') {
      // A computed word may be an option or the URL (fix round 1, B1).
      read.unknownOption = true;
      read.urls.push(w);
      continue;
    }
    if (w.wild !== null || !w.text.startsWith('-') || w.text === '-') {
      addUrl(w);
      continue;
    }
    const takeNext = (): Word | null => {
      const n = words[i + 1];
      if (n === undefined) return null;
      i++;
      return n;
    };
    const handle = (option: string, attached: string | null): void => {
      // `--expand-<option>`: curl fills `{{NAME}}` from its variables, which come from the
      // environment or a file, so the value is computed (fix round 2, R2).
      const expanded = option.startsWith('--expand-');
      const name = expanded ? `--${option.slice('--expand-'.length)}` : option;
      const get = (): Word | null => {
        const v = attached !== null ? { text: attached, wild: null } : takeNext();
        return v !== null && expanded && v.wild === null ? { text: v.text, wild: 'pos' } : v;
      };
      if (CURL_METHOD.has(name)) {
        const v = get();
        if (v !== null) read.method = v.wild !== null ? '?' : v.text.toUpperCase();
      } else if (CURL_BODY.has(name)) {
        const v = get();
        if (v !== null) curlBody(name, v, read);
      } else if (name === '-G' || name === '--get') read.readOnly = true;
      else if (name === '-I' || name === '--head') read.method ??= 'HEAD';
      else if (name === '-g' || name === '--globoff') glob.off = true;
      else if (name === '--no-globoff') glob.off = false;
      else if (name === '-:' || name === '--next') glob.next = true;
      else if (name === '--url' || name === '--request-target') {
        const v = get();
        if (v !== null) addUrl(v);
      } else if (name === '-K' || name === '--config') {
        get();
        read.optionsFromFile = true;
      } else if (
        CURL_LONG_VALUES.has(name) ||
        (name.length === 2 && CURL_SHORT_VALUES.has(name.charAt(1)))
      ) {
        // A literal value stays a URL candidate: a wrong table entry cannot hide the URL.
        const v = get();
        if (v !== null && v.wild === null) read.urls.push(v);
      } else if (expanded) {
        get();
        read.unknownOption = true;
      }
    };
    if (w.text.startsWith('--')) {
      const { name, value } = longValue(w.text);
      handle(name, value);
      continue;
    }
    // A short group (`-sSL`, `-sXPOST`, `-sX POST`): a value option ends the group.
    for (let j = 1; j < w.text.length; j++) {
      const flag = `-${w.text.charAt(j)}`;
      const rest = w.text.slice(j + 1);
      if (CURL_SHORT_VALUES.has(w.text.charAt(j))) {
        handle(flag, rest === '' ? null : rest);
        break;
      }
      handle(flag, null);
    }
  }
  if (!glob.off || glob.next) {
    read.urls = read.urls.map((u) =>
      given.has(u) && hidesPathInGlob(u) ? { text: u.text, wild: 'pos' } : u,
    );
  }
  return read;
}

/** `-e` and `-i` included: `readWget` gives them their own meaning. */
const WGET_SHORT_VALUES = new Set([...'OoaPUtTwQleBDARi'.split('')]);
const WGET_LONG_VALUES = new Set([
  '--output-document',
  '--output-file',
  '--append-output',
  '--directory-prefix',
  '--header',
  '--user-agent',
  '--user',
  '--password',
  '--http-user',
  '--http-password',
  '--tries',
  '--timeout',
  '--wait',
  '--quota',
  '--level',
  '--base',
  '--referer',
  '--load-cookies',
  '--save-cookies',
  '--ca-certificate',
  '--certificate',
  '--private-key',
  '--domains',
  '--exclude-domains',
  '--accept',
  '--reject',
  '--limit-rate',
  '--bind-address',
  '--proxy-user',
  '--proxy-password',
]);

/** `wget`: `--method`, `--post-data`, `--body-data` and their file forms, URLs. */
function readWget(words: readonly Word[]): ApiRead {
  const read = emptyRead();
  for (let i = 0; i < words.length; i++) {
    const w = words[i] as Word;
    if (w.wild === 'any') {
      // A computed word may be an option or the URL (fix round 1, B1).
      read.unknownOption = true;
      read.urls.push(w);
      continue;
    }
    if (w.wild !== null || !w.text.startsWith('-') || w.text === '-') {
      read.urls.push(w);
      continue;
    }
    const handle = (name: string, attached: string | null): void => {
      const get = (): Word | null => {
        if (attached !== null) return { text: attached, wild: null };
        const n = words[i + 1];
        if (n === undefined) return null;
        i++;
        return n;
      };
      if (name === '--method') {
        const v = get();
        if (v !== null) read.method = v.wild !== null ? '?' : v.text.toUpperCase();
      } else if (name === '--post-data' || name === '--body-data') {
        const v = get();
        if (v !== null) {
          read.body = true;
          if (name === '--post-data') read.method ??= 'POST';
          read.queries.push({ text: v.text, computed: v.wild !== null, fromFile: false });
        }
      } else if (name === '--post-file' || name === '--body-file') {
        get();
        read.body = true;
        if (name === '--post-file') read.method ??= 'POST';
        read.queries.push({ text: '', computed: false, fromFile: true });
      } else if (name === '-i' || name === '--input-file') {
        get();
        read.urlFromFile = true;
      } else if (name === '--config' || name === '-e' || name === '--execute') {
        // A wgetrc, or one of its commands, can set the method and the body (fix round 2, R1).
        get();
        read.configFile = true;
      } else if (
        WGET_LONG_VALUES.has(name) ||
        (name.length === 2 && WGET_SHORT_VALUES.has(name.charAt(1)))
      ) {
        const v = get();
        if (v !== null && v.wild === null) read.urls.push(v);
      }
    };
    if (w.text.startsWith('--')) {
      const { name, value } = longValue(w.text);
      handle(name, value);
      continue;
    }
    // A short group (`-qi urls.txt`, fix round 2, code N4); `-nv`, `-nc` and the like are one
    // option of two letters.
    for (let j = 1; j < w.text.length; j++) {
      const letter = w.text.charAt(j);
      if (letter === 'n') {
        j++;
        continue;
      }
      const rest = w.text.slice(j + 1);
      if (WGET_SHORT_VALUES.has(letter)) {
        handle(`-${letter}`, rest === '' ? null : rest);
        break;
      }
      handle(`-${letter}`, null);
    }
  }
  return read;
}

/** Invoke-RestMethod and Invoke-WebRequest switches: they take no value. */
const PS_SWITCHES = [
  'usebasicparsing',
  'skipcertificatecheck',
  'passthru',
  'disablekeepalive',
  'allowunencryptedauthentication',
  'resume',
  'skipheadervalidation',
  'skiphttperrorcheck',
  'noproxy',
  'allowinsecureredirect',
  'preserveauthorizationonredirect',
  'usedefaultcredentials',
  'proxyusedefaultcredentials',
  'followrellink',
  'preservehttpmethodonredirect',
  // Common parameters that are switches (fix round 1, B2).
  'verbose',
  'debug',
];

/** True when `given` (lower case, no dash) names the parameter: PowerShell takes prefixes. */
function psParam(given: string, name: string, min: number): boolean {
  return given.length >= min && name.startsWith(given);
}

/** Invoke-RestMethod / Invoke-WebRequest: `-Method`, `-CustomMethod`, `-Body`, `-InFile`, `-Form`, `-Uri`. */
function readPowerShell(words: readonly Word[]): ApiRead {
  const read = emptyRead();
  for (let i = 0; i < words.length; i++) {
    const w = words[i] as Word;
    if (w.wild === 'any') {
      // A computed word may be an option or the URL (fix round 1, B1).
      read.unknownOption = true;
      read.urls.push(w);
      continue;
    }
    if (w.wild !== null || !w.text.startsWith('-') || w.text === '-') {
      read.urls.push(w);
      continue;
    }
    const colon = w.text.indexOf(':');
    const given = (colon === -1 ? w.text.slice(1) : w.text.slice(1, colon)).toLowerCase();
    const attached = colon === -1 ? null : w.text.slice(colon + 1);
    const isSwitch = given.length >= 3 && PS_SWITCHES.some((s) => s.startsWith(given));
    const get = (): Word | null => {
      if (attached !== null) return { text: attached, wild: null };
      const n = words[i + 1];
      if (n === undefined || (n.wild === null && n.text.startsWith('-') && n.text !== '-')) {
        return null;
      }
      i++;
      return n;
    };
    if (psParam(given, 'method', 2) || psParam(given, 'custommethod', 2)) {
      const v = get();
      if (v !== null) {
        const m = v.wild !== null ? '?' : v.text.toUpperCase();
        read.method = m === 'DEFAULT' ? 'GET' : m;
      }
    } else if (psParam(given, 'body', 1)) {
      const v = get();
      read.body = true;
      if (v !== null)
        read.queries.push({ text: v.text, computed: v.wild !== null, fromFile: false });
    } else if (psParam(given, 'infile', 2)) {
      get();
      read.body = true;
      read.queries.push({ text: '', computed: false, fromFile: true });
    } else if (psParam(given, 'form', 3)) {
      get();
      read.body = true;
    } else if (psParam(given, 'uri', 2)) {
      const v = get();
      if (v !== null) read.urls.push(v);
    } else if (!isSwitch) {
      // An unknown parameter: its literal value stays a URL candidate (fix round 1, B2).
      const v = get();
      if (v !== null && v.wild === null) read.urls.push(v);
    }
  }
  return read;
}

const FETCHERS: Readonly<Record<string, (words: readonly Word[]) => ApiRead>> = {
  curl: readCurl,
  wget: readWget,
  'invoke-restmethod': readPowerShell,
  irm: readPowerShell,
  'invoke-webrequest': readPowerShell,
  iwr: readPowerShell,
};

/**
 * The environment names that select the config file of `curl` (`.curlrc`) or `wget` (wgetrc),
 * set in the command itself: `NAME=`, `export NAME=`, `$env:NAME =` (fix round 2, R1). Not
 * right after `?`, where it is a URL parameter.
 */
const FETCHER_CONFIG_ENV =
  /(?<!\?)\b(CURL_HOME|XDG_CONFIG_HOME|HOME|USERPROFILE|APPDATA|WGETRC|SYSTEM_WGETRC)\s*\+?=/i;

/** True when `text` sets where `curl` or `wget` finds its config file. */
export function setsFetcherConfig(text: string): boolean {
  return FETCHER_CONFIG_ENV.test(text);
}

/** `curl -q` or `--disable` as the first word: curl reads no config file. */
function readsNoConfig(program: string, words: readonly Word[]): boolean {
  const first = words[0];
  return (
    program === 'curl' &&
    first !== undefined &&
    first.wild === null &&
    (first.text === '-q' || first.text === '--disable')
  );
}

/** The programs `wordsKind` reads. */
export const PR_PROGRAMS: ReadonlySet<string> = new Set([
  'gh',
  'glab',
  'hub',
  'git',
  ...Object.keys(FETCHERS),
]);

/** gh and glab options that take a separate value. */
const CLI_VALUE_FLAGS = new Set(['-r', '--repo', '--hostname']);

/** Splits an alias value into words the way gh does (quotes, backslash escapes). */
export function splitWords(value: string): string[] {
  const words: string[] = [];
  let word: string | null = null;
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < value.length; i++) {
    const ch = value.charAt(i);
    if (quote !== null) {
      if (ch === quote) quote = null;
      else if (ch === '\\' && quote === '"' && i + 1 < value.length)
        word = (word ?? '') + value.charAt(++i);
      else word = (word ?? '') + ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      word ??= '';
    } else if (ch === '\\' && i + 1 < value.length) {
      word = (word ?? '') + value.charAt(++i);
    } else if (/\s/.test(ch)) {
      if (word !== null) words.push(word);
      word = null;
    } else {
      word = (word ?? '') + ch;
    }
  }
  if (word !== null) words.push(word);
  return words;
}

/**
 * The value of `gh|glab alias set <name> <value>`; null for another call; `value: null` when
 * the value is computed or read from stdin (`-`, fix round 1).
 */
export function aliasSetValue(
  words: readonly Word[],
): { name: string; value: string | null; shell: boolean } | null {
  const positional: Word[] = [];
  let shell = false;
  for (const w of words) {
    if (w.wild === null && (w.text === '-s' || w.text === '--shell')) shell = true;
    else if (w.wild !== null || !w.text.startsWith('-')) positional.push(w);
  }
  const [alias, set, name, value] = positional;
  if (alias?.text.toLowerCase() !== 'alias' || alias.wild !== null) return null;
  if (set?.text.toLowerCase() !== 'set' || set.wild !== null) return null;
  if (name === undefined || name.wild !== null) return null;
  // `gh alias set <name>` with no value, or `-`, reads the value from stdin.
  if (value === undefined || value.wild !== null || value.text === '-') {
    return { name: name.text.toLowerCase(), value: null, shell };
  }
  return {
    name: name.text.toLowerCase(),
    value: value.text.replace(/^!/, ''),
    shell: shell || value.text.startsWith('!'),
  };
}

/** How computed a word of an alias value looks: `$x` may stand for options. */
function aliasWordWild(word: string): WordWild {
  if (word.startsWith('$')) return 'any';
  return /\$|`/.test(word) ? 'pos' : null;
}

/**
 * The PR kind of a shell alias text (spec C1, fix round 1 spec N2): the text is split into
 * simple commands at unquoted `;`, `&`, `|` and new lines, and each command's program and
 * words are checked like a call. An approximation of `sh`, enough for the literal forms.
 */
function shellTextKind(
  text: string,
  mutations: readonly string[],
  depth: number,
): PrKind | 'unreadable' | null {
  let unreadable = false;
  for (const segment of splitShellSegments(text)) {
    const words = splitWords(segment);
    while (words.length > 0 && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0] ?? '')) words.shift();
    const [first, ...rest] = words;
    if (first === undefined) continue;
    const program = (first.split(/[\\/]/).pop() ?? '')
      .toLowerCase()
      .replace(/\.(exe|cmd|bat)$/, '');
    const kind = wordsKind(
      program,
      rest.map((w) => ({ text: w, wild: aliasWordWild(w) })),
      mutations,
      depth + 1,
    );
    if (kind === 'unreadable') unreadable = true;
    else if (kind !== null) return kind;
  }
  return unreadable ? 'unreadable' : null;
}

/** Splits a shell text at unquoted `;`, `&`, `|` and new lines. */
function splitShellSegments(text: string): string[] {
  const out: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charAt(i);
    if (quote !== null) {
      if (ch === quote) quote = null;
      current += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
    } else if (ch === ';' || ch === '&' || ch === '|' || ch === '\n' || ch === '\r') {
      out.push(current);
      current = '';
    } else {
      current += ch;
    }
  }
  out.push(current);
  return out.filter((s) => s.trim() !== '');
}

const CLI_GROUPS: Readonly<Record<string, { group: string; create: PrKind; merge: PrKind }>> = {
  gh: { group: 'pr', create: 'gh-pr-create', merge: 'gh-pr-merge' },
  glab: { group: 'mr', create: 'glab-mr-create', merge: 'glab-mr-merge' },
};

/** gh and glab: `pr|mr create|merge`, `api`, `alias set`. */
function cliKind(
  program: 'gh' | 'glab',
  words: readonly Word[],
  mutations: readonly string[],
  depth: number,
): PrKind | 'unreadable' | null {
  const tool = CLI_GROUPS[program] as { group: string; create: PrKind; merge: PrKind };
  const found: { word: string; wild: boolean; index: number }[] = [];
  for (let i = 0; i < words.length && found.length < 2; i++) {
    const w = words[i] as Word;
    if (w.wild === 'any') return 'unreadable';
    if (w.wild === null && w.text.startsWith('-')) {
      if (CLI_VALUE_FLAGS.has(w.text.toLowerCase())) i++;
      continue;
    }
    found.push({ word: w.text.toLowerCase(), wild: w.wild !== null, index: i });
    // `api` and `alias` read the rest of the words themselves (`gh api $EP` is a read).
    if (found.length === 1 && w.wild === null && /^(api|alias)$/i.test(w.text)) break;
  }
  const [group, action] = found;
  if (group === undefined) return null;
  if (group.wild) return 'unreadable';
  if (group.word === 'api') return apiDecision(readCliApi(words.slice(group.index + 1)), mutations);
  if (group.word === 'alias') {
    // Spec C1: `alias set` whose value is a C1 form is blocked when the value is literal and
    // held when it is computed (fix round 1, spec N2: shell aliases too).
    const set = aliasSetValue(words);
    if (set === null || depth > 1) return null;
    if (set.value === null) return 'unreadable';
    if (set.shell) return shellTextKind(set.value, mutations, depth);
    const inner = splitWords(set.value).map((text) => ({ text, wild: aliasWordWild(text) }));
    return wordsKind(program, inner, mutations, depth + 1);
  }
  if (group.word !== tool.group || action === undefined) return null;
  if (action.wild) return 'unreadable';
  if (action.word === 'create' || action.word === 'new') return tool.create;
  // `glab mr accept` is an alias of `glab mr merge`.
  if (action.word === 'merge' || (program === 'glab' && action.word === 'accept')) {
    return tool.merge;
  }
  return null;
}

/** hub, GitHub's older CLI: `pull-request`, `merge`, `api`. */
function hubKind(
  words: readonly Word[],
  mutations: readonly string[],
): PrKind | 'unreadable' | null {
  let at = 0;
  while (at < words.length) {
    const w = words[at] as Word;
    if (w.wild !== null || !w.text.startsWith('-')) break;
    // `hub -C ../acme-web pull-request`: git's global options take a value (fix round 1, N2).
    at += GIT_GLOBAL_VALUES.has(w.text) ? 2 : 1;
  }
  const first = words[at];
  if (first === undefined) return null;
  if (first.wild !== null) return 'unreadable';
  const sub = first.text.toLowerCase();
  if (sub === 'pull-request') return 'gh-pr-create';
  if (sub === 'merge') return 'gh-pr-merge';
  if (sub === 'api') return apiDecision(readCliApi(words.slice(at + 1)), mutations);
  return null;
}

/** Git's global options that take a value as the next word. */
const GIT_GLOBAL_VALUES = new Set([
  '-C',
  '-c',
  '--git-dir',
  '--work-tree',
  '--namespace',
  '--config-env',
  '--super-prefix',
]);

/** The PR kind of a GitLab push option value (`merge_request.*`); null for another option. */
export function pushOptionKind(value: string): PrKind | null {
  const v = value.toLowerCase();
  if (!v.startsWith('merge_request.')) return null;
  return /merge_when_pipeline_succeeds|auto_merge/.test(v) ? 'auto-merge' : 'glab-mr-create';
}

/** `git config` options that take the next word as their value. */
const CONFIG_VALUES = new Set(['-f', '--file', '--blob', '--type', '--default', '--comment']);
/** `git config` modes that do not set a value. */
const CONFIG_NO_SET =
  /^--(unset|unset-all|get|get-all|get-regexp|get-urlmatch|list|edit|remove-section|rename-section)$|^-[le]$/;

/** `include.path` or `includeIf.*` for one git call: its config comes from a file not read here. */
const INCLUDE_KEY = /^include(\.path$|if\.)/;

/**
 * git: `push -o merge_request.*` (`--push-option`), `-c push.pushOption=merge_request.*` before
 * `push`, and `config [set] push.pushOption merge_request.*`.
 */
function gitKind(words: readonly Word[]): PrKind | 'unreadable' | null {
  let i = 0;
  let unreadable = false;
  let inline: PrKind | null = null;
  while (i < words.length) {
    const w = words[i] as Word;
    if (w.wild !== null || !w.text.startsWith('-')) break;
    if (w.text.toLowerCase().startsWith('--config-env=')) {
      // `--config-env=push.pushOption=VAR`: the value comes from the environment (fix round 1, B4).
      const key = w.text.slice('--config-env='.length).split('=')[0]?.toLowerCase() ?? '';
      if (key === 'push.pushoption' || INCLUDE_KEY.test(key)) unreadable = true;
    } else if (w.text === '-c' || w.text === '--config-env') {
      const v = words[i + 1];
      if (v !== undefined) {
        const eq = v.text.indexOf('=');
        const key = (eq === -1 ? v.text : v.text.slice(0, eq)).toLowerCase();
        if (INCLUDE_KEY.test(key)) unreadable = true;
        else if (v.wild !== null && (eq === -1 || /^\$/.test(v.text))) unreadable = true;
        else if (key === 'push.pushoption') {
          if (w.text === '--config-env' || v.wild !== null) unreadable = true;
          else inline ??= pushOptionKind(v.text.slice(eq + 1));
        }
      }
    }
    i += GIT_GLOBAL_VALUES.has(w.text) ? 2 : 1;
  }
  const sub = words[i];
  if (sub === undefined || sub.wild !== null) return null;
  const rest = words.slice(i + 1);
  const name = sub.text.toLowerCase();
  // `git pull-request` under `alias git=hub` (fix round 1, security N2).
  if (name === 'pull-request') return 'gh-pr-create';
  if (name === 'push') {
    if (inline !== null) return inline;
    for (let j = 0; j < rest.length; j++) {
      const w = rest[j] as Word;
      if (w.wild !== null) continue;
      if (w.text === '--') break;
      let value: Word | undefined;
      if (w.text === '-o' || w.text === '--push-option') value = rest[++j];
      else if (w.text.startsWith('--push-option=')) {
        value = { text: w.text.slice('--push-option='.length), wild: null };
      } else if (/^-[a-zA-Z0-9]*o/.test(w.text) && !w.text.startsWith('--')) {
        // A short bundle (`-uo X`, `-uoX`): `-o` takes the rest of the bundle or the next
        // word; git push's other short options take no value (fix round 1, B4).
        const after = w.text.slice(w.text.indexOf('o') + 1);
        value = after === '' ? rest[++j] : { text: after, wild: null };
      }
      if (value === undefined) continue;
      if (value.wild !== null) unreadable = true;
      else {
        const kind = pushOptionKind(value.text);
        if (kind !== null) return kind;
      }
    }
    return unreadable ? 'unreadable' : null;
  }
  if (name !== 'config') return null;
  const positional: Word[] = [];
  for (let j = 0; j < rest.length; j++) {
    const w = rest[j] as Word;
    if (w.wild === null && CONFIG_VALUES.has(w.text)) {
      j++;
      continue;
    }
    if (w.wild === null && w.text.startsWith('-')) {
      if (CONFIG_NO_SET.test(w.text)) return null;
      continue;
    }
    positional.push(w);
  }
  if (positional[0]?.text === 'set' && positional[0].wild === null) positional.shift();
  const [key, value] = positional;
  if (key === undefined || value === undefined || key.wild !== null) return null;
  if (key.text.toLowerCase() !== 'push.pushoption') return null;
  if (value.wild !== null) return 'unreadable';
  return pushOptionKind(value.text);
}

/**
 * The PR kind of one program call's words; `unreadable` when a computed word or a file or
 * stdin stands where the decision needs text; null otherwise. `program` is lower case without
 * folder or extension; `args` and `wild` are parallel. `configSet`: the command sets where curl
 * or wget finds its config file (`setsFetcherConfig`); it only turns a pass into `unreadable`.
 */
export function wordsKind(
  program: string,
  words: readonly Word[],
  mutations: readonly string[] = PR_API_MUTATIONS,
  depth = 0,
  configSet = false,
): PrKind | 'unreadable' | null {
  if (program === 'gh' || program === 'glab') return cliKind(program, words, mutations, depth);
  if (program === 'hub') return hubKind(words, mutations);
  if (program === 'git') return gitKind(words);
  const fetcher = FETCHERS[program];
  if (fetcher === undefined) return null;
  const read = fetcher(words);
  if (configSet && (program === 'curl' || program === 'wget') && !readsNoConfig(program, words)) {
    read.configFile = true;
  }
  return apiDecision(read, mutations);
}

/**
 * The PR kind of a provider API call only: `gh api`, `glab api`, `hub api`, `curl`, `wget`,
 * `Invoke-RestMethod`/`irm`, `Invoke-WebRequest`/`iwr`; null for any other call.
 */
export function apiWordsKind(
  program: string,
  words: readonly Word[],
  mutations: readonly string[] = PR_API_MUTATIONS,
): PrKind | 'unreadable' | null {
  const fetcher = FETCHERS[program];
  if (fetcher !== undefined) return apiDecision(fetcher(words), mutations);
  if (program !== 'gh' && program !== 'glab' && program !== 'hub') return null;
  let at = -1;
  for (let i = 0; i < words.length; i++) {
    const w = words[i] as Word;
    if (w.wild === null && w.text.startsWith('-')) {
      if (CLI_VALUE_FLAGS.has(w.text.toLowerCase())) i++;
      continue;
    }
    at = i;
    break;
  }
  const first = words[at];
  if (first === undefined || first.wild !== null || first.text.toLowerCase() !== 'api') return null;
  return apiDecision(readCliApi(words.slice(at + 1)), mutations);
}

/** `wordsKind` over parallel `args` and `wild` lists. */
export function prWordsKind(
  program: string,
  args: readonly string[],
  wild: readonly WordWild[],
  mutations: readonly string[] = PR_API_MUTATIONS,
  configSet = false,
): PrKind | 'unreadable' | null {
  return wordsKind(
    program,
    args.map((text, i) => ({ text, wild: wild[i] ?? null })),
    mutations,
    0,
    configSet,
  );
}
