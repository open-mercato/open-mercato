# Attachments — owner-scoped reads for published files (pay link logos)

> Status: **Implemented, in review** · Date: 2026-10-06 · Scope: OSS
> Modules: `packages/core/src/modules/attachments/`, `packages/checkout/src/modules/checkout/`
> Related: [`2026-06-09-attachments-scope-invariant.md`](2026-06-09-attachments-scope-invariant.md),
> [`implemented/2026-03-19-checkout-pay-links.md`](implemented/2026-03-19-checkout-pay-links.md),
> `2026-10-05-attachments-sanitised-vector-images.md` (closed, unmerged; see § Relationship to the closed sanitised vector images branch)

## TLDR

A logo uploaded to a checkout pay link never renders on the published pay page for a visitor who is
not signed in. The public pay payload points the page's `<img>` at `/api/attachments/image/{id}`,
and `checkAttachmentAccess` refuses every anonymous read of a tenant-scoped attachment (401) —
on a private partition and on a public one alike.

This change adds a sanctioned server-side read for exactly this case,
`attachmentService.readScopedForOwner()`, and uses it from a new public route,
`GET /api/checkout/pay/{slug}/logo`, which the pay payload's `logoPreviewUrl` now points to. The
read takes no principal: the module's own record (the pay link that names the logo) is the
authorization, and the read is pinned to that record as owner, to its tenant and organization, and
to the partition the generic upload route stores that owner's files in. The logo is served as the same 640×240 `contain` raster
rendition the old URL requested, produced by the attachments image pipeline.

## Problem Statement

Reproduced on `develop` @ `32b05ab84`:

| Step | Code | Result |
|---|---|---|
| Admin uploads a logo in the link editor | `LogoUploadField` → `POST /api/attachments` with `entityId: checkout:checkout_link`, no partition | row in `privateAttachments`, `tenant_id`/`organization_id` set |
| Visitor opens `/pay/{slug}` | `GET /api/checkout/pay/{slug}` → `serializeTemplateOrLink` | `logoPreviewUrl: /api/attachments/image/{id}?width=640&height=240&cropType=contain` |
| The page renders `<img src={logoPreviewUrl}>` | `GET /api/attachments/image/{id}` with no session | `checkAttachmentAccess` → 401 (`lib/access.ts`: a private partition requires auth; on a public partition `!auth && isTenantScoped` also returns 401) |

So the uploaded logo is only ever visible to signed-in staff (the editor preview and `?preview=true`).
A link created from a template inherits the template's `logoAttachmentId`
(`PROPAGATED_TEMPLATE_FIELD_KEYS`), so the logo row can be owned by the template rather than the link.

A module cannot fix this alone. It would have to either fabricate an `AuthContext` to call
`readScoped` — which would carry roles and features every downstream check then trusts — or read
`Attachment` rows and storage drivers directly, which the attachments `AGENTS.md` forbids.

## Proposed Solution

### 1. `attachmentService.readScopedForOwner` (core)

```ts
export type ReadScopedAttachmentForOwnerInput = {
  attachmentId: string
  tenantId: string
  organizationId: string
  expectedOwner: AttachmentOwner          // entityId + recordId, required
  expectedAssignment?: AttachmentAssignment
  expectedPartitionCode?: string          // default: resolveDefaultPartitionCode(expectedOwner.entityId)
  forceDownload?: boolean
  rendition?: { width?: number; height?: number; cropType?: 'cover' | 'contain' }
}

interface AttachmentService {
  // …
  readScopedForOwner?(input: ReadScopedAttachmentForOwnerInput): Promise<ReadScopedAttachmentResult>
}
```

Behaviour, in order:

1. A blank `tenantId`, `organizationId`, `expectedPartitionCode`, `expectedOwner.entityId` or
   `expectedOwner.recordId` is a 500 (`[internal]` message) before any query, so a caller bug can
   never widen the lookup (for example to the global both-null shape). An omitted
   `expectedPartitionCode` is not blank: the read is pinned to
   `resolveDefaultPartitionCode(expectedOwner.entityId)`, the partition `POST /api/attachments`
   stores that entity's uploads in when the upload names no partition. The partition is always
   pinned; omitting it only lets the attachments module, which owns that mapping, name it, so a
   caller never hard-codes a partition code that could drift from the upload route.
