/** @jest-environment node */

import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { hasOcrConformanceSandbox } from '../conformance'
import { runSandboxedOcrCli } from '../provider'

test.each([false, true])('agent OCR hides neighboring files with proc mount set to %s', async (requiresProc) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'om-ocr-conformance-'))
  try {
    const binary = path.join(dir, 'reader')
    const privatePath = path.join(dir, 'private.txt')
    const imagePath = path.join(dir, 'page.png')
    await writeFile(privatePath, 'synthetic private data', { mode: 0o600 })
    await writeFile(binary, `#!/bin/sh
[ ! -r "$1" ] && [ ! -r "$2" ] && [ ! -w /work/page.png ] &&
  [ "$HOME" = /home/ocr ] && [ "$XDG_CONFIG_HOME" = /home/ocr/.config ] &&
  read -r image < /work/page.png && printf '%s' "$image"
`, { mode: 0o700 })
    await writeFile(imagePath, 'synthetic image\n', { mode: 0o600 })
    const signal = new AbortController().signal
    const result = runSandboxedOcrCli({
      binary,
      args: [privatePath, path.join(dir, 'page.png')],
      cwd: dir,
      env: { HOME: dir, XDG_CONFIG_HOME: dir },
      signal,
      isolation: { imagePath, requiresProc },
      providerLabel: 'Test agent',
    })
    if (!hasOcrConformanceSandbox()) {
      await expect(result).rejects.toMatchObject({ code: 'unavailable' })
      return
    }
    await expect(result).resolves.toMatchObject({ stdout: 'synthetic image' })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
