import { z } from 'zod'
import { installPopStateGuardDispatcher } from '@open-mercato/ui/backend/unsavedNavigationGuard'

// Runs in the browser before any app code. The production CSP has no 'unsafe-eval', so zod's
// one-time `new Function("")` probe is blocked; zod swallows the error and falls back to the
// interpreted parser, but the browser still reports a script-src violation on every page.
// `jitless` skips the probe and selects that same interpreted path up front.
z.config({ jitless: true })

// Install the shared popstate guard dispatcher before Next.js AppRouter mounts its own
// `window` popstate listener so dirty CrudForm guards intercept Back/Forward first.
installPopStateGuardDispatcher()
