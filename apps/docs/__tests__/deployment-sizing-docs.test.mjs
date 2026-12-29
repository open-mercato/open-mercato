import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const customCssUrl = new URL('../src/css/custom.css', import.meta.url);
const sizingDocUrl = new URL('../docs/deployment/sizing.mdx', import.meta.url);

test('markdown tables reset overflow-wrap so narrow viewports scroll horizontally instead of splitting labels', async () => {
  const css = await readFile(customCssUrl, 'utf8');
  const tableBlockMatch = css.match(/\.theme-doc-markdown\.markdown\s+table\s*\{([^}]*)\}/);
  assert.ok(tableBlockMatch, 'apps/docs/src/css/custom.css must style `.theme-doc-markdown.markdown table`');
  const declarations = tableBlockMatch[1];
  assert.match(declarations, /\bdisplay\s*:\s*block\b/, 'markdown tables must stay block scroll containers');
  assert.match(declarations, /\boverflow-x\s*:\s*auto\b/, 'markdown tables must enable horizontal scrolling');
  assert.match(
    declarations,
    /\boverflow-wrap\s*:\s*normal\b/,
    'markdown tables must override `.markdown { overflow-wrap: anywhere }` so columns do not split mid-word on mobile',
  );
});

test('deployment sizing guide keeps topology comparison table and no-meilisearch overlay commands', async () => {
  const doc = await readFile(sizingDocUrl, 'utf8');
  assert.ok(doc.includes('## Topology comparison'), 'sizing.mdx must include the Topology comparison section');
  assert.ok(doc.includes('compose.fullapp.no-meilisearch.yml'), 'sizing.mdx must document the canonical no-meilisearch overlay');
  assert.ok(doc.includes('docker-compose.fullapp.no-meilisearch.yml'), 'sizing.mdx must document the root no-meilisearch overlay');
  assert.ok(doc.includes('Minimal / Low-RAM VPS'), 'sizing.mdx must include the Minimal topology');
  assert.ok(doc.includes('Standard Production'), 'sizing.mdx must include the Standard topology');
  assert.ok(doc.includes('Scale-out / Enterprise'), 'sizing.mdx must include the Scale-out topology');
  assert.ok(
    doc.includes('stop meilisearch') && doc.includes('meilisearch_data'),
    'sizing.mdx must document stopping existing meilisearch containers and retaining the meilisearch_data volume',
  );
  assert.ok(
    doc.includes('QUEUE_REDIS_URL=redis://queue-redis:6379') && !doc.includes('REDIS_URL=redis://redis:6379'),
    'sizing.mdx must direct production async BullMQ queues to a persistent QUEUE_REDIS_URL rather than the volatile bundled redis service',
  );
});
