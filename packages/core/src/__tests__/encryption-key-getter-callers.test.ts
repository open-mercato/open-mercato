import { globSync, readFileSync } from 'node:fs'
import { join, resolve, sep } from 'node:path'

const repoRoot = resolve(__dirname, '../../../..')

const rawKmsGetterAllowlist = new Map<string, string>([
  ['packages/shared/src/lib/encryption/kms.ts', 'KMS implementations and the resolveReadDeks/resolveWriteDek helpers'],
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

const serviceGetDekCall = /(?<!\bthis)(?:\?\.|\.)getDek(?:\?\.)?\(/
const rawKmsGetterCall = /(?<!\bthis)(?:\?\.|\.)(?:getTenantDek|createTenantDek)(?:\?\.)?\(/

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
  ] as const)('flags %s', (source, kind) => {
    expect(findKeyGetterCalls(source)[kind]).toBe(true)
  })

  it.each([
    'this.getDek(tenantId)',
    'const getDek = async () => null; await getDek(tenantId)',
    'async getTenantDek(tenantId) { return this.getTenantDek(tenantId) }',
    '{ getTenantDek: issue, createTenantDek: issue }',
    'service.getWriteDek(tenantId)',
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
      if (found.serviceGetDek) violations.push(`${file}: getDek()`)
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
