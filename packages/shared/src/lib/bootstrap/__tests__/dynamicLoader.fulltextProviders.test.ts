import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { loadFulltextProviderManifestFromAppRoot } from '../dynamicLoader'

describe('dynamicLoader fulltext providers', () => {
  let appRoot: string

  beforeEach(() => {
    appRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'om-fulltext-loader-'))
    fs.mkdirSync(path.join(appRoot, '.mercato', 'generated'), { recursive: true })
    fs.writeFileSync(path.join(appRoot, 'package.json'), JSON.stringify({ name: 'fixture-app' }))
    fs.writeFileSync(path.join(appRoot, 'tsconfig.json'), '{}')
  })

  afterEach(() => {
    fs.rmSync(appRoot, { recursive: true, force: true })
  })

  it('returns an empty list when fulltext-providers.generated.ts is absent', async () => {
    await expect(loadFulltextProviderManifestFromAppRoot(appRoot, { format: 'cjs' })).resolves.toEqual([])
  })

  it('loads a valid fulltextProviders export', async () => {
    fs.writeFileSync(
      path.join(appRoot, '.mercato', 'generated', 'fulltext-providers.generated.ts'),
      [
        'export const fulltextProviders = [{',
        '  packageMetadata: {',
        '    name: "example-provider",',
        '    version: "1.0.0",',
        '    openMercato: { fulltextDriver: { contractVersion: 1, id: "example/provider", edition: "oss" } },',
        '  },',
        '  load: async () => ({}),',
        '  settings: () => ({}),',
        '}]',
      ].join('\n'),
      'utf8',
    )

    const loaded = await loadFulltextProviderManifestFromAppRoot(appRoot, { format: 'cjs' })
    expect(loaded).toHaveLength(1)
    expect(loaded[0]?.packageMetadata.openMercato.fulltextDriver.id).toBe('example/provider')
  })

  it('rejects a non-array fulltextProviders export with contract_mismatch', async () => {
    fs.writeFileSync(
      path.join(appRoot, '.mercato', 'generated', 'fulltext-providers.generated.ts'),
      'export const fulltextProviders = { broken: true }\n',
      'utf8',
    )

    await expect(
      loadFulltextProviderManifestFromAppRoot(appRoot, { format: 'cjs' }),
    ).rejects.toMatchObject({ code: 'contract_mismatch', retryable: false })
  })
})
