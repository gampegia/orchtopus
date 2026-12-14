// The dangerous-command detector (spec 3): one entry for the app, the hook helper and the guard
// fallback. Node-only (it reads files and runs git through the injected DetectorGit).
export { analyze, createClassify } from './analyze';
export { composeParkReason } from './reasons';
export { activeRules, loadRules, projectRulesOf, type Refusal } from './project-rules';
export { parseRuleFile, SHIPPED_RULES } from './rules-schema';
export { readCommand, DEFAULT_READER_SETTINGS, type UnreadableReason } from './read';
export { createParserHost } from './parser-host';
export { describePath, toWindowsPath } from './paths';
export { findHiddenChars } from './find-hidden';
export type * from './types';
