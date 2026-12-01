import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

test('isolated recovery requires an empty target with extension packages available on the server', async () => {
  const guide = await readFile(new URL('../docs/deployment/enterprise-backup-recovery.mdx', import.meta.url), 'utf8');
  const recovery = guide.match(/^## Isolated recovery\n([\s\S]*?)(?=^## |$(?![\s\S]))/m)?.[1];

  assert.ok(recovery, 'The guide must describe isolated recovery');
  assert.match(recovery, /empty target from `template0`/);
  assert.match(recovery, /extension packages available on the target server/);
  assert.match(recovery, /extensions such as `vector` uncreated in the target database/);
  assert.match(recovery, /Restore creates the extensions from the backup/);
  assert.match(recovery, /preflight to refuse the target with `BACKUP_TARGET_NOT_EMPTY`/);
});
