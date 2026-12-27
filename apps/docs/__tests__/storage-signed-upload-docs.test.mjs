import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));
const storageHubPath = resolve(repoRoot, 'apps/docs/docs/user-guide/storage-hub.mdx');
const storageProvidersPath = resolve(repoRoot, 'apps/docs/docs/architecture/storage-providers.mdx');
const s3SignedUrlRoutePath = resolve(
  repoRoot,
  'packages/storage-s3/src/modules/storage_s3/api/post/storage-providers/s3/signed-url.ts',
);
const upgradeNotePath = resolve(
  repoRoot,
  'upgrade-notes/unreleased/2026-12-22-storage-s3-signed-upload-proxy-urls.md',
);

test('TC-DOCS-STORAGE-4837-001: storage-hub.mdx documents relative upload proxy URLs, provider-signed downloads, upgrade guidance, and browser/server examples', () => {
  const doc = readFileSync(storageHubPath, 'utf8');

  assert.match(doc, /### Signed-upload proxy URLs vs\. provider-signed download URLs/);
  assert.match(doc, /\/api\/storage-providers\/s3\/signed-upload\/<token>/);
  assert.match(doc, /StorageService\.getSignedUrl/);
  assert.match(doc, /Absolute provider-signed URL/i);
  assert.match(doc, /Upgrade guidance for consumers assuming an absolute provider URL/);
  assert.match(doc, /#### Browser caller example/);
  assert.match(doc, /new URL\(url, window\.location\.origin\)/);
  assert.match(doc, /#### Server \/ Node caller example/);
  assert.match(doc, /new URL\(url, appBaseUrl\)/);
});

test('TC-DOCS-STORAGE-4837-002: storage-providers.mdx cross-references the signed-upload proxy section with a valid anchor', () => {
  const doc = readFileSync(storageProvidersPath, 'utf8');

  assert.match(
    doc,
    /\.\.\/user-guide\/storage-hub\.mdx#signed-upload-proxy-urls-vs-provider-signed-download-urls/,
  );
  assert.match(doc, /\/api\/storage-providers\/s3\/signed-upload\/<token>/);
});

test('TC-DOCS-STORAGE-4837-003: storage_s3 signed-url OpenAPI description reflects the upload proxy vs direct download split', () => {
  const route = readFileSync(s3SignedUrlRoutePath, 'utf8');

  assert.doesNotMatch(route, /directly upload or download a file from S3/);
  assert.match(route, /signed-upload\/\{token\}/);
});

test('TC-DOCS-STORAGE-4837-004: upgrade-notes fragment documents the signed-upload proxy URL behavior and consumer migration', () => {
  const note = readFileSync(upgradeNotePath, 'utf8');

  assert.match(note, /^## StorageService signed-upload proxy URLs/m);
  assert.match(note, /\/api\/storage-providers\/s3\/signed-upload\/<token>/);
  assert.match(note, /new URL\(url,/);
});
