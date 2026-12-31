import path from 'node:path'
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

async function loadHeaderRules(configFile: string, phase: string, nodeEnv: string): Promise<HeaderRule[]> {
  const previousNodeEnv = process.env.NODE_ENV
  const mutableEnv = process.env as Record<string, string | undefined>
  mutableEnv.NODE_ENV = nodeEnv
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
  }
}

function findHeader(rules: HeaderRule[], source: string, key: string): string | undefined {
  const rule = rules.find((entry) => entry.source === source)
  return rule?.headers.find((header) => header.key === key)?.value
}

<<<<<<< HEAD
=======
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

>>>>>>> 0a35947343 (fix(attachments): enforce octet-stream and sandbox CSP on storage-provider reads (#13959) (#14417))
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

  it.each([
    '/api/forms/submissions/:submissionId/attachments/:attachmentId',
    '/api/forms/public/submissions/:submissionId/attachments/:attachmentId',
  ])('preserves the forms download sandbox after global headers for %s', async (source) => {
    for (const phase of [PHASE_DEVELOPMENT_SERVER, PHASE_PRODUCTION_BUILD, PHASE_PRODUCTION_SERVER]) {
      const rules = await loadHeaderRules(configFile, phase, 'production')

      expect(findHeader(rules, source, 'Content-Security-Policy')).toBe("default-src 'none'; sandbox")
      expect(findHeader(rules, source, 'X-Content-Type-Options')).toBe('nosniff')
      expect(findHeader(rules, source, 'X-Frame-Options')).toBe('SAMEORIGIN')
      expect(rules.findIndex((rule) => rule.source === source)).toBeGreaterThan(
        rules.findIndex((rule) => rule.source === '/:path*'),
      )
    }
  })
})
