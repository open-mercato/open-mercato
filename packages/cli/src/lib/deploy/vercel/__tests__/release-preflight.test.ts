import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runRemotePreflightProbe } from '../release-preflight'

describe('legacy standalone encryption preflight transport', () => {
  let app: string
  beforeEach(async () => {
    app = await mkdtemp(join(tmpdir(), 'om-preview-preflight-'))
    await mkdir(join(app, 'scripts'))
  })
  afterEach(async () => { await rm(app, { recursive: true, force: true }) })

  async function script(source: string) {
    await writeFile(join(app, 'scripts', 'dev-encryption-preflight.mjs'), source)
  }

  it('executes the standalone encryption probe and returns its IPC verdict to the installed compatibility checker', async () => {
    await script(`
      import { realpathSync } from 'node:fs'
      const valid = process.argv[2] === '--encryption-probe' && realpathSync(process.argv[3]) === process.cwd()
        && process.env.LOOKUP_HASH_PEPPER === 'fixture' && !process.env.HOME
        && process.env.TENANT_DATA_ENCRYPTION_DEBUG === 'off'
      process.send(valid ? 'unsupported-store' : 'incorrect-fixture', () => process.exit(0))
    `)
    await expect(runRemotePreflightProbe(app, { LOOKUP_HASH_PEPPER: 'fixture' })).resolves.toBe('unsupported-store')
  })

  it('fails closed on a nonzero exit even when the probe reported success', async () => {
    await script("process.send('verified', () => process.exit(1))")
    await expect(runRemotePreflightProbe(app, {})).rejects.toThrow('did not complete')
  })

  it('terminates stalled probes at the deadline', async () => {
    await script('setInterval(() => {}, 1_000)')
    await expect(runRemotePreflightProbe(app, {}, 100)).rejects.toThrow('did not complete')
  })
})