2. An `attachmentId` that is not a UUID (`z.string().uuid()`) is a 404 before any query.
3. The row is looked up by `{ id, tenantId, organizationId }` at the database boundary, and the
   returned row's scope pair is re-checked (defence in depth against a regressed filter).
4. The partition must be global or owned by exactly that tenant and organization. A row whose
   partition carries an access-resolver requirement matching the row's owner entity or any of its
   assignments, or whose owner or assignment matches a registered resolver declaration for the
   partition, is a 404 regardless of its action list:
   a principal-free read cannot evaluate a resolver, so it refuses rather than serves. Unreadable
   requirement data fails closed the same way.
5. Partition code, owner (`entityId` + `recordId`) and, when given, assignment are enforced by the
   same private check used by `readScoped` and the metadata-only describe methods. Byte reads
   share the same inline and download disposition handling.
6. With `rendition`, the attachment must be an inline-safe raster image (otherwise 404, before the
   storage driver is touched). The bytes then go through `renderImageRendition`, the raster pipeline
   now shared with `GET /api/attachments/image/{id}`: the per-size thumbnail cache, magic-byte and
   dimension checks, and Sharp with a source pixel limit. A refusal from that pipeline keeps its
   status (400 or 413). An image that passes those checks but that Sharp cannot decode (a corrupt
   file with a valid header) is a 422 (`Image could not be rendered`). Only Sharp's decode errors
   count: `isUndecodableImageError` matches a libvips loader error (`vipspng:`, `VipsJpeg:`,
   `gifload_buffer:`, …) or Sharp's input error on the message's first line, and not memory
   exhaustion. A missing local file or provider object is a 404. A missing thumbnail falls back to
   the source. Other cache-read or storage I/O errors, metadata resource failures and encoding
   failures are logged, reported with `attachments.image_rendition_failed` and returned as 500.
   Cache writes happen in the background and a write failure is reported separately without
   changing the response. Vector input never reaches Sharp.

   The shared local thumbnail cache enforces both the per-attachment cap (32 renditions) and a
   global budget across all partitions and attachments inside its write lock. It keeps at most
   256 MiB of thumbnails and 2,048 files, evicting the oldest renditions by modification time
   without double-counting overwrites of an existing rendition. The next admitted write also
   prunes existing cache files. A writer skips caching if another writer holds the cache lock.
   If the owner exits abruptly, an operator can remove the abandoned
   `storage/.cache/thumbnails/.write-lock` directory after confirming that the writer has
   stopped. Cache reads and image rendering remain available.

   The HTTP image route uses the existing rate limiter before database, storage or image work.
   It allows 120 requests per minute per authenticated tenant/principal or trusted client IP.
   Anonymous requests without a trusted client IP share a 600-per-minute bucket. The route
   returns 429 with `Retry-After` on an exhausted budget and 503 when enabled rate limiting is
   unavailable. These HTTP budgets do not apply to calls through `readScopedForOwner`.

Every refusal after step 1 is a 404, with two exceptions: a refusal from the rendition pipeline
keeps its status (400, 413 or 422, step 6), and a row whose partition has no `AttachmentPartition`
record is a 500 (`[internal] Attachment partition is not configured`), a server misconfiguration
rather than a property of the request. So the method does not reveal whether an id exists
elsewhere. The method is optional on the interface, so third-party
`AttachmentService` implementations keep compiling.

`lib/imageRendition.ts` is extracted from the image route. The route's behaviour is unchanged and
its existing tests, including the spoofed-content refusal, pass unmodified, with one recorded
exception: a stored image Sharp cannot decode is now a 422 instead of a 500
(`BACKWARD_COMPATIBILITY.md`).

**Security argument.** The caller's own ownership record is the authorization: the module has
already decided, from rows it owns, that this file is meant to be public — here, a published pay
link whose `logo_attachment_id` its editor set. The owner check makes the method useless as a
general file reader. It returns only an attachment whose `entity_id` and `record_id` are the ones
the caller names, in the caller's tenant, organization and partition. A leaked or guessed id of
another record's, module's, tenant's or partition's attachment yields 404. The JSDoc requires the
attachment id and owner to come from the module's own records, never from request input.

