import path from 'node:path'
import { getPathMatch } from 'next/dist/shared/lib/router/utils/path-match'
import {
  PHASE_DEVELOPMENT_SERVER,
  PHASE_PRODUCTION_BUILD,
  PHASE_PRODUCTION_SERVER,
} from 'next/constants'

jest.mock('@open-mercato/telemetry/nextjs-config', () => ({ telemetryServerExternalPackages: [] }), { virtual: true })

type HeaderEntry = { key: string; value: string }
type HeaderRule = { source: string; headers: HeaderEntry[] }
type LoadedNextConfig = { headers: () => Promise<HeaderRule[]> }
type NextConfigFactory = (phase: string) => LoadedNextConfig

const configFiles = {
  app: path.resolve(__dirname, '../../next.config.ts'),
  template: path.resolve(__dirname, '../../../../packages/create-app/template/next.config.ts'),
}

async function loadHeaderRules(
  configFile: string,
  phase: string,
  nodeEnv: string,
  extraEnv: Record<string, string> = {},
): Promise<HeaderRule[]> {
  const previousNodeEnv = process.env.NODE_ENV
  const mutableEnv = process.env as Record<string, string | undefined>
  const previousExtra = Object.fromEntries(Object.keys(extraEnv).map((key) => [key, mutableEnv[key]]))
  mutableEnv.NODE_ENV = nodeEnv
  Object.assign(mutableEnv, extraEnv)
  try {
    let loaded: LoadedNextConfig | undefined
    jest.isolateModules(() => {
      const configModule = require(configFile) as { default: NextConfigFactory }
      loaded = configModule.default(phase)
    })
    if (!loaded) throw new Error('[internal] next.config did not load')
    return await loaded.headers()
  } finally {
    mutableEnv.NODE_ENV = previousNodeEnv
    for (const [key, value] of Object.entries(previousExtra)) {
      if (value === undefined) delete mutableEnv[key]
      else mutableEnv[key] = value
    }
  }
}

function findHeader(rules: HeaderRule[], source: string, key: string): string | undefined {
  const rule = rules.find((entry) => entry.source === source)
  return rule?.headers.find((header) => header.key === key)?.value
}

function effectiveHeader(rules: HeaderRule[], pathname: string, key: string): string | undefined {
  let value: string | undefined
  for (const rule of rules) {
    const matches = getPathMatch(rule.source, { strict: true, removeUnnamedParams: true })(pathname)
    if (!matches) continue
    const header = rule.headers.find((entry) => entry.key === key)
    if (header) value = header.value
  }
  return value
}

const sandboxedFilePaths = [
  '/api/attachments/file/11111111-1111-4111-8111-111111111111',
  '/api/agent_orchestrator/artifacts/file/11111111-1111-4111-8111-111111111111',
  '/api/branding_profiles/logo/11111111-1111-4111-8111-111111111111/light',
  '/api/documents/11111111-1111-4111-8111-111111111111/attachments/22222222-2222-4222-8222-222222222222',
  '/api/forms/submissions/11111111-1111-4111-8111-111111111111/attachments/22222222-2222-4222-8222-222222222222',
  '/api/forms/public/submissions/11111111-1111-4111-8111-111111111111/attachments/22222222-2222-4222-8222-222222222222',
  '/api/forms/public/submissions/11111111-1111-4111-8111-111111111111/pdf',
  '/api/staff/portal/support-tickets/11111111-1111-4111-8111-111111111111/attachments',
  '/api/warranty_claims/portal/attachments',
  '/api/storage-providers/s3/download',
  '/api/storage-providers/public/test-token/lib.mjs',
  '/api/storage-providers/local/objects/download',
]

function frameAncestorsOf(rules: HeaderRule[]): string | undefined {
  const csp = findHeader(rules, '/:path*', 'Content-Security-Policy') ?? ''
  return csp
    .split(';')
    .map((directive) => directive.trim())
    .find((directive) => directive.startsWith('frame-ancestors'))
}

const strictCases: Array<[string, string]> = [
  [PHASE_PRODUCTION_BUILD, 'production'],
  [PHASE_PRODUCTION_BUILD, 'test'],
  [PHASE_PRODUCTION_BUILD, 'development'],
  [PHASE_PRODUCTION_SERVER, 'production'],
  [PHASE_PRODUCTION_SERVER, 'development'],
]

