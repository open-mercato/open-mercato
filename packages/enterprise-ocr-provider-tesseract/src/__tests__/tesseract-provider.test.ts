/** @jest-environment node */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import packageMetadata from '../../package.json'
import { ocrProvider } from '../index'
import { CONFORMANCE_SAMPLE_PNG, verifyOcrProviderConformance } from '@open-mercato/shared/lib/ocr/conformance'

function createFakeTesseractBin(dir: string): string {
  const binPath = path.join(dir, 'fake-tesseract.sh')
  fs.writeFileSync(
    binPath,
    `#!/bin/sh
if [ "$1" = "--list-langs" ]; then
  echo "List of available languages (2):"
  echo "eng"
  echo "pol"
  exit 0
fi
if [ ! -f "$1" ]; then
  echo "missing image" >&2
  exit 1
fi
echo "  Printed OCR Text Line 1  "
`,
    { mode: 0o755 },
  )
  return binPath
}

describe('@open-mercato/enterprise-ocr-provider-tesseract', () => {
  let tmpDir: string

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'om-tess-test-'))
  })

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  it('passes the shared OCR provider conformance suite using a local stub binary', async () => {
    const fakeBin = createFakeTesseractBin(tmpDir)
    await verifyOcrProviderConformance({
      packageMetadata,
      provider: ocrProvider,
      validSettings: () => ({
        binary: fakeBin,
        languages: 'eng',
        psm: 3,
        oem: 3,
        timeoutMs: 5_000,
        maxOutputBytes: 1024 * 1024,
      }),
      invalidSettings: { binary: '', languages: '--evil' },
      expectedTextSubstring: 'Printed OCR Text Line 1',
    })
  })

  it('fails probe cleanly when a required language pack is missing', async () => {
    const fakeBin = createFakeTesseractBin(tmpDir)
    const parsed = ocrProvider.settingsSchema.safeParse({ binary: fakeBin, languages: 'eng+deu' })
    expect(parsed.success).toBe(true)
    if (!parsed.success) return

    const instance = await ocrProvider.create(parsed.data, {
      signal: new AbortController().signal,
      deadlineMs: 5_000,
      enterpriseEnabled: true,
      logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
    })

    await expect(
      instance.probe?.({ signal: new AbortController().signal, deadlineMs: 5_000 }),
    ).rejects.toMatchObject({ code: 'unavailable' })

    // Verify missing binary also maps to unavailable
    const missingParsed = ocrProvider.settingsSchema.safeParse({ binary: '/nonexistent/tesseract-bin' })
    expect(missingParsed.success).toBe(true)
    if (!missingParsed.success) return
    const missingInstance = await ocrProvider.create(missingParsed.data, {
      signal: new AbortController().signal,
      deadlineMs: 5_000,
      enterpriseEnabled: true,
      logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
    })
    await expect(
      missingInstance.recognizePage({
        image: CONFORMANCE_SAMPLE_PNG,
        mediaType: 'image/png',
        signal: new AbortController().signal,
        maxOutputChars: 1000,
      }),
    ).rejects.toMatchObject({ code: 'unavailable' })
  })
})
