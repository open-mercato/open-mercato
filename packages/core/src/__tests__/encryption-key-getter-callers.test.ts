import { globSync, readFileSync } from 'node:fs'
import { join, resolve, sep } from 'node:path'

const repoRoot = resolve(__dirname, '../../../..')

const rawKmsGetterAllowlist = new Map<string, string>([
  ['packages/shared/src/lib/encryption/kms.ts', 'KMS implementations and the resolveReadDeks/resolveWriteDek helpers'],
  ['packages/shared/src/lib/encryption/kms-driver.ts', 'KMS driver host wraps drivers as KmsService implementations'],
  ['packages/shared/src/lib/encryption/tenantDataEncryptionService.ts', 'owns the legacy key cache behind getDek/getWriteDek'],
  ['packages/core/src/modules/auth/cli.ts', 'key rotation reads with an explicitly chosen old key'],
  ['packages/core/src/modules/entities/cli.ts', 'key rotation reads with an explicitly chosen old key'],
  ['packages/core/src/modules/entities/lib/rotate-custom-entity-documents.ts', 'key rotation reads with an explicitly chosen old key'],
  ['packages/enterprise/src/modules/backups/lib/rotation-verification/keys.ts', 'rotation verification pins single-key providers'],
  ['packages/enterprise/src/modules/backups/lib/rotation-verification/postgres-dataset.ts', 'rotation verification pins single-key providers'],
  ['packages/core/src/modules/integrations/lib/credentials-service.ts', 'credentials write key moves to resolveWriteDek in Phase 3'],
  ['packages/core/src/modules/integrations/lib/oauth/pin-tenant-dek.ts', 'pinned write key moves to resolveWriteDek in Phase 3'],
  ['packages/core/src/modules/api_keys/services/apiKeyService.ts', 'API key write key moves to resolveWriteDek in Phase 3'],
  ['packages/core/src/modules/auth/lib/setup-app.ts', 'tenant DEK provisioning moves to resolveWriteDek in Phase 3'],
  ['packages/core/src/modules/directory/commands/tenants.ts', 'tenant DEK provisioning moves to resolveWriteDek in Phase 3'],
  ['scripts/dev-encryption-preflight.mjs', 'standalone preflight script probes key existence without the shared helpers'],
  ['packages/starter/src/encryption-preflight.mjs', 'standalone preflight script probes key existence without the shared helpers'],
  ['packages/create-app/template/scripts/dev-encryption-preflight.mjs', 'standalone preflight script probes key existence without the shared helpers'],
])

const serviceKeyBridge = 'packages/shared/src/lib/encryption/serviceKeys.ts'

function keyGetterUse(names: string): RegExp {
  const member = `(?<!\\bthis)(?:(?:\\?\\.|\\.)\\s*(?:${names})\\b|(?:\\?\\.)?\\[\\s*['"\`](?:${names})['"\`]\\s*\\])`
  const invocation = `\\s*(?:(?:\\?\\.)?\\(|(?:\\?\\.|\\.)\\s*(?:call|apply|bind)\\b)`
  const destructuring = `\\{[^{}=]*\\b(?:${names})\\b[^{}=]*\\}\\s*=(?![=>])`
  return new RegExp(`${member}${invocation}|${destructuring}`)
}

const serviceGetDekCall = keyGetterUse('getDek')
const rawKmsGetterCall = keyGetterUse('getTenantDek|createTenantDek')

function findKeyGetterCalls(source: string): { serviceGetDek: boolean; rawKmsGetter: boolean } {
  return { serviceGetDek: serviceGetDekCall.test(source), rawKmsGetter: rawKmsGetterCall.test(source) }
}

