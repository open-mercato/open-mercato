/** @jest-environment node */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import packageMetadata from '../../package.json'
import { ocrProvider } from '../index'
import { hasOcrConformanceSandbox, verifyOcrProviderConformance } from '@open-mercato/shared/lib/ocr/conformance'

describe('@open-mercato/enterprise-ocr-provider-codex', () => {
  let tmpDir: string

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'om-codex-test-'))
  })

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  it('passes shared conformance using a fake codex exec -i -o binary', async () => {
    const fakeBin = path.join(tmpDir, 'fake-codex.sh')
    fs.writeFileSync(
      fakeBin,
      `#!/bin/sh
if [ "$1" = "--version" ]; then
  echo "codex-cli 0.1.0"
  exit 0
fi
OUT=""
IMG=""
while [ $# -gt 0 ]; do
  case "$1" in
    -i) IMG="$2"; shift 2 ;;
    -o) OUT="$2"; shift 2 ;;
    *) shift ;;
  esac
done
if [ ! -f "$IMG" ]; then
  echo "missing image" >&2
  exit 1
fi
printf "  Codex Extracted Invoice  \n" > "$OUT"
`,
      { mode: 0o755 },
    )

    await verifyOcrProviderConformance({
      packageMetadata,
      provider: ocrProvider,
      validSettings: () => ({
        binary: fakeBin,
        reasoningEffort: 'low' as const,
        timeoutMs: 5_000,
        maxOutputBytes: 1024 * 1024,
      }),
      invalidSettings: { binary: '', reasoningEffort: 'bogus' },
      sandboxUnavailable: !hasOcrConformanceSandbox(),
      expectedTextSubstring: 'Codex Extracted Invoice',
    })
  })
})
