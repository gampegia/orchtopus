# SO_EXCLUSIVEADDRUSE on the API port

Written by `src/main/api/exclusive-bind.test.ts` on 2026-12-01.

- Node: 24.20.0
- Electron (installed package): 45.5.0
- Test: the API server listens on 127.0.0.1 (port 0); a PowerShell socket sets SO_REUSEADDR and binds the same address and port.
- Outcome: the bind was refused (ERROR AccessDenied)

hello check and signed decisions make a taken port harmless (spec 5.1)