describe.each(Object.entries(configFiles))('%s next.config frame headers', (_label, configFile) => {
  it.each(['development', 'production'])(
    'lets loopback origins frame the app on the development server (NODE_ENV=%s) without X-Frame-Options',
    async (nodeEnv) => {
      const rules = await loadHeaderRules(configFile, PHASE_DEVELOPMENT_SERVER, nodeEnv)

      expect(frameAncestorsOf(rules)).toBe("frame-ancestors 'self' http://localhost:* http://127.0.0.1:*")
      expect(findHeader(rules, '/:path*', 'X-Frame-Options')).toBeUndefined()
      expect(findHeader(rules, '/:path*', 'X-Content-Type-Options')).toBe('nosniff')
    },
  )

  it.each(strictCases)('keeps same-origin framing and X-Frame-Options in %s (NODE_ENV=%s)', async (phase, nodeEnv) => {
    const rules = await loadHeaderRules(configFile, phase, nodeEnv)

    expect(frameAncestorsOf(rules)).toBe("frame-ancestors 'self'")
    expect(findHeader(rules, '/:path*', 'X-Frame-Options')).toBe('SAMEORIGIN')
  })

  describe('guided tour embedding', () => {
    const origins = 'https://studio.example.com,http://localhost:4000'
    const enabledEnv = {
      GUIDED_TOUR_ENABLED: 'true',
      GUIDED_TOUR_EMBEDDED_ENABLED: 'true',
      GUIDED_TOUR_ALLOWED_ORIGINS: origins,
    }

    it('adds the allowed origins and drops X-Frame-Options when both flags are on', async () => {
      const rules = await loadHeaderRules(configFile, PHASE_PRODUCTION_BUILD, 'production', enabledEnv)

      expect(frameAncestorsOf(rules)).toBe("frame-ancestors 'self' https://studio.example.com http://localhost:4000")
      expect(findHeader(rules, '/:path*', 'X-Frame-Options')).toBeUndefined()
    })

    it.each([
      ['only GUIDED_TOUR_ENABLED', { GUIDED_TOUR_ENABLED: 'true', GUIDED_TOUR_ALLOWED_ORIGINS: origins }],
      ['only GUIDED_TOUR_EMBEDDED_ENABLED', { GUIDED_TOUR_EMBEDDED_ENABLED: 'true', GUIDED_TOUR_ALLOWED_ORIGINS: origins }],
    ])('keeps the strict headers with %s', async (_name, env) => {
      const rules = await loadHeaderRules(configFile, PHASE_PRODUCTION_BUILD, 'production', env)

      expect(frameAncestorsOf(rules)).toBe("frame-ancestors 'self'")
      expect(findHeader(rules, '/:path*', 'X-Frame-Options')).toBe('SAMEORIGIN')
    })

    it('combines loopback framing with the allowed origins on the development server', async () => {
      const rules = await loadHeaderRules(configFile, PHASE_DEVELOPMENT_SERVER, 'development', enabledEnv)

      expect(frameAncestorsOf(rules)).toBe(
        "frame-ancestors 'self' http://localhost:* http://127.0.0.1:* https://studio.example.com http://localhost:4000",
      )
      expect(findHeader(rules, '/:path*', 'X-Frame-Options')).toBeUndefined()
    })

    it('keeps the sandboxed file routes on SAMEORIGIN when embedding is on', async () => {
      const rules = await loadHeaderRules(configFile, PHASE_PRODUCTION_BUILD, 'production', enabledEnv)

      expect(findHeader(rules, '/api/attachments/file/:path*', 'X-Frame-Options')).toBe('SAMEORIGIN')
      expect(findHeader(rules, '/api/gateway_autopay/launch', 'X-Frame-Options')).toBe('DENY')
    })
  })

  it.each([PHASE_DEVELOPMENT_SERVER, PHASE_PRODUCTION_BUILD])('keeps the Autopay launch policy in %s', async (phase) => {
    const rules = await loadHeaderRules(configFile, phase, 'production')

    expect(findHeader(rules, '/api/gateway_autopay/launch', 'Content-Security-Policy')).toBe("default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; form-action https:; base-uri 'none'; frame-ancestors 'none'")
    expect(findHeader(rules, '/api/gateway_autopay/launch', 'X-Frame-Options')).toBe('DENY')
  })

  it.each([PHASE_DEVELOPMENT_SERVER, PHASE_PRODUCTION_BUILD])('keeps the attachment download sandbox in %s', async (phase) => {
    const rules = await loadHeaderRules(configFile, phase, 'production')

    expect(findHeader(rules, '/api/attachments/file/:path*', 'Content-Security-Policy')).toBe("default-src 'none'; sandbox")
    expect(findHeader(rules, '/api/attachments/file/:path*', 'X-Frame-Options')).toBe('SAMEORIGIN')
  })

  it.each(sandboxedFilePaths)('keeps the handler sandbox CSP effective for %s (#10615)', async (pathname) => {
    const rules = await loadHeaderRules(configFile, PHASE_PRODUCTION_BUILD, 'production')

    expect(effectiveHeader(rules, pathname, 'Content-Security-Policy')).toBe("default-src 'none'; sandbox")
    expect(effectiveHeader(rules, pathname, 'X-Content-Type-Options')).toBe('nosniff')
  })

  it('keeps the app page CSP on regular pages and JSON API routes', async () => {
    const rules = await loadHeaderRules(configFile, PHASE_PRODUCTION_BUILD, 'production')

    for (const pathname of ['/backend', '/api/agent_orchestrator/runs', '/api/forms/public/submissions/11111111-1111-4111-8111-111111111111/attachments']) {
      expect(effectiveHeader(rules, pathname, 'Content-Security-Policy')).not.toBe("default-src 'none'; sandbox")
    }
  })
})
