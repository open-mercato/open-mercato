# Thumbnail cache grows without bound: every requested image size writes a new file to disk

## Reproduction

`GET /api/attachments/image/{id}?width=<w>&height=<h>&cropType=<c>` (anonymous for global public-partition attachments) renders the image and writes the rendition to `storage/.cache/thumbnails/<partition>/<attachmentId>/w<w>-h<h>-c<c>`. Width and height accept 1..4000, so one attachment has ~32 million cache keys, and every distinct request adds a file that is never removed until the attachment is deleted. A caller can fill the server disk.

Test: `packages/core/src/modules/attachments/lib/__tests__/thumbnailCache.test.ts` writes 200 distinct sizes for one attachment through `writeThumbnailCache`.

Command recorded with `repro`: `cd packages/core && npx jest src/modules/attachments/lib/__tests__/thumbnailCache.test.ts`

Instead of keeping at most 32 cached sizes, the attachment's cache directory holds 200 files.

## Root cause

`packages/core/src/modules/attachments/lib/thumbnailCache.ts`, `writeThumbnailCache`: it does `mkdir` + `writeFile` for every key with no count limit and no eviction. The cache key comes from caller-supplied `width`/`height`/`cropType` (`buildThumbnailCacheKey`, called in `lib/imageRendition.ts`), so the number of files per attachment is chosen by the caller. The only removal is `clearAttachmentThumbnailCache` on attachment delete.

## Blast radius

Searched with `rg -l "writeThumbnailCache|buildThumbnailCacheKey|'\.cache'" packages apps` and `rg -l "sharp\(" packages apps -g '*.ts'` (excluding tests/dist), plus `rg -n renderImageRendition`.

- `lib/thumbnailCache.ts` `writeThumbnailCache`: affected (the sink). Fixed here.
- `api/image/[id]/[[...slug]]/route.ts` (via `renderImageRendition`): affected through the sink; covered by the sink fix.
- `lib/attachment-service.ts` owner-scoped rendition (via `renderImageRendition`): affected through the sink; covered by the sink fix.
- `packages/core/src/helpers/rasterImage.ts`, `lib/imageSafety.ts`: use Sharp but write nothing to disk. Not affected.
- Other `.cache` hits (cli generators, test support, create-app harness scripts): build/test tooling, not request-driven. Not affected.
- Render CPU cost per uncached size and the total cache size across many attachments: different cause (no request budget on the image route). Follow-up.

##### AC-1: Cached sizes per attachment are capped
- WHEN more distinct sizes of one attachment are rendered than the per-attachment limit (32)
- THEN the attachment's cache directory keeps at most 32 files, evicting the oldest, and the most recently written size is still served from cache

##### AC-2: Rewriting a cached size does not evict others
- WHEN a size that is already cached is written again while the cache holds fewer than the limit
- THEN no other cached size of that attachment is removed

## Follow-ups
- Rate-limit `GET /api/attachments/image/{id}` renders and bound the total thumbnail cache size across attachments: https://github.com/open-mercato/open-mercato/issues/13178
