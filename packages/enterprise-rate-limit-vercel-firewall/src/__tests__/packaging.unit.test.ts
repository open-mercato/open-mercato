import fs from 'node:fs'
import path from 'node:path'

describe('Commercial packaging and OSS isolation', () => {
  const repoRoot = path.resolve(__dirname, '../../../..')

  it('enforces Enterprise manifest metadata, restricted exports, and zero leakage into OSS or template', () => {
    const pkg = JSON.parse(
      fs.readFileSync(path.join(repoRoot, 'packages/enterprise-rate-limit-vercel-firewall/package.json'), 'utf8'),
    )
    expect(pkg.private).toBe(true)
    expect(pkg.license).toBe('SEE LICENSE IN LICENSE.md')
    expect(pkg.publishConfig).toEqual({ access: 'restricted' })
    expect(Object.keys(pkg.exports).sort()).toEqual(['.', './package.json', './registration'])
    expect(pkg.openMercato?.rateLimitAdmissionProvider).toEqual({
      contractVersion: 1,
      id: 'open-mercato/vercel-firewall',
      edition: 'enterprise',
    })
    expect(pkg.dependencies['@vercel/firewall']).toBe('1.2.6')
    expect(pkg.dependencies.ioredis).toBeUndefined()

    // Zero leakage into OSS packages, default app, or create-app template
    const ossManifests = [
      'packages/shared/package.json',
      'packages/core/package.json',
      'packages/cli/package.json',
      'packages/enterprise/package.json',
      'apps/mercato/package.json',
      'packages/create-app/template/package.json.template',
    ]
    for (const rel of ossManifests) {
      const content = fs.readFileSync(path.join(repoRoot, rel), 'utf8')
      expect(content).not.toContain('@open-mercato/enterprise-rate-limit-vercel-firewall')
      expect(content).not.toContain('@vercel/firewall')
    }
  })
})
