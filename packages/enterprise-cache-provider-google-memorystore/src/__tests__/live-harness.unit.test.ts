import { readFileSync } from 'node:fs'
import path from 'node:path'
import { defineLiveHarnessReadinessSuite } from '@open-mercato/enterprise-cache-provider-managed-kit/testing/live-readiness'
import { LIVE_PROFILES } from '../../test-support/live-profiles'

const packageDir = path.resolve(__dirname, '../..')

defineLiveHarnessReadinessSuite({ packageDir, profiles: LIVE_PROFILES })

describe('google memorystore test:live script', () => {
  it('launches Jest with --experimental-vm-modules so google-auth-library dynamic imports succeed', () => {
    const manifest = JSON.parse(readFileSync(path.join(packageDir, 'package.json'), 'utf8')) as {
      scripts?: Record<string, string>
    }
    expect(manifest.scripts?.['test:live']).toContain('--experimental-vm-modules')
  })
})
