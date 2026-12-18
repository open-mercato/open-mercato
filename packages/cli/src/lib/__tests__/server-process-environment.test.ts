import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  LEGACY_NEW_RELIC_AGENT_DEPRECATION_WARNING,
  applyLegacyNewRelicAgentPreload,
  buildServerProcessEnvironment,
  resetLegacyNewRelicWarningForTests,
} from '../server-process-environment'

describe('buildServerProcessEnvironment', () => {
  beforeEach(() => {
    resetLegacyNewRelicWarningForTests()
  })

  it('forces production mode without mutating the input environment', () => {
    const input: NodeJS.ProcessEnv = { NODE_ENV: 'development' }
    const warn = jest.fn()
    const result = buildServerProcessEnvironment(input, warn)
    expect(result.NODE_ENV).toBe('production')
    expect(input.NODE_ENV).toBe('development')
    expect(result.NODE_OPTIONS).toBeUndefined()
    expect(warn).not.toHaveBeenCalled()
  })

  it('strips the mercato server dev marker so server start children are treated as production', () => {
    const input: NodeJS.ProcessEnv = { OM_DEV_SERVER_CHILD: '1' }
    const result = buildServerProcessEnvironment(input, jest.fn())
    expect(result.OM_DEV_SERVER_CHILD).toBeUndefined()
    expect(input.OM_DEV_SERVER_CHILD).toBe('1')
  })

  it('strips a manual newrelic preload when no license key is configured', () => {
    const warn = jest.fn()
    const result = buildServerProcessEnvironment(
      { NODE_OPTIONS: '--max-old-space-size=3072 -r newrelic --require=newrelic' },
      warn,
    )
    expect(result.NODE_OPTIONS).toBe('--max-old-space-size=3072')
    expect(warn).not.toHaveBeenCalled()
  })

  it('keeps preloading the legacy agent when NEW_RELIC_LICENSE_KEY is set and warns about the deprecation', () => {
    const warn = jest.fn()
    const result = buildServerProcessEnvironment(
      { NEW_RELIC_LICENSE_KEY: 'test-license-key', NODE_OPTIONS: '-r newrelic --max-old-space-size=3072' },
      warn,
    )
    expect(result.NODE_OPTIONS).toBe('--max-old-space-size=3072 -r newrelic')
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn).toHaveBeenCalledWith(LEGACY_NEW_RELIC_AGENT_DEPRECATION_WARNING)
    expect(LEGACY_NEW_RELIC_AGENT_DEPRECATION_WARNING).toContain('0.12.0')
    expect(LEGACY_NEW_RELIC_AGENT_DEPRECATION_WARNING).toContain('TELEMETRY_BACKEND=newrelic')
    expect(LEGACY_NEW_RELIC_AGENT_DEPRECATION_WARNING).not.toContain('test-license-key')
  })

  it('warns only once per process across repeated dev-server restarts', () => {
    const warn = jest.fn()
    buildServerProcessEnvironment({ NEW_RELIC_LICENSE_KEY: 'test-license-key' }, warn)
    const second = buildServerProcessEnvironment({ NEW_RELIC_LICENSE_KEY: 'test-license-key' }, warn)
    expect(second.NODE_OPTIONS).toBe('-r newrelic')
    expect(warn).toHaveBeenCalledTimes(1)
  })

  it('appends the legacy preload through the deprecated bridge helper', () => {
    const warn = jest.fn()
    expect(applyLegacyNewRelicAgentPreload('', warn)).toBe('-r newrelic')
    expect(applyLegacyNewRelicAgentPreload('--max-old-space-size=3072', warn)).toBe('--max-old-space-size=3072 -r newrelic')
    expect(warn).toHaveBeenCalledTimes(1)
  })

  it('ignores a whitespace-only license key', () => {
    const warn = jest.fn()
    const result = buildServerProcessEnvironment({ NEW_RELIC_LICENSE_KEY: '   ' }, warn)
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