**No source-scanning test.** "No attachments route calls it" is an architectural rule. It is
recorded under Never in the attachments `AGENTS.md` and enforced in review. An earlier test grepped
`api/` for the method name. It was removed: it checked source text, not behaviour; it would fail on a
comment and miss an indirect call; and it guarded nothing the method does not already enforce. Any
caller, route or not, must still supply the owner, tenant, organization and partition the method
checks.

**Relationship to attachment access resolvers.** The accepted design in
[`2026-10-01-attachment-access-resolvers.md`](2026-10-01-attachment-access-resolvers.md) (#6726,
not implemented yet) places owner policy on `readScoped` and the file and image routes, lists the
trusted principal-free boundaries (attachment CLI deletion, OCR/text extraction workers,
`createScoped`/`releaseScoped` called by authorized owner commands), and adds no anonymous owner
policies. `readScopedForOwner` is a fourth trusted boundary of a different kind: principal-free
**and request-facing**, because its caller serves the bytes to anonymous visitors. It is trusted
only for files the calling module has itself published, and it must never become a way around a
resolver another module declared. The implemented rule:

- `readScopedForOwner` refuses — 404, like every other owner-scoped refusal — a row whose partition
  carries a durable access-resolver requirement (`accessResolverRequirements`) matching the row's
  owner entity or any of its assignments, or whose owner or assignments match a registered resolver
  declaration for the partition, regardless of its actions. It does not run a resolver with an anonymous subject: the
  resolver contract's subjects are authenticated, and refusing is simpler than defining anonymous
  policy. Requirement data that cannot be parsed fails closed the same way.
- A module that wants to publish files of a resolver-protected owner type must not rely on
  `readScopedForOwner`; that needs an explicit anonymous policy, which the first resolver contract
  does not provide.
- The mechanism is shipped on `main`: #6829 added the `access_resolver_requirements` partition
  column, the protected-target declarations and the route-level evaluators. The guard reads the
  loaded partition and the declaration registry through `lib/access-registry.ts`, the same helpers
  `evaluateAttachmentAccess` uses, and a unit test with a requirement-bearing partition pins the
  refusal. The resolver spec's API contract table carries the matching row.

The checkout pay link logo is unaffected: its owners are `checkout:checkout_link` and
`checkout:checkout_link_template`, which declare no resolver, and its files live in the default
partition for those entities.

### 2. `GET /api/checkout/pay/{slug}/logo` (checkout)

Public (`requireAuth: false`). The link is resolved and gated as follows:

- a public request is rate limited with `checkoutPublicViewRateLimitConfig` (fail-open, namespace
  `checkout-public-logo`) and served only for a published link (`isCheckoutLinkPublic`). A
  password-protected link also requires a valid access cookie (`verifyCheckoutAccessToken`);
- a preview (`?preview=true`) requires the checkout preview context (`requirePreviewContext`:
  signed in, with `checkout.view`). It looks the link up by slug **only within the caller's own
  tenant and organization** (`auth.tenantId`, `auth.orgId`), so a preview of another tenant's or
  organization's link is a 404. Previews skip the publish and password gates, as a preview must show
  a draft.

It then reads the link's own `logoAttachmentId` — never an id from the request — with
`readScopedForOwner`:
- pinned to the link's tenant and organization;
- pinned to the default partition of the owner entity: the route passes no partition, so the
  attachments module resolves it the same way its upload route does for the link editor's uploads,
  which never name a partition. Evidence: `LogoUploadField` posts only `entityId`, `recordId` and
  `file` to `POST /api/attachments`, with no `partitionCode` and no `fieldKey`, so the upload route
  takes `resolveDefaultPartitionCode(entityId)` (`api/route.ts`, `defaultPartitionCode`) — the same
  function `readScopedForOwner` calls at read time. The row stores the partition it was written to,
  so if a later release changed that function's mapping for checkout entities, logos stored before
  the change would be a 404 until re-uploaded;
- with the link as owner, or, when that is a 404 and the link has a `templateId`, the template.

The read asks for the `{ width: 640, height: 240, cropType: 'contain' }` rendition, so the served
size is bounded exactly as the old image-route URL bounded it.

