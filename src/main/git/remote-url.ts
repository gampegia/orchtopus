// Removes credentials from Git remote URLs before they are stored, logged or shown (Review
// Focus 4). The helpers live in the one redaction module, src/shared/redact.ts; this file keeps
// the name settings.ts and repo-info.ts import.
export { stripCredentials } from '../../shared/redact';
