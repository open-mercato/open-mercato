import path from 'node:path'

jest.mock('@open-mercato/telemetry/nextjs-config', () => ({ telemetryServerExternalPackages: [] }), { virtual: true })

type HeaderRule = { source: string; headers: Array<{ key: string; value: string }> }
type LoadedNextConfig = { headers: () => Promise<HeaderRule[]> }

const configFiles = {
  app: path.resolve(__dirname, '../../next.config.ts'),
  template: path.resolve(__dirname, '../../../../packages/create-app/template/next.config.ts'),
}

async function loadHeaderRules(configFile: string, nodeEnv: string): Promise<HeaderRule[]> {
  const previousNodeEnv = process.env.NODE_ENV
  const mutableEnv = process.env as Record<string, string | undefined>
  mutableEnv.NODE_ENV = nodeEnv
  try {
    let loaded: LoadedNextConfig | undefined
    jest.isolateModules(() => {
      loaded = (require(configFile) as { default: LoadedNextConfig }).default
    })
    if (!loaded) throw new Error('[internal] next.config did not load')
    return await loaded.headers()
  } finally {
    mutableEnv.NODE_ENV = previousNodeEnv
  }
}

const downloadSources = [
  '/api/attachments/file/:path*',
  '/api/forms/submissions/:submissionId/attachments/:attachmentId',
  '/api/forms/public/submissions/:submissionId/attachments/:attachmentId',
]

const cases = downloadSources.flatMap((source) =>
  ['development', 'production'].map((nodeEnv) => [source, nodeEnv]),
)

describe.each(Object.entries(configFiles))('%s download response security', (_label, configFile) => {
  it.each(cases)('preserves the sandbox after global headers for %s in %s', async (source, nodeEnv) => {
    const rules = await loadHeaderRules(configFile, nodeEnv)
    const downloadRule = rules.find((rule) => rule.source === source)
    const headers = new Headers(downloadRule?.headers.map((header): [string, string] => [header.key, header.value]))

    expect(headers.get('content-security-policy')).toBe("default-src 'none'; sandbox")
    expect(headers.get('x-content-type-options')).toBe('nosniff')
    expect(headers.get('x-frame-options')).toBe('SAMEORIGIN')
    expect(rules.findIndex((rule) => rule.source === source)).toBeGreaterThan(
      rules.findIndex((rule) => rule.source === '/:path*'),
    )
  })
})
