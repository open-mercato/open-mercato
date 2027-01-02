# Public cart endpoints buffer request bodies of any size

Every anonymous `/api/cart/current/*` write route (`requireAuth: false`) reads its JSON body with `readJsonSafe(request, {})`, which calls `request.text()` and buffers the whole body before `JSON.parse` and the zod schema run. The cart rate limiter caps the number of requests, not their size, so one anonymous client can make the Node process hold arbitrarily large bodies in memory (CWE-770 / CWE-400). Source: Striga finding `2dc9368e-844e-4c7b-bcd2-081b05abfb8d` (HIGH).

## Reproduction

Test: `packages/cart/src/modules/cart/api/current/__tests__/request-body-limit.test.ts`.

Command recorded with `repro`:

```bash
cd packages/cart && npx jest src/modules/cart/api/current/__tests__/request-body-limit.test.ts
```

For each of the seven public cart write handlers it sends a JSON body one byte over 1 MiB, once with a declared `Content-Length` and once as a stream without one. Expected: `413` with `code: cart_payload_too_large` and no command dispatched. Actual on origin/main: all 14 cases buffer the full body and answer `400` (schema rejection after the whole body was read).

## Root cause

`packages/shared/src/lib/http/readJsonSafe.ts:5` reads the full body with `source.text()` and has no byte limit by design (it is also used on responses and strings). The cart routes call it directly on the untrusted request:

- `packages/cart/src/modules/cart/api/current/route.ts:42` (POST)
- `packages/cart/src/modules/cart/api/current/lines/route.ts:89` (POST)
- `packages/cart/src/modules/cart/api/current/lines/bulk/route.ts:75` (POST)
- `packages/cart/src/modules/cart/api/current/lines/[lineId]/route.ts:90` (PATCH)
- `packages/cart/src/modules/cart/api/current/promotions/route.ts:62` (POST)
- `packages/cart/src/modules/cart/api/current/merge/route.ts:63` (POST)
- `packages/cart/src/modules/cart/api/current/undo-merge/route.ts:60` (POST)

The bounded reader the platform already has (`readBoundedRequestBytes` in `@open-mercato/shared/lib/webhooks/body`, used by `auth/api/login.ts` and the form-section mutation facade) was never applied here. The dispatcher's bounded peek in `apps/mercato/src/app/api/[...slug]/route.ts` only runs for routes that declare `honorsBodyTenantId`; no cart route does.

## Blast radius

Search: `grep -rlE "readJsonSafe(<[^>]*>)?\((req|request)\b" packages/*/src/modules apps/mercato/src --include='*.ts' | grep -v __tests__ | xargs grep -l "requireAuth: false"`, plus `grep -rn readJsonSafe packages/cart/src/modules/cart/api`.

- The seven cart handlers above: affected (anonymous, same helper, same consequence). Fixed here.
- `packages/cart/src/modules/cart/api/carts/[id]/reprice/route.ts:178`: not affected for this finding; it is a staff route behind `requireAuth` + feature guards.
- `packages/checkout/src/modules/checkout/api/pay/[slug]/submit/route.ts:351` and `packages/checkout/src/modules/checkout/api/sessions/route.ts:96` (POST, `requireAuth: false`): affected, other module. Follow-up.
- `packages/enterprise/src/modules/agent_orchestrator/api/identity/token/route.ts:48` and `identity/agent/auth/route.ts:56`: affected (body read before the client credential / assertion is verified). Follow-up.
- `packages/customer-groups/src/modules/customer_groups/api/portal/approvals/[id]/decide/route.ts:56`: possibly affected (portal customer authenticated in-handler before the read; needs checking). Follow-up.
- `packages/enterprise/src/modules/agent_orchestrator/api/agent-api/agents/[id]/run/route.ts:101`: not affected for anonymous callers; the agent token is verified (line 93) before the body is read.
- Handlers that call `req.json()` / `req.formData()` directly are already tracked in #13173.

## Fix

A cart-local `readCartRequestJson(request)` (`packages/cart/src/modules/cart/lib/requestBody.ts`) reads the body through `readBoundedRequestBytes` with a 1 MiB cap (the platform default body limit; generous for the largest legitimate body, a 100-entry bulk add with optional configuration/metadata) and throws `CrudHttpError(413, { code: 'cart_payload_too_large', error })` with a translated message, which every route already maps through `mapRouteErrorToResponse`. Bodies that are empty or not valid JSON keep the old `{}` fallback, so the existing `400` behavior for malformed bodies is unchanged.

##### AC-1: Public cart write routes refuse oversized bodies before buffering them
- WHEN an anonymous client sends `POST /api/cart/current`, `POST /current/lines`, `POST /current/lines/bulk`, `PATCH /current/lines/[lineId]`, `POST /current/promotions`, `POST /current/merge` or `POST /current/undo-merge` with a body larger than 1 MiB, with or without `Content-Length`
- THEN the route answers `413` with `code: cart_payload_too_large`, stops reading at the cap, and dispatches no command

## Follow-ups

- Bound the remaining unauthenticated `readJsonSafe(req)` reads (checkout pay-link submit and session create, agent_orchestrator identity token/auth, customer_groups portal approval decide): added to #13173 (https://github.com/open-mercato/open-mercato/issues/13173)
