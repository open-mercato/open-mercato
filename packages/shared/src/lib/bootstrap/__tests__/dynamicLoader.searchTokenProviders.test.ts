import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  getPreparedSearchTokenProviderId,
  resetSearchTokenProviderRegistryForTests,
} from '../../search/tokenProvider'
import {
  loadSearchTokenProviderManifestFromAppRoot,
  prepareSearchTokenProviderFromAppRoot,
} from '../dynamicLoader'

describe('dynamicLoader search-token providers', () => {
  let appRoot: string

  beforeEach(() => {
    appRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'om-search-token-loader-'))
    fs.mkdirSync(path.join(appRoot, '.mercato', 'generated'), { recursive: true })
    fs.writeFileSync(path.join(appRoot, 'package.json'), JSON.stringify({ name: 'fixture-app' }))
    fs.writeFileSync(path.join(appRoot, 'tsconfig.json'), '{}')
    resetSearchTokenProviderRegistryForTests()
  })

  afterEach(() => {
    resetSearchTokenProviderRegistryForTests()
    fs.rmSync(appRoot, { recursive: true, force: true })
  })

  it('falls back to the default PostgreSQL provider when the generated manifest file is absent', async () => {
    const registrations = await loadSearchTokenProviderManifestFromAppRoot(appRoot)
    expect(registrations).toEqual([])

    const provider = await prepareSearchTokenProviderFromAppRoot(appRoot)
    expect(provider.id).toBe('open-mercato/postgres')
    expect(getPreparedSearchTokenProviderId()).toBe('open-mercato/postgres')
  })

  it('loads and validates an empty generated manifest file', async () => {
    fs.writeFileSync(
      path.join(appRoot, '.mercato', 'generated', 'search-token-providers.generated.ts'),
      'export const searchTokenProviders = []\n',
      'utf8',
    )

    const registrations = await loadSearchTokenProviderManifestFromAppRoot(appRoot, { format: 'cjs' })
    expect(registrations).toEqual([])

    const provider = await prepareSearchTokenProviderFromAppRoot(appRoot, { format: 'cjs' })
    expect(provider.id).toBe('open-mercato/postgres')
  })

  it('fails fast with a SearchTokenProviderError when the generated manifest contains a malformed registration', async () => {
    fs.writeFileSync(
      path.join(appRoot, '.mercato', 'generated', 'search-token-providers.generated.ts'),
      'export const searchTokenProviders = [{ id: "acme/broken" }]\n',
      'utf8',
    )

    await expect(
      prepareSearchTokenProviderFromAppRoot(appRoot, { format: 'cjs' }),
    ).rejects.toMatchObject({
      code: 'invalid_registration',
    })
  })
})
