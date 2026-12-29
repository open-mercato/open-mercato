/** @jest-environment node */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import packageMetadata from '../../package.json'
import { ocrProvider } from '../index'
import { hasOcrConformanceSandbox, verifyOcrProviderConformance } from '@open-mercato/shared/lib/ocr/conformance'

describe('@open-mercato/enterprise-ocr-provider-antigravity', () => {
  let tmpDir: string

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'om-agy-test-'))
  })

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  it('passes shared conformance using a hardened fake agy binary without --dangerously-skip-permissions', async () => {
    const fakeBin = path.join(tmpDir, 'fake-agy.sh')
    fs.writeFileSync(
      fakeBin,
      `#!/bin/sh
for arg in "$@"; do
  if [ "$arg" = "--dangerously-skip-permissions" ]; then
    echo "FORBIDDEN FLAG" >&2
    exit 9
  fi
done
if [ "$1" = "--help" ]; then
  echo "Usage of agy"
  exit 0
fi
echo "  Antigravity OCR Transcript  "
`,
      { mode: 0o755 },
    )

    await verifyOcrProviderConformance({
      packageMetadata,
      provider: ocrProvider,
      validSettings: () => ({
        binary: fakeBin,
        effort: 'low' as const,
        timeoutMs: 5_000,
        maxOutputBytes: 1024 * 1024,
      }),
      invalidSettings: { binary: '', effort: 'invalid' },
      sandboxUnavailable: !hasOcrConformanceSandbox(),
      expectedTextSubstring: 'Antigravity OCR Transcript',
    })
  })
})
