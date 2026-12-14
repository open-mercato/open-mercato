import fs from 'node:fs'
import path from 'node:path'
import {
  defineKmsDriverRegistration,
  validateKmsDriverRegistrations,
} from '@open-mercato/shared/lib/encryption/kms-driver'

const REPO_ROOT = path.resolve(__dirname, '../../../../../..')

function readJson(relPath: string): Record<string, unknown> {
  return JSON.parse(fs.readFileSync(path.join(REPO_ROOT, relPath), 'utf8')) as Record<string, unknown>
}

function allDeps(pkg: Record<string, unknown>): string[] {
  const sections = ['dependencies', 'peerDependencies', 'optionalDependencies'] as const
  const names: string[] = []
  for (const section of sections) {
    const record = pkg[section]
    if (record && typeof record === 'object') {
      names.push(...Object.keys(record as Record<string, unknown>))
    }
  }
  return names
}

const FORBIDDEN_IN_STOCK = [
  '@open-mercato/kms-driver-openbao',
  '@open-mercato/enterprise-kms-driver-aws',
  '@open-mercato/enterprise-kms-driver-gcp',
  '@open-mercato/enterprise-kms-driver-azure',
  '@aws-sdk/client-kms',
  '@google-cloud/kms',
  '@azure/keyvault-keys',
]

describe('KMS driver package isolation and static metadata contract', () => {
  it('keeps optional OpenBao and Enterprise cloud KMS packages and SDKs out of stock OSS and Enterprise packages', () => {
    const stockManifests = [
      'packages/shared/package.json',
      'packages/core/package.json',
      'packages/enterprise/package.json',
      'apps/mercato/package.json',
    ]
    for (const relPath of stockManifests) {
      const deps = allDeps(readJson(relPath))
      for (const forbidden of FORBIDDEN_IN_STOCK) {
        expect({ manifest: relPath, forbidden, present: deps.includes(forbidden) }).toEqual({
          manifest: relPath,
          forbidden,
          present: false,
        })
      }
    }
    const templatePkgText = fs.readFileSync(
      path.join(REPO_ROOT, 'packages/create-app/template/package.json.template'),
      'utf8',
    )
    for (const forbidden of FORBIDDEN_IN_STOCK) {
      expect(templatePkgText).not.toContain(forbidden)
    }
  })

  it('registers all five first-party KMS drivers via static package.json metadata without evaluating loaders', () => {
    const manifests = [
      { path: 'packages/kms-driver-vault/package.json', id: 'open-mercato/vault', edition: 'oss' },
      { path: 'packages/kms-driver-openbao/package.json', id: 'open-mercato/openbao', edition: 'oss' },
      { path: 'packages/enterprise-kms-driver-aws/package.json', id: 'open-mercato/aws-kms', edition: 'enterprise' },
      { path: 'packages/enterprise-kms-driver-gcp/package.json', id: 'open-mercato/gcp-kms', edition: 'enterprise' },
      { path: 'packages/enterprise-kms-driver-azure/package.json', id: 'open-mercato/azure-key-vault', edition: 'enterprise' },
    ]
    const loaders = manifests.map(() => jest.fn())
    const registrations = manifests.map((item, idx) =>
      defineKmsDriverRegistration({
        packageMetadata: readJson(item.path),
        load: loaders[idx] as never,
        settings: () => ({}),
      }),
    )

    const validated = validateKmsDriverRegistrations(registrations)
    expect(validated.map((entry) => ({ id: entry.id, edition: entry.edition }))).toEqual(
      manifests.map(({ id, edition }) => ({ id, edition })),
    )
    for (const loader of loaders) {
      expect(loader).not.toHaveBeenCalled()
    }
  })
})
