import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

test('production build emits a non-empty docs search index', async () => {
  const searchIndexUrl = new URL('../build/search-index.json', import.meta.url);
  const searchIndex = JSON.parse(await readFile(searchIndexUrl, 'utf8'));

  assert.ok(Array.isArray(searchIndex), 'search index must contain language buckets');
  const indexedDocuments = searchIndex.flatMap((bucket) =>
    Array.isArray(bucket?.documents) ? bucket.documents : [],
  );

  assert.ok(indexedDocuments.length > 0, 'search index must contain searchable documents');
  assert.ok(
    indexedDocuments.some((document) => document.u === '/introduction/use-cases'),
    'search index must contain the introduction page',
  );
  assert.ok(
    indexedDocuments.some((document) => document.u === '/framework/modules/reference-example-module'),
    'search index must contain the Reference Example Module showcase page',
  );
});

test('docs homepage links to the full-text search page from catalog results', async () => {
  const homepage = await readFile(new URL('../build/index.html', import.meta.url), 'utf8');

  assert.match(homepage, /href="\/search\/?"[^>]*>Search article contents<\/a>/);
  const searchPage = await readFile(new URL('../build/search/index.html', import.meta.url), 'utf8');
  assert.match(searchPage, /<title[^>]*>Search/);
});
