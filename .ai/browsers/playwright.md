# Browser provider: playwright

This is the compatibility provider for repositories that use Playwright for
agent-driven browser exploration and evidence capture.

## Operations

### ensure-installed

If the repository already has `@playwright/test` or a `playwright.config.*`, use
its package runner and config. Otherwise install Playwright as a development
dependency with the package manager selected by the repository's lockfile, then
run its browser installer for Chromium with OS dependencies. On Linux, retry the
dependency install only when root or passwordless elevation is already
available; do not ask the operator to perform the install.

Write a minimal shared config at `<paths.qa>/playwright.config.ts` when the repo
has none. It reads `process.env.BASE_URL`; timeouts and retries live in that
shared config.

Output:

```text
BROWSER_PROVIDER=playwright
BROWSER_INSTALLED=0|1
BROWSER_COMMAND=<repository package-runner command>
BROWSER_VERSION=<version or unknown>
BROWSER_NOTES=<empty or concrete blocker>
```

### doctor

Run the repository package runner's Playwright version command, then launch a
one-page Chromium smoke test against a local `data:` URL. Return non-zero when
the browser cannot launch.

### open

Use Playwright's configured Chromium project and a throwaway spec outside the
repository's discovered test directories. Navigate to the validated `BASE_URL`.

Attach the repository's error log to every browser context before the first
navigation. It needs `$ARTIFACTS_DIR/plan.json` and appends to
`$ARTIFACTS_DIR/network.jsonl`, so errors from earlier runs stay visible:

```js
import { attachNetworkLog } from '<repository root>/.ai/qa/harness/network-log.mjs'

const log = attachNetworkLog(context, { artifactsDir: process.env.ARTIFACTS_DIR, baseUrl: process.env.BASE_URL })
log.step(1)
await log.qaApi('/api/customers/people', { method: 'POST', data: { firstName: 'Ada', lastName: 'QA' } })
```

Use `log.qaApi()` for direct API calls, because the browser listeners do not see
them. The log keeps method, route, status, the error message, the paths your
script opened with `page.goto()` and the first success of a request that failed
earlier in the same step, never request bodies or query strings.

Use one context per user. Never call `context.clearCookies()` while an app page
is open: its background requests then fail with 401s that your script caused.

A production build sets the `auth_token` cookie as `Secure`, so `qaApi()` over
plain HTTP gets a 401 even after a UI sign-in. Read the cookie from
`context.cookies()` with no URL argument (a plain-HTTP URL filters `Secure`
cookies out) and send it as `headers: { Authorization: 'Bearer <token>' }`.
Never print or store the token.

`POST /api/auth/login` takes a form body (`form: { email, password }` in
`qaApi()`), not JSON.

Stop the run when a step fails on your own locator or call, fix it and start
again. Later steps would run on missing data, and a refusal they get, such as a
409, cannot be filed as a `SCRIPT_ERROR`.

Do not wait for `networkidle`: signed-in pages keep an event stream open
(`/api/events/stream`), so it never settles. Wait for a visible element instead.

### snapshot

Use the live page's accessibility tree or role/label queries. Record exact
roles, labels, text, and element states before interacting.

### interact

Use only role/label/text locators observed by **snapshot**. Do not guess CSS
paths. Re-observe after navigation or material DOM changes.

### assert

Use Playwright web-first assertions in the throwaway spec. Return non-zero on a
failed condition and preserve the error context artifact.

### screenshot

Call `page.screenshot({ path: SCREENSHOT_PATH, fullPage: true })`, then verify
the PNG exists and is non-empty.

### close

Call `await log.flush()`, then close the throwaway page, context, and browser in
`finally`. Safe to repeat. Before writing the verdict run
`node .ai/qa/harness/check-network-log.mjs "$ARTIFACTS_DIR"`.

## Rules

- Use the repository's package manager and existing runner configuration; never
  add a second Playwright installation.
- Keep throwaway exploration specs under the QA artifacts directory, never in a
  discovered test directory.
- Repository-native committed tests remain authoritative and run with the
  repository's existing command.