**Raster only.** The route serves the result only when it is inline and its content type is a raster
image (`image/png`, `image/jpeg`, `image/gif`, `image/webp`, `image/avif`, `image/bmp`). An SVG or
anything else is a 404, even if the attachments service would serve it inline. This keeps the route
safe whatever the attachments module later serves inline: this path carries the app-wide CSP, not
the sandbox the attachment file route uses.

**Refusals.** Every refusal, including a 4xx from the rendition pipeline, is a 404 with
`{ error: 'checkout.payPage.errors.logoNotFound' }`: the module's translation key, as the checkout
pay APIs return keys rather than English. A 5xx is passed on.

**Headers.** The rendition's `Content-Type` and inline `Content-Disposition`,
`X-Content-Type-Options: nosniff`, `Content-Length`, and `Cache-Control`:
- `public, max-age=300` for a published link: the logo is shown on a public page, and five minutes
  bounds how long a replaced logo or an unpublished link stays in shared caches;
- `private, max-age=300` for a password-protected link: only the unlocked visitor's browser may
  keep it;
- `private, no-store` for a preview.

### 3. Pay payload

`GET /api/checkout/pay/{slug}` keeps its shape. Only the value of `logoPreviewUrl` changes, and only
when `logoAttachmentId` is set: it becomes `buildCheckoutPublicLogoUrl(slug, { preview })`
(`/api/checkout/pay/{slug}/logo`, with `?preview=true` on a preview). Without an attachment it is
still `logoUrl ?? null`. The admin APIs that use `serializeTemplateOrLink` are unchanged: signed-in
staff keep the resized image-route preview.

## API Contracts

| Contract | Change | Class |
|---|---|---|
| `AttachmentService.readScopedForOwner?(input)` | new optional method | ADDITIVE |
| `ReadScopedAttachmentForOwnerInput` (exported from `@open-mercato/core/modules/attachments`), including `rendition` | new type | ADDITIVE |
| `lib/imageRendition.ts` (`renderImageRendition`, `ImageRenditionSize`) | new module, extracted from the image route | ADDITIVE |
| `GET /api/attachments/image/{id}` | uses the extracted pipeline | a stored image Sharp cannot decode is a `422` instead of the `500` `Failed to render image`; every other failure is still a `500`, now also reported (recorded in [the compatibility record](../../upgrade-notes/compatibility-records/2026-10-07-attachments-owner-scoped-reads.md)) |
| `GET /api/checkout/pay/{slug}/logo` | new public route | ADDITIVE |
| `GET /api/checkout/pay/{slug}` → `logoPreviewUrl` | value changes from the image route to the logo route when a logo attachment is set | public pay-page API value change (Ask First in `packages/checkout/AGENTS.md`; requested in the PR) |
| `buildCheckoutPublicLogoUrl` (checkout lib) | new helper | ADDITIVE |
| `checkout.payPage.errors.logoNotFound` | new translation key in all five locales | ADDITIVE |

## Risks & Impact Review

| Risk | Severity | Area | Mitigation | Residual |
|---|---|---|---|---|
| `readScopedForOwner` used as a general reader | Medium | data exposure | owner, tenant, organization and partition all required and enforced; UUID check; blank inputs refused before querying; JSDoc and `AGENTS.md` require ids from the caller's own records | A caller passing request input straight through — reviewable at the call site |
| Logo route publishes a non-image or active file | Medium | data exposure / XSS | only the link's own `logoAttachmentId`; owner pinned to the link or its template; raster content types only; resized by Sharp | — |
| Logo of a locked, unpublished or foreign link leaks | Medium | privacy | public requests: publish and password gates. Previews: checkout preview context, and the link lookup restricted to the caller's tenant and organization | — |
| Oversized logo served publicly | Low | bandwidth | 640×240 rendition; per-size thumbnail cache | — |
| Extra request per pay page view | Low | load | separate rate-limit namespace, fail-open; 5-minute cache for published links | — |
| Logo uploaded to a non-default partition | Low | UX | the partition is the attachments module's default for the owner entity, the one the upload route uses when no partition is named; the editor never names one. A logo uploaded with an explicit `partitionCode`, or after an operator maps checkout entities to another default, is a 404 rather than served from an unexpected partition | Re-upload through the editor |
| `readScopedForOwner` bypasses an access resolver | Medium | data exposure | classified as a trusted, request-facing boundary in both specs; it refuses (404) a row whose partition requirement or owner declaration matches a resolver, without running the resolver anonymously, and fails closed on unreadable requirement data; pinned by a unit test with a requirement-bearing partition | A requirement declared only per-request (outside the partition row and the registry) would not be seen; the shipped #6829 contract declares both durably |
| Corrupt logo | Low | availability | a file Sharp cannot decode is a 422 from the service and a 404 from the route | — |
| An operational fault hidden as a missing logo | Low | operability | only Sharp decode errors become 422; cache reads, storage I/O, memory and encoder failures are logged, reported and answered 500 | A new libvips loader message format would be answered 500 until the classifier learns it, which fails loud, not silent |

