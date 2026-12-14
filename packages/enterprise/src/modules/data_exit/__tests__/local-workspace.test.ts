import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createLocalWorkspace, reapLocalWorkspaces } from '../lib/localWorkspace'

it('reclaims a crashed writer and interrupted cleanup while preserving the replacement lease', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dx-local-'))
  const runPrefix = path.join(root, `data-exit-${randomUUID()}`)
  const live = await createLocalWorkspace(`${runPrefix}-${randomUUID()}`)
  try {
    const child = spawnSync(process.execPath, ['-e', `
      const fs = require('node:fs');
      const path = require('node:path');
      const { DatabaseSync } = require('node:sqlite');
      const workspace = fs.mkdtempSync(process.argv[1]);
      const lock = new DatabaseSync(path.join(workspace, 'writer.sqlite'));
      lock.exec('BEGIN EXCLUSIVE');
      fs.writeFileSync(path.join(workspace, 'ready'), '');
      fs.writeFileSync(path.join(workspace, 'partial.zip'), 'unsealed');
      fs.writeSync(1, workspace);
      process.exit(1);
    `, `${runPrefix}-${randomUUID()}-work-`], { encoding: 'utf8', timeout: 5000 })
    expect(child.error).toBeUndefined()
    expect(child.status).toBe(1)
    const abandoned = child.stdout
    expect(await fs.readFile(path.join(abandoned, 'partial.zip'), 'utf8')).toBe('unsealed')

    const livePart = path.join(live.directory, 'live.zip')
    await fs.writeFile(livePart, 'successor')
    const checkpoint = path.join(root, 'checkpoint.json')
    await fs.writeFile(checkpoint, 'checkpoint')
    const interruptedCleanup = `${runPrefix}-${randomUUID()}-work-ABC123.reaping`
    await fs.mkdir(interruptedCleanup, { mode: 0o700 })
    await fs.writeFile(path.join(interruptedCleanup, 'partial.zip'), 'interrupted')

    await reapLocalWorkspaces(root)
    await expect(fs.stat(abandoned)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(fs.stat(interruptedCleanup)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(fs.readFile(livePart, 'utf8')).resolves.toBe('successor')
    await expect(fs.readFile(checkpoint, 'utf8')).resolves.toBe('checkpoint')
  } finally {
    await live.close()
    await fs.rm(root, { recursive: true, force: true })
  }
})
