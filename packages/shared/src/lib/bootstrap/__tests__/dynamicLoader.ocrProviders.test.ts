/** @jest-environment node */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { loadOcrProviderManifestFromAppRoot } from '../dynamicLoader'
import { resetOcrProviderRuntimeForTests } from '../../ocr/provider'

describe('dynamicLoader OCR provider manifest', () => {
  let tmpApp: string

  beforeEach(() => {
    tmpApp = fs.mkdtempSync(path.join(os.tmpdir(), 'om-ocr-loader-'))
    fs.mkdirSync(path.join(tmpApp, '.mercato', 'generated'), { recursive: true })
    fs.writeFileSync(path.join(tmpApp, 'tsconfig.json'), '{"compilerOptions":{}}\n')
  })

  afterEach(async () => {
    await resetOcrProviderRuntimeForTests()
    fs.rmSync(tmpApp, { recursive: true, force: true })
  })

  it('returns an empty list when ocr-providers.generated.ts is absent', async () => {
    const registrations = await loadOcrProviderManifestFromAppRoot(tmpApp, { format: 'cjs' })
    expect(registrations).toEqual([])
  })

  it('loads ocrProviders exported by ocr-providers.generated.ts', async () => {
    fs.writeFileSync(
      path.join(tmpApp, '.mercato', 'generated', 'ocr-providers.generated.ts'),
      'export const ocrProviders = []\n',
    )
    const registrations = await loadOcrProviderManifestFromAppRoot(tmpApp, { format: 'cjs' })
    expect(registrations).toEqual([])
  })
})