## Migration & Backward Compatibility

The service and type changes are additive and optional (BACKWARD_COMPATIBILITY.md § 2).
`readScoped` was refactored to share its owner, partition and serving checks with
`readScopedForOwner`, and the image route to use the extracted rendition pipeline. Their behaviour is
unchanged, and their existing tests pass unmodified, with one exception made in the third review
round: the image route answers a stored image Sharp cannot decode with `422` instead of `500`. The pay payload keeps every field.
`logoPreviewUrl` is a URL clients already render as-is, and the new URL works for exactly the
visitors the old one failed for. [The upgrade note](../../upgrade-notes/unreleased/2026-10-07-attachments-owner-scoped-reads.md) records the change.

## Relationship to the closed sanitised vector images branch

An earlier revision of this branch documented a merge order with the sanitised vector images
change (#6973). That PR is closed and unmerged, and its companion spec
`2026-10-05-attachments-sanitised-vector-images.md` does not exist in this repository. This branch
therefore stands alone: it needs no other branch merged first.

The behaviour that spec would have added is already the behaviour here, and is pinned by
`attachment-service.test.ts`: neither `readScoped` nor `readScopedForOwner` serves SVG inline from
the service — both share `serveOwnedAttachment`, which returns any SVG as an
`application/octet-stream` download — while inline SVG rendering stays limited to
`GET /api/attachments/file/{id}`. The rendition path requires an inline-safe raster
(`canRenderInlineAttachment`), so an SVG never reaches Sharp. The logo route always asks for a
raster rendition and refuses any non-raster content type, which a test pins.

## Testing Strategy

- `core: lib/__tests__/attachment-service.test.ts` (`readScopedForOwner`):
  - reads by owner with the lookup pinned to `{ id, tenantId, organizationId }`, as a download for a
    non-image and inline for an image;
  - refuses a different owner entity, owner record, tenant, organization, partition, and an
    assignment the row does not carry (404, storage never touched);
  - refuses a foreign row even if the scoped filter regresses, and a foreign-tenant partition;
  - refuses a non-UUID, an empty and an injected id before querying (404);
  - refuses a blank tenant, organization, partition or owner record with an `[internal]` 500 before
    querying;
  - pins an omitted partition to `resolveDefaultPartitionCode` of the owner entity, and refuses a
    row stored in another partition;
  - with `rendition`:
    - serves the image pipeline's output inline with the attachment's content type;
    - refuses a non-raster before touching storage;
    - passes on the pipeline's refusal of a damaged image;
    - refuses a corrupt PNG (valid signature and header, unreadable pixel data) with a 422, through
      the real pipeline and Sharp. Before the fix the raw Sharp error (`vipspng: libpng read error`)
      escaped and the route answered 500;
    - rethrows an operational rendition failure (`EACCES`) unchanged instead of answering 422;
  - returns an SVG row, even one carrying a sanitised-vector record, as an
    `application/octet-stream` download.
- `core: lib/__tests__/imageRendition.test.ts`:
  - renders a valid PNG; answers a corrupt PNG with 422 and reports nothing;
  - rethrows a thumbnail-cache `EACCES` and a storage `EIO`, each logged and reported with
    `attachments.image_rendition_failed`; passes a caller's `CrudHttpError` through unreported;
  - `isUndecodableImageError` accepts the messages Sharp 0.34 gives for a corrupt PNG, a truncated
    JPEG, a corrupt WebP header, a truncated GIF and an unknown format, and rejects `EACCES`,
    libvips out-of-memory errors, libjpeg's `Insufficient memory`, the JPEG encoder's maximum
    dimension, an encoder (`pngsave`) error and a generic error.
- `core: lib/__tests__/imageRendition.failure.test.ts`, with Sharp mocked: a `toBuffer` rejection
  that is out of memory, `Insufficient memory`, the maximum dimension or a generic encoder error is
  rethrown and reported. A `vipspng` decode error yields 422. The metadata tests distinguish
  content and pixel-limit refusals from resource failures. Cache fixtures exercise missing and
  inaccessible files through the real cache helper and verify reporting for background write
  failures.
- `core: api/__tests__/image.route.anonymous.test.ts` — with the real `checkAttachmentAccess`, an
  anonymous request for a tenant-scoped image is a 401 on a private and on a public partition and
  never reaches Sharp: the reason the old `logoPreviewUrl` could not work.
- `core: api/__tests__/image.route.test.ts` — unchanged, passing on the extracted pipeline.
- `checkout: api/pay/[slug]/__tests__/route.test.ts`:
  - the public payload's `logoPreviewUrl` is the logo route, with `?preview=true` on a preview;
  - it falls back to `logoUrl` when no attachment is set.
- `checkout: api/pay/[slug]/logo/__tests__/route.test.ts`:
  - serving:
    - serves the link-owned logo to an anonymous visitor, asking for the 640×240 rendition with
      the pinned tenant and organization and no partition of its own;
    - looks a public request's link up by slug only;
    - falls back to the template owner, and is a 404 when neither owns it;
    - does not try a template when there is none, and ignores ids in the query string;
    - serves an unlocked password-protected link with a private cache;
  - refusals:
    - a 404 for an unpublished link, a link without a logo, an unknown slug, a locked
      password-protected link, a download-only result, and a service without owner-scoped reads;
    - never serves an SVG (with or without parameters) or an HTML document, even when the
      attachments service would serve it inline;
    - answers refusals, including a pipeline refusal of a damaged image and a 422 for one Sharp
      cannot decode, with the translation key;
    - answers an operational failure behind the logo (`EACCES`) with a 500, not a 404;
  - previews:
    - passes the rate limiter's response through, and requires (and is refused without) the
      preview context for previews;
    - in a preview, looks the link up only within the caller's tenant and organization;
    - is a 404 for a link stored in another tenant, or another organization of the same tenant,
      without reading attachments. The mock models the database: the link is found by any filter
      that does not exclude its tenant and organization.
- `checkout: __integration__/TC-CHKT-044-public-logo.spec.ts` — over HTTP, without a session:
  - an uploaded link logo loads from the payload's `logoPreviewUrl` as a PNG, while the old image
    route is still a 401;
  - a template logo inherited by a link loads;
  - a link pointing at another link's logo is a 404;
  - an unpublished link's logo is a 404.


  The production Chromium cases also check the actual rendered link and template logos, including
  their 640 × 240 dimensions, missing-logo states, preview URL propagation, and preview refusals
  for a narrow-role user, a different organization, and a different tenant.

The logo route was measured against disposable PostgreSQL with background workers disabled.
Each row shows the result for three identical warmed HTTP requests. The counts include request
authentication and ACL checks and exclude fixture setup and measurement markers.

| Request | HTTP status | SQL statements per request |
|---|---:|---:|
| Preview an uploaded logo with an authorized session | 200 | 19 SELECTs |
| Read the published logo anonymously | 200 | 5 SELECTs |
| Preview an unknown link with an authorized session | 404 | 16 SELECTs |
| Request a preview without a session | 401 | 0 |

  The test sends `status: 'active'` together with `logoAttachmentId` when it sets a link's logo.
  `updateLinkSchema` is `checkoutContentSchema.partial()`, and under zod 4 `.partial()` still
  applies the inner `status: linkStatusSchema.default('draft')`, so an update that omits `status`
  resets a published link to draft and its public logo becomes a 404. That is a pre-existing bug in
  `develop`, observed while rebasing and out of scope here; the test sends the status it needs
  rather than depend on it.

Regression proofs:

- **Against unmodified `develop`:** the payload test fails (2 failed, 1 passed;
  `Received: "/api/attachments/image/33333333-…?width=640&height=240&cropType=contain"`), and the
  logo route suite cannot load (`Cannot find module '../route'`).
- **Against this branch before the review fixes:** 8 of 22 logo route tests failed, and the core
  service suite could not load (`Cannot find module '../imageRendition'`). The failures were the
  rendition request, the three non-raster refusals, the translation key, the tenant- and
  organization-scoped preview lookup, and both cross-tenant/organization preview refusals, which
  returned the other tenant's draft, password-protected logo.

## Final Compliance Report

- Tenant scoping is enforced at the database boundary and re-checked. No attachment row is read
  without either `checkAttachmentAccess` or the owner/tenant/organization/partition match. Previews
  of the logo route are scoped to the caller's tenant and organization.
- No direct cross-module ORM access: checkout reaches attachments only through the
  `attachmentService` DI contract and its exported types.
- The new user-facing error is a translation key present in all five checkout locales.
- No migration, no generated-file change, no new dependency.

## Changelog

- 2026-12-23 — Carry-forward review of #13200 (#13178) after #13179 landed: runs per-attachment
  eviction inside the write lock before global space reservation, excludes overwritten cache keys
  from global space accounting, and defers translation loading on allowed image requests.
- 2026-12-19 — #13178 adds HTTP rendition request budgets and bounds the shared local thumbnail
  cache. Route tests exercise ordinary requests against mocked limiter decisions, and cache tests
  verify cross-partition eviction, write contention and recovery after a failed write.
- 2026-10-13 — Review: reconciled with the attachment access resolver design (#6726).
  `readScopedForOwner` is classified as a trusted, request-facing boundary that must refuse rows
  protected by a matching resolver requirement once resolvers ship; the resolver spec has the
  matching contract row.
- 2026-10-08 — Consistency pass after the rebase onto `develop` `7187041c2`:
  - the refusal statuses match the code (a missing partition record is a 500);
  - `CHECKOUT_LOGO_ATTACHMENT_PARTITION`, removed earlier, is gone from the API table;
  - the image route's 422 is named where the extraction is described;
  - merged-tree test counts dropped;
  - why TC-CHKT-044 sends `status: 'active'`, and the `.partial()` defaults bug it works around.
- 2026-10-07 — Fifth review round:
  - merge order re-verified with a trial merge;
  - libjpeg's `Insufficient memory` and the JPEG encoder's maximum-dimension error are operational
    failures, not undecodable images;
  - a mocked-Sharp test pins that a non-decode `toBuffer` failure is rethrown and reported (it
    fails if the classifier is replaced by a blanket catch);
  - `isCrudHttpError` replaces `instanceof CrudHttpError`;
  - the image route's `500` → `422` change is recorded in [the compatibility record](../../upgrade-notes/compatibility-records/2026-10-07-attachments-owner-scoped-reads.md).
- 2026-10-07 — Fourth review round:
  - merge order re-verified with a trial merge;
  - only Sharp decode errors are a 422; cache, storage, memory and encoder failures are logged,
    reported and answered 500 (the image route now answers an undecodable stored image with 422);
  - the derived logo partition kept, with the upload-path evidence recorded.
- 2026-10-07 — Third review round:
  - merge order re-verified with a trial merge;
  - a corrupt image that Sharp cannot decode is a 422 from `readScopedForOwner` (a 404 from the logo
    route) instead of a 500;
  - `expectedPartitionCode` is optional and defaults to the owner entity's default partition, so the
    logo route no longer hard-codes `privateAttachments`.
- 2026-10-06 — Review fixes:
  - logo route previews scoped to the caller's tenant and organization;
  - raster-only logo serving;
  - the 640×240 rendition through the image pipeline, extracted into `lib/imageRendition.ts` and
    reachable through `readScopedForOwner`'s new `rendition`;
  - cache headers justified;
  - translation key for refusals;
  - the source-scanning test removed with its reason;
  - merge order with the vector images change documented.
- 2026-10-06 — Spec written and implemented: `readScopedForOwner`, the public pay link logo route,
  and the pay payload's `logoPreviewUrl` pointing at it.