function listProductionFiles(): string[] {
  return globSync([
    '{apps,packages}/*/src/**/*.{ts,tsx,js,jsx,mjs,cjs}',
    'packages/create-app/template/**/*.{ts,tsx,js,jsx,mjs,cjs}',
    'scripts/*.{js,mjs,cjs,ts}',
  ], {
    cwd: repoRoot,
    exclude: [
      '**/node_modules/**',
      '**/dist/**',
      '**/__tests__/**',
      '**/__integration__/**',
      '**/__fixtures__/**',
      '**/__benchmarks__/**',
      '**/*.test.*',
      '**/*.spec.*',
    ],
  }).map((file) => file.split(sep).join('/'))
}

describe('encryption key getter callers', () => {
  it.each([
    ['service.getDek(tenantId)', 'serviceGetDek'],
    ['await encryptionService?.getDek(keyId)', 'serviceGetDek'],
    ['service.getDek?.(tenantId)', 'serviceGetDek'],
    ['kms.getTenantDek(tenantId)', 'rawKmsGetter'],
    ['kms?.createTenantDek?.(tenantId)', 'rawKmsGetter'],
    ['await kms.createTenantDek(tenantId)', 'rawKmsGetter'],
    ["service['getDek'](tenantId)", 'serviceGetDek'],
    ['service?.["getDek"]?.(tenantId)', 'serviceGetDek'],
    ['service.getDek.call(service, tenantId)', 'serviceGetDek'],
    ['const lookup = service.getDek.bind(service)', 'serviceGetDek'],
    ['service.getDek?.apply(service, [tenantId])', 'serviceGetDek'],
    ['const { getDek } = service', 'serviceGetDek'],
    ['const { isEnabled, getDek: lookup } = service', 'serviceGetDek'],
    ['service\n  .getDek(tenantId)', 'serviceGetDek'],
    ["kms['getTenantDek'](tenantId)", 'rawKmsGetter'],
    ['kms.createTenantDek.call(kms, tenantId)', 'rawKmsGetter'],
    ['const { getTenantDek, createTenantDek } = kms', 'rawKmsGetter'],
  ] as const)('flags %s', (source, kind) => {
    expect(findKeyGetterCalls(source)[kind]).toBe(true)
  })

  it.each([
    'this.getDek(tenantId)',
    'const getDek = async () => null; await getDek(tenantId)',
    'async getTenantDek(tenantId) { return this.getTenantDek(tenantId) }',
    '{ getTenantDek: issue, createTenantDek: issue }',
    'service.getWriteDek(tenantId)',
    "this['getDek'](tenantId)",
    'this.getDek.bind(this)',
    'const kms = { getTenantDek, createTenantDek }',
    'const kms: KmsService = { isHealthy, getTenantDek: issue }',
    'jest.fn(async ({ getTenantDek }) => getTenantDek)',
    'if (typeof kms.getTenantDek === "function") return null',
    'service.getDekCount(tenantId)',
  ])('does not flag %s', (source) => {
    expect(findKeyGetterCalls(source)).toEqual({ serviceGetDek: false, rawKmsGetter: false })
  })

  it('keeps in-repo production code off getDek() and the raw KmsService getters', () => {
    const files = listProductionFiles()
    expect(files).toContain('packages/shared/src/lib/encryption/kms.ts')
    expect(files).toContain('scripts/dev-encryption-preflight.mjs')
    const violations: string[] = []
    for (const file of files) {
      const source = readFileSync(join(repoRoot, file), 'utf8')
      if (!source.includes('Dek')) continue
      const found = findKeyGetterCalls(source)
      if (found.serviceGetDek && file !== serviceKeyBridge) violations.push(`${file}: getDek()`)
      if (found.rawKmsGetter && !rawKmsGetterAllowlist.has(file)) violations.push(`${file}: raw KmsService getter`)
    }
    expect(violations).toEqual([])
  })

  it('lists only files that still call a raw KmsService getter', () => {
    const stale = [...rawKmsGetterAllowlist.keys()].filter((file) => {
      const source = readFileSync(join(repoRoot, file), 'utf8')
      return !findKeyGetterCalls(source).rawKmsGetter
    })
    expect(stale).toEqual([])
  })
})
