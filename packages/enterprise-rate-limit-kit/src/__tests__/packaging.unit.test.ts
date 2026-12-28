import fs from 'node:fs'
import path from 'node:path'
import { runLiveSandboxQualification } from '../../test-support'

const REPO_ROOT = path.resolve(__dirname, '../../../..')

const ENTERPRISE_RATE_LIMIT_PACKAGES = [
  { dir: 'packages/enterprise-rate-limit-kit', providerId: null, expectsIoredisDep: false },
  { dir: 'packages/enterprise-rate-limit-aws-elasticache', providerId: 'open-mercato/aws-elasticache', expectsIoredisDep: true },
  { dir: 'packages/enterprise-rate-limit-google-memorystore', providerId: 'open-mercato/google-memorystore', expectsIoredisDep: true },
  { dir: 'packages/enterprise-rate-limit-azure-managed-redis', providerId: 'open-mercato/azure-managed-redis', expectsIoredisDep: true },
  { dir: 'packages/enterprise-rate-limit-cloudflare-durable-objects', providerId: 'open-mercato/cloudflare-durable-objects', expectsIoredisDep: false },
  { dir: 'packages/enterprise-rate-limit-vercel-upstash', providerId: 'open-mercato/vercel-upstash', expectsIoredisDep: false },
] as const

const OSS_MANIFESTS = [
  'packages/shared/package.json',
  'packages/core/package.json',
  'packages/cli/package.json',
  'packages/enterprise/package.json',
  'apps/mercato/package.json',
  'packages/create-app/template/package.json.template',
] as const

const COMMERCIAL_CLOUD_SDKS = [
  '@aws-sdk/credential-provider-node',
  '@smithy/signature-v4',
  'google-auth-library',
  '@azure/identity',
  '@upstash/redis',
] as const

describe('Enterprise rate-limit packaging isolation & commercial boundary', () => {
  it('enforces private/restricted Enterprise metadata, @types/node in dependencies, and zero ioredis in kit root / Cloudflare / Vercel', () => {
    for (const entry of ENTERPRISE_RATE_LIMIT_PACKAGES) {
      const pkgDir = path.join(REPO_ROOT, entry.dir)
      const pkg = JSON.parse(fs.readFileSync(path.join(pkgDir, 'package.json'), 'utf8'))

      expect(pkg.private).toBe(true)
      expect(pkg.license).toBe('SEE LICENSE IN LICENSE.md')
      expect(pkg.publishConfig).toEqual({ access: 'restricted' })
      expect(fs.existsSync(path.join(pkgDir, 'LICENSE.md'))).toBe(true)
      expect(pkg.dependencies?.['@types/node']).toBeDefined()

      if (entry.expectsIoredisDep) {
        expect(pkg.dependencies?.ioredis).toBeDefined()
      } else {
        expect(pkg.dependencies?.ioredis).toBeUndefined()
      }

      if (entry.providerId) {
        expect(pkg.openMercato?.rateLimitProvider).toEqual({
          contractVersion: 1,
          id: entry.providerId,
          edition: 'enterprise',
        })
        expect(Object.keys(pkg.exports).sort()).toEqual(['.', './package.json', './registration'])
        expect(fs.existsSync(path.join(pkgDir, 'RUNBOOK.md'))).toBe(true)
      } else {
        expect(pkg.openMercato).toBeUndefined()
        expect(Object.keys(pkg.exports).sort()).toEqual(['.', './package.json', './resp'])
        expect(pkg.peerDependenciesMeta?.ioredis?.optional).toBe(true)
      }
    }
  })

  it('prevents OSS packages, apps/mercato, and create-app template from depending on any @open-mercato/enterprise-rate-limit-* package or commercial cloud SDK', () => {
    for (const relPath of OSS_MANIFESTS) {
      const fullPath = path.join(REPO_ROOT, relPath)
      expect(fs.existsSync(fullPath)).toBe(true)
      const raw = fs.readFileSync(fullPath, 'utf8').replaceAll('{{PACKAGE_VERSION}}', '0.11.0')
      const pkg = JSON.parse(raw)
      const allDeps = {
        ...(pkg.dependencies ?? {}),
        ...(pkg.devDependencies ?? {}),
        ...(pkg.optionalDependencies ?? {}),
        ...(pkg.peerDependencies ?? {}),
      }
      const leakedEnterprise = Object.keys(allDeps).filter((dep) => dep.startsWith('@open-mercato/enterprise-rate-limit-'))
      expect(leakedEnterprise).toEqual([])
      const leakedSdks = Object.keys(allDeps).filter((dep) =>
        (COMMERCIAL_CLOUD_SDKS as ReadonlyArray<string>).includes(dep),
      )
      expect(leakedSdks).toEqual([])
    }
  })

  it('ships stock memory and redis rate-limit providers as public MIT OSS packages', () => {
    for (const [dir, id] of [
      ['packages/rate-limit-provider-memory', 'open-mercato/memory'],
      ['packages/rate-limit-provider-redis', 'open-mercato/redis'],
    ] as const) {
      const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, dir, 'package.json'), 'utf8'))
      expect(pkg.private).toBeUndefined()
      expect(pkg.license).toBe('MIT')
      expect(pkg.publishConfig).toEqual({ access: 'public' })
      expect(pkg.openMercato?.rateLimitProvider).toEqual({
        contractVersion: 1,
        id,
        edition: 'oss',
      })
    }
  })

  it('records blocked status (never passed) in redacted live qualification when sandbox credentials are absent', async () => {
    const record = await runLiveSandboxQualification({
      providerId: 'open-mercato/aws-elasticache',
      profileId: 'aws-valkey-standalone-iam',
      packageVersion: '0.11.0',
      engineVersion: 'valkey-8',
      blockedReason: 'No live AWS sandbox credentials configured (token=secret123)',
    })
    expect(record.status).toBe('blocked')
    expect(record.reason).not.toContain('secret123')
    expect(record.reason).toContain('[redacted]')
  })
})
