---
spec: .ai/specs/2026-07-08-documents-collaborative-editor.md
---

## Keep restored Documents versions intact on reconnect

No database migration or new environment variables are required.

1. Deploy the application that serves the Documents collaboration token route first. Keep the WebSocket URL query string intact through proxies. Restart all Documents collaboration sidecars with the matching build before relying on restore protection.
2. Ask editors to save or download pending text before refreshing older tabs. Custom clients must use the URL returned by the token route and keep its `collaborationGeneration` with that local Y.Doc across reconnects. A missing generation is treated as 1.
3. If the sidecar signals a content reset, keep any unsent work for manual recovery and rejoin with a fresh document and URL. Reusing the old document with a new generation can undo a restore.

The editor offers plain-text recovery for unsent changes. It never automatically inserts that copy into a restored version. Browser tab storage can be unavailable or full, so download unsent text before closing the tab.
