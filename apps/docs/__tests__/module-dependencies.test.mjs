import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { metadata as channels } from '../../../packages/core/src/modules/communication_channels/index.ts';

const catalogUrl = new URL('../docs/architecture/module-dependencies.mdx', import.meta.url);
const channelsGuideUrl = new URL('../docs/framework/modules/communication-channels.mdx', import.meta.url);

function moduleRow(markdown, moduleId) {
  const row = markdown.split('\n').find((line) => line.startsWith(`| \`${moduleId}\` |`));
  assert.ok(row, `The module catalog must contain ${moduleId}`);
  return row.split('|').map((cell) => cell.trim());
}

test('the module catalog and graph match the declared communication channel dependencies', async () => {
  const catalog = await readFile(catalogUrl, 'utf8');
  const required = channels.requires ?? [];
  const documentedRequires = moduleRow(catalog, channels.id)[3];
  const requiresIds = Array.from(documentedRequires.matchAll(/`([^`]+)`/g), (match) => match[1]);
  assert.deepEqual(requiresIds, required);

  const graphLine = catalog.match(/^communication_channels[ \t]+→[ \t]+(.+)$/m);
  const graphRequires = graphLine ? graphLine[1].split(',').map((id) => id.trim()) : [];
  assert.deepEqual(graphRequires, required);

  const progressDependants = moduleRow(catalog, 'progress')[4];
  assert.equal(/\bcommunication_channels\b/.test(progressDependants), required.includes('progress'));
});

test('the Communication Channels guide describes when history import needs Progress', async () => {
  const guide = await readFile(channelsGuideUrl, 'utf8');
  const moduleEntry = guide.split('\n').find((line) => line.startsWith('- **Module entry**:'));
  assert.ok(moduleEntry, 'The guide must document the module entry');
  assert.doesNotMatch(moduleEntry, /requires:\s*\[\s*'progress'\s*\]/);
  assert.match(moduleEntry, /Enable `\{ id: 'progress', from: '@open-mercato\/core' \}` to import channel history/);
  assert.match(guide, /returns HTTP 503 when `progress` is disabled/);
});
