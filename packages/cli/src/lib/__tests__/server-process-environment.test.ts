import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildServerProcessEnvironment } from '../server-process-environment'

describe('buildServerProcessEnvironment', () => {
  it('forces production mode without mutating the input environment', () => {
    const input: NodeJS.ProcessEnv = { NODE_ENV: 'development' }
    const result = buildServerProcessEnvironment(input)
    expect(result.NODE_ENV).toBe('production')
    expect(input.NODE_ENV).toBe('development')
    expect(result.NODE_OPTIONS).toBeUndefined()
  })

  it('strips the mercato server dev marker so server start children are treated as production', () => {
    const input: NodeJS.ProcessEnv = { OM_DEV_SERVER_CHILD: '1' }
    const result = buildServerProcessEnvironment(input)
    expect(result.OM_DEV_SERVER_CHILD).toBeUndefined()
    expect(input.OM_DEV_SERVER_CHILD).toBe('1')
  })

  it('does not auto-preload newrelic when NEW_RELIC_LICENSE_KEY is set', () => {
    const result = buildServerProcessEnvironment({
      NEW_RELIC_LICENSE_KEY: 'test-license-key',
      NODE_OPTIONS: '--max-old-space-size=3072',
    })
    expect(result.NODE_OPTIONS).toBe('--max-old-space-size=3072')
  })

  it('does not add NODE_OPTIONS when NEW_RELIC_LICENSE_KEY is set without NODE_OPTIONS', () => {
    const result = buildServerProcessEnvironment({
      NEW_RELIC_LICENSE_KEY: 'test-license-key',
    })
    expect(result.NODE_OPTIONS).toBeUndefined()
  })

  it('preserves operator-configured NODE_OPTIONS including manual newrelic preloads', () => {
    const result = buildServerProcessEnvironment({
      NODE_OPTIONS: '--max-old-space-size=3072 -r newrelic --require=newrelic',
    })
    expect(result.NODE_OPTIONS).toBe('--max-old-space-size=3072 -r newrelic --require=newrelic')
  })

  it('accepts the deprecated optional warn parameter as a no-op for backward compatibility', () => {
    const warn = jest.fn()
    const result = buildServerProcessEnvironment(
      { NEW_RELIC_LICENSE_KEY: 'test-license-key', NODE_ENV: 'development' },
      warn,
    )
    expect(result.NODE_ENV).toBe('production')
    expect(result.NODE_OPTIONS).toBeUndefined()
    expect(warn).not.toHaveBeenCalled()
  })
})

it.each(['.env.production', '.env.production.local'])('prevents Next from restoring the dev key escape from %s', fileName => {
  const directory = mkdtempSync(join(tmpdir(), 'om-next-env-'))
  try {
    writeFileSync(join(directory, fileName), 'OM_ALLOW_PUBLISHED_DEV_KEY=1\nOM_TEST_ENV_LOADED=yes\n')
    const env = buildServerProcessEnvironment({ OM_ALLOW_PUBLISHED_DEV_KEY: '1' })
    const script = [
      "require(process.argv[1]).loadEnvConfig(process.cwd(), false)",
      "process.stdout.write(JSON.stringify([process.env.OM_TEST_ENV_LOADED, process.env.OM_ALLOW_PUBLISHED_DEV_KEY]))",
    ].join(';')
    const result = execFileSync(process.execPath, ['-e', script, require.resolve('@next/env')], {
      cwd: directory, env, encoding: 'utf8', timeout: 10000,
    })
    expect(JSON.parse(result)).toEqual(['yes', '0'])
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})
