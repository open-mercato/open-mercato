import { buildNextDevArgs, resolveNextDevBundler } from '../next-dev-bundler'

describe('Next.js dev bundler selection', () => {
  it('uses Turbopack and loopback hostname by default', () => {
    expect(resolveNextDevBundler({})).toBe('turbopack')
    expect(buildNextDevArgs('/app/node_modules/next/dist/bin/next', {}).args).toEqual([
      '/app/node_modules/next/dist/bin/next',
      'dev',
      '--turbopack',
      '--hostname',
      '127.0.0.1',
    ])
  })

  it('supports the Webpack fallback and explicit hostname override', () => {
    const result = buildNextDevArgs('/app/node_modules/next/dist/bin/next', {
      OM_DEV_BUNDLER: 'webpack',
      OM_DEV_HOSTNAME: '0.0.0.0',
    })

    expect(result).toEqual({
      args: ['/app/node_modules/next/dist/bin/next', 'dev', '--webpack', '--hostname', '0.0.0.0'],
      bundler: 'webpack',
    })
  })

  it('falls back to the safe default for unknown values', () => {
    expect(resolveNextDevBundler({ OM_DEV_BUNDLER: 'unknown' })).toBe('turbopack')
  })
})
