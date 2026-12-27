# Maintenance bypass form buffers the whole POST body before its 4 KB size check

## Reproduction
Test: `packages/enterprise/src/modules/maintenance/__tests__/gate.test.ts`, cases `AC-1` and `AC-2`.

Recorded command: `cd packages/enterprise && npx jest src/modules/maintenance/__tests__/gate.test.ts -t AC-`

- AC-1 POSTs a ~4 MB streamed `application/x-www-form-urlencoded` body to `/maintenance-bypass` during an active window. On the unfixed code the gate pulled all 4,128,822 bytes from the stream before rejecting; it should stop shortly after 4 KB.
- AC-2 POSTs a valid token with a declared `Content-Length` of 10 MB. On the unfixed code the declared length is ignored and a bypass session is granted (303 + cookie); it should be refused like any oversized form.

## Root cause
`packages/enterprise/src/modules/maintenance/lib/runtime.ts`, `readBypassFormToken`: `await request.clone().text()` materialises the entire body and only then tests `text.length > 4096`. The page proxy (`apps/mercato/src/proxy.ts` -> `evaluateRequestGates` -> `evaluateMaintenanceGate` -> `handleBypassPage`) runs before any auth and has no body cap of its own, so an anonymous client can make the proxy buffer an arbitrarily large body (CWE-770/CWE-400). The rate limit (10/60s) bounds request count, not size.

## Blast radius
Searched:
- `grep -rln "RequestGateContext" packages/*/src apps/mercato/src --include='*.ts'` — the maintenance runtime is the only request gate; it is the only pre-routing body read in the proxy path.
- `grep -rnE "\.(clone\(\)\.)?text\(\)" packages/*/src apps/mercato/src --include='*.ts' | grep -iE "request|req"` and `grep -rn "\.clone()" ...` for read-then-check shapes.

Verdicts:
- `maintenance/lib/runtime.ts` `readBypassFormToken` — affected; fixed here.
- Unauthenticated API handlers reading `req.json()/formData()/text()` without a cap (customer_accounts login/signup/reset and `customer_accounts/lib/rateLimitIdentifier.ts` `req.clone().json()`, sso callback, checkout verify-password, etc.) — same class but different cause (route handlers, not the proxy gate); already tracked in #13173 and partly in draft PRs #13174 / #13175.
- Authenticated handlers (`ledger/lib/idempotencyHttp.ts`, `messages`, `catalog`, `translations`, ...) — not affected for this finding: they run after auth.
- `shared/lib/dev-runtime/routes.ts` — dev-only, not affected.

##### AC-1: The bypass form read stops at the 4 KB cap
- WHEN an anonymous client POSTs a form body larger than 4096 bytes to `/maintenance-bypass` during an active window
- THEN the gate stops reading the body once it passes 4096 bytes, answers 403 with the bypass form, and sets no cookie

##### AC-2: An oversized declared Content-Length is refused before reading
- WHEN the POST declares a `Content-Length` above 4096 bytes
- THEN the gate refuses it with 403 and grants no bypass session, even if the token is valid

## Follow-ups
- Remaining unauthenticated handlers reading bodies without a byte cap: already tracked in https://github.com/open-mercato/open-mercato/issues/13173 (not duplicated).
