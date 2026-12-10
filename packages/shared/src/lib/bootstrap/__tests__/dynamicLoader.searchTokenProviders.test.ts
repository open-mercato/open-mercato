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

    resetSearchTokenProviderRegistryForTests()
    const provider = await prepareSearchTokenProviderFromAppRoot(appRoot, { format: 'cjs' })
    expect(provider.id).toBe('open-mercato/postgres')
  })

  it('loads a valid non-empty registration through prepareSearchTokenProviderFromAppRoot and overrides prior registrations', async () => {
    const providerPkg = JSON.parse(
      fs.readFileSync(
        path.resolve(__dirname, '../../../../../search-token-provider-postgres/package.json'),
        'utf8',
      ),
    ) as { version: string }

    fs.writeFileSync(
      path.join(appRoot, '.mercato', 'generated', 'search-token-providers.generated.ts'),
      [
        'export const searchTokenProviders = [{',
        '  contractVersion: 1,',
        '  id: "open-mercato/postgres",',
        '  edition: "oss",',
        '  packageName: "@open-mercato/search-token-provider-postgres",',
        `  packageVersion: ${JSON.stringify(providerPkg.version)},`,
        '  load: async () => ({',
        '    contractVersion: 1,',
        '    id: "open-mercato/postgres",',
        '    edition: "oss",',
        `    packageVersion: ${JSON.stringify(providerPkg.version)},`,
        '    settingsSchema: { safeParse: (v: unknown) => ({ success: true, data: v ?? {} }) },',
        '    create: () => ({ id: "open-mercato/postgres", contractVersion: 1, __fromManifest: true }),',
        '  }),',
        '  settings: () => ({}),',
        '}]',
      ].join('\n'),
      'utf8',
    )

    // Pre-populate empty registrations first to verify prepareSearchTokenProviderFromAppRoot
    // clears stale registrations when installing the manifest loader.
    const emptyAppRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'om-empty-manifest-'))
    try {
      const emptyRegistrations = await loadSearchTokenProviderManifestFromAppRoot(emptyAppRoot)
      expect(emptyRegistrations).toEqual([])
    } finally {
      fs.rmSync(emptyAppRoot, { recursive: true, force: true })
    }

    const provider = await prepareSearchTokenProviderFromAppRoot(appRoot, { format: 'cjs' })
    expect(provider.id).toBe('open-mercato/postgres')
    expect((provider as unknown as { __fromManifest?: boolean }).__fromManifest).toBe(true)
    expect(getPreparedSearchTokenProviderId()).toBe('open-mercato/postgres')
  })

  it('rejects a non-array searchTokenProviders export in loadSearchTokenProviderManifestFromAppRoot without falling back', async () => {
    fs.writeFileSync(
      path.join(appRoot, '.mercato', 'generated', 'search-token-providers.generated.ts'),
      'export const searchTokenProviders = { broken: true }\n',
      'utf8',
    )

    await expect(
      loadSearchTokenProviderManifestFromAppRoot(appRoot, { format: 'cjs' }),
    ).rejects.toMatchObject({
      code: 'invalid_registration',
    })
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

  it('preserves typed SearchTokenProviderError codes thrown during manifest evaluation instead of wrapping as load_failed', async () => {
    fs.writeFileSync(
      path.join(appRoot, '.mercato', 'generated', 'search-token-providers.generated.ts'),
      [
        'const err = Object.assign(new Error("[internal] Reserved search-token provider id."), {',
        '  name: "SearchTokenProviderError",',
        '  code: "reserved_id",',
        '  issues: [],',
        '})',
        'throw err',
      ].join('\n'),
      'utf8',
    )

    await expect(
      loadSearchTokenProviderManifestFromAppRoot(appRoot, { format: 'cjs' }),
    ).rejects.toMatchObject({
      name: 'SearchTokenProviderError',
      code: 'reserved_id',
    })
  })
})
