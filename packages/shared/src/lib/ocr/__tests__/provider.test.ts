/** @jest-environment node */

import { z } from 'zod'
import {
  assertEnterpriseOcrProviderEnabled,
  buildAllowlistedCliEnv,
  closeManagedOcrProvider,
  DEFAULT_OCR_PROVIDER_ID,
  defineOcrProvider,
  defineOcrProviderRegistration,
  ENTERPRISE_OCR_MODULES_ENV,
  extensionForOcrMediaType,
  getOcrDeploymentSnapshot,
  isLoopbackUrl,
  isOcrProviderError,
  mapHttpStatusToOcrError,
  normalizeRecognizedText,
  OCR_PROVIDER_CONTRACT_VERSION,
  OCR_PROVIDER_ENV,
  ocrOutboundFetch,
  probeManagedOcrProvider,
  readBoundedResponseText,
  readSelectedOcrProvider,
  resetOcrProviderRuntimeForTests,
  resolveManagedOcrProvider,
  setOcrProviderRegistrations,
  validateCliIdentifier,
  validateOcrImageInput,
  withPrivateOcrTempImage,
} from '../provider'
import { CONFORMANCE_SAMPLE_PNG, verifyOcrProviderConformance } from '../conformance'
import fs from 'node:fs'

const mockReportError = jest.fn()
jest.mock('../../telemetry/runtime', () => ({
  ...jest.requireActual('../../telemetry/runtime'),
  getTelemetryRuntime: () => ({ reportError: mockReportError }),
}))

function createFakeProviderDef(overrides: Partial<Parameters<typeof defineOcrProvider>[0]> = {}) {
  return defineOcrProvider({
    contractVersion: OCR_PROVIDER_CONTRACT_VERSION,
    id: 'open-mercato/fake',
    edition: 'oss',
    label: 'Fake OCR',
    processingLocation: 'on-host',
    acceptsPartitionModelOverride: false,
    supportedMediaTypes: ['image/png', 'image/jpeg'],
    settingsSchema: z.object({ token: z.string().min(1) }),
    create: (settings) => ({
      id: 'open-mercato/fake',
      label: 'Fake OCR',
      processingLocation: 'on-host',
      acceptsPartitionModelOverride: false,
      supportedMediaTypes: ['image/png', 'image/jpeg'],
      async probe() {
        if (settings.token === 'fail-probe') {
          throw new Error('probe failed')
        }
      },
      async recognizePage(input) {
        validateOcrImageInput(input, ['image/png', 'image/jpeg'])
        return { text: normalizeRecognizedText(`  Recognized with ${settings.token}  `, input.maxOutputChars) }
      },
    }),
    ...overrides,
  })
}

const FAKE_PACKAGE_META = {
  name: '@open-mercato/ocr-provider-fake',
  version: '0.11.0',
  openMercato: {
    ocrProvider: {
      contractVersion: 1,
      id: 'open-mercato/fake',
      edition: 'oss',
      label: 'Fake OCR',
      processingLocation: 'on-host',
      acceptsPartitionModelOverride: false,
    },
  },
}

describe('shared OCR provider contract and runtime', () => {
  afterEach(async () => {
    await resetOcrProviderRuntimeForTests()
    mockReportError.mockClear()
  })

  it('keeps bounded OCR response reads compatible with existing text and errors', async () => {
    await expect(readBoundedResponseText(new Response('a€'), 1024)).resolves.toBe('a€')
    const oversized = new Response('é'.repeat(513))
    await expect(readBoundedResponseText(oversized, 1024)).rejects.toMatchObject({
      code: 'transient',
      message: '[ocr] Provider response exceeded maximum allowed size.',
    })
  })

  it('parses OM_DOCUMENT_OCR_PROVIDER selection modes strictly', () => {
    expect(readSelectedOcrProvider({})).toEqual({ kind: 'default' })
    expect(readSelectedOcrProvider({ [OCR_PROVIDER_ENV]: 'off' })).toEqual({ kind: 'off' })
    expect(readSelectedOcrProvider({ [OCR_PROVIDER_ENV]: 'OFF' })).toEqual({ kind: 'off' })
    expect(readSelectedOcrProvider({ [OCR_PROVIDER_ENV]: 'open-mercato/ollama' })).toEqual({
      kind: 'explicit',
      id: 'open-mercato/ollama',
    })
    expect(() => readSelectedOcrProvider({ [OCR_PROVIDER_ENV]: '   ' })).toThrow(/empty/i)
    expect(() => readSelectedOcrProvider({ [OCR_PROVIDER_ENV]: '../evil' })).toThrow(/registered provider id/i)
  })

  it('enforces reserved open-mercato/ namespace and duplicate id checks', () => {
    expect(() =>
      defineOcrProviderRegistration({
        packageMetadata: {
          name: 'third-party-ocr',
          openMercato: { ocrProvider: { contractVersion: 1, id: 'open-mercato/hijack', edition: 'oss' } },
        },
        load: async () => createFakeProviderDef(),
        settings: () => ({}),
      }),
    ).toThrow(/reserved/i)

    const reg = defineOcrProviderRegistration({
      packageMetadata: FAKE_PACKAGE_META,
      load: async () => createFakeProviderDef(),
      settings: () => ({ token: 'ok' }),
    })
    expect(() => setOcrProviderRegistrations([reg, reg])).toThrow(/more than once/i)
  })

  it('resolves explicit provider without touching OpenAI, and handles off and missing providers cleanly', async () => {
    const fakeDef = createFakeProviderDef()
    const openaiLoaded = jest.fn()
    setOcrProviderRegistrations([
      defineOcrProviderRegistration({
        packageMetadata: {
          name: '@open-mercato/ocr-provider-openai',
          version: '0.11.0',
          openMercato: { ocrProvider: { contractVersion: 1, id: DEFAULT_OCR_PROVIDER_ID, edition: 'oss' } },
        },
        load: async () => {
          openaiLoaded()
          return createFakeProviderDef({ id: DEFAULT_OCR_PROVIDER_ID })
        },
        settings: () => ({ token: 'openai' }),
      }),
      defineOcrProviderRegistration({
        packageMetadata: FAKE_PACKAGE_META,
        load: async () => fakeDef,
        settings: () => ({ token: 'local-secret' }),
      }),
    ])

    const explicit = await resolveManagedOcrProvider({
      [OCR_PROVIDER_ENV]: 'open-mercato/fake',
      OPENAI_API_KEY: 'sk-should-not-be-used',
    })
    expect(explicit.kind).toBe('provider')
    expect(openaiLoaded).not.toHaveBeenCalled()
    if (explicit.kind === 'provider') {
      expect(explicit.snapshot.processingLocation).toBe('on-host')
      expect(explicit.provenance).toEqual({ providerId: 'open-mercato/fake', packageVersion: '0.11.0' })
    }

    const off = await resolveManagedOcrProvider({
      [OCR_PROVIDER_ENV]: 'off',
      OPENAI_API_KEY: 'sk-should-not-be-used',
    })
    expect(off.kind).toBe('off')
    expect(off.snapshot.status).toBe('disabled')
    expect(off.snapshot.reasonCode).toBe('disabled_by_operator')

    const missing = await resolveManagedOcrProvider({ [OCR_PROVIDER_ENV]: 'open-mercato/missing' })
    expect(missing.kind).toBe('unavailable')
    if (missing.kind === 'unavailable') {
      expect(missing.error.code).toBe('not_registered')
      expect(missing.snapshot.reasonCode).toBe('not_registered')
    }

    const probeOk = await probeManagedOcrProvider({ [OCR_PROVIDER_ENV]: 'open-mercato/fake' })
    expect(probeOk).toEqual({ ok: true, status: 'ready', providerId: 'open-mercato/fake', reasonCode: null })

    await closeManagedOcrProvider()
  })

  it.each([
    ['synchronous', () => { throw new Error('synthetic provider credential') }],
    ['asynchronous', async () => { throw new Error('synthetic provider credential') }],
  ] as const)('reports a %s provider-close failure without surfacing provider error content', async (_mode, fail) => {
    const definition = createFakeProviderDef()
    const close = jest.fn(fail)
    const provider = createFakeProviderDef({
      create: async (settings, host) => ({ ...await definition.create(settings, host), close }),
    })
    setOcrProviderRegistrations([
      defineOcrProviderRegistration({
        packageMetadata: FAKE_PACKAGE_META,
        load: async () => provider,
        settings: () => ({ token: 'test' }),
      }),
    ])
    await expect(resolveManagedOcrProvider({ [OCR_PROVIDER_ENV]: provider.id })).resolves.toMatchObject({ kind: 'provider' })
    await expect(closeManagedOcrProvider()).resolves.toBeUndefined()
    await expect(closeManagedOcrProvider()).resolves.toBeUndefined()
    expect(close).toHaveBeenCalledTimes(1)
    expect(mockReportError).toHaveBeenCalledTimes(1)
    expect(mockReportError).toHaveBeenCalledWith(new Error('[internal] Failed to close OCR provider cleanly'), {
      module: 'shared',
      code: 'shared.ocr_provider_close_failed',
      attributes: { providerId: provider.id },
    })
  })

  it('produces legacy ready snapshot when no manifest exists and OPENAI_API_KEY is set', async () => {
    const withKey = await getOcrDeploymentSnapshot({ OPENAI_API_KEY: 'sk-test' })
    expect(withKey.status).toBe('ready')
    expect(withKey.providerId).toBe(DEFAULT_OCR_PROVIDER_ID)
    expect(withKey.acceptsPartitionModelOverride).toBe(true)

    const withoutKey = await getOcrDeploymentSnapshot({})
    expect(withoutKey.status).toBe('unavailable')
    expect(withoutKey.reasonCode).toBe('missing_openai_key')
  })

  it('validates outbound HTTP requests, rejects 3xx redirects, and sanitizes statuses', async () => {
    expect(isLoopbackUrl('http://127.0.0.1:11434')).toBe(true)
    expect(isLoopbackUrl('http://localhost:11434')).toBe(true)
    expect(isLoopbackUrl('https://api.example.com')).toBe(false)

    await expect(
      ocrOutboundFetch('http://api.example.com/v1', {}, { signal: new AbortController().signal }),
    ).rejects.toMatchObject({ code: 'invalid_settings' })

    await expect(
      ocrOutboundFetch('https://user:pass@api.example.com/v1', {}, { signal: new AbortController().signal }),
    ).rejects.toMatchObject({ code: 'invalid_settings' })

    await expect(
      ocrOutboundFetch(
        'https://api.example.com/v1',
        {},
        {
          signal: new AbortController().signal,
          allowPrivate: true,
          fetchImpl: async () => new Response(null, { status: 302, headers: { location: 'https://evil.test' } }),
        },
      ),
    ).rejects.toMatchObject({ code: 'transient', status: 302 })

    expect(mapHttpStatusToOcrError(401, 'Test').code).toBe('invalid_settings')
    expect(mapHttpStatusToOcrError(429, 'Test').code).toBe('transient')
    expect(mapHttpStatusToOcrError(415, 'Test').code).toBe('unsupported_input')
    expect(mapHttpStatusToOcrError(504, 'Test').code).toBe('timeout')
  })

  it('hardens CLI allowlist env, identifier validation, and private temp image cleanup', async () => {
    const env = buildAllowlistedCliEnv(['ANTHROPIC_API_KEY'], {}, {
      PATH: '/usr/bin',
      DATABASE_URL: 'postgres://secret',
      JWT_SECRET: 'super-secret',
      ANTHROPIC_API_KEY: 'sk-ant',
    })
    expect(env.PATH).toBe('/usr/bin')
    expect(env.ANTHROPIC_API_KEY).toBe('sk-ant')
    expect(env.DATABASE_URL).toBeUndefined()
    expect(env.JWT_SECRET).toBeUndefined()

    expect(validateCliIdentifier('qwen4:latest', 'model')).toBe('qwen4:latest')
    expect(() => validateCliIdentifier('--evil-flag', 'model')).toThrow(/Invalid model/)
    expect(extensionForOcrMediaType('image/png')).toBe('.png')
    expect(() => extensionForOcrMediaType('application/pdf')).toThrow()

    let capturedDir = ''
    await withPrivateOcrTempImage(CONFORMANCE_SAMPLE_PNG, 'image/png', async ({ tempDir, imagePath }) => {
      capturedDir = tempDir
      expect(fs.existsSync(imagePath)).toBe(true)
      expect(imagePath.endsWith('/page.png')).toBe(true)
    })
    expect(fs.existsSync(capturedDir)).toBe(false)
  })

  it('blocks Enterprise OCR providers before load() and settings() unless OM_ENABLE_ENTERPRISE_MODULES=true', async () => {
    const loadSpy = jest.fn(async () =>
      createFakeProviderDef({
        id: 'open-mercato/enterprise-fake',
        edition: 'enterprise',
        create: (settings, host) => {
          assertEnterpriseOcrProviderEnabled('open-mercato/enterprise-fake', host)
          return {
            id: 'open-mercato/enterprise-fake',
            label: 'Enterprise Fake OCR',
            processingLocation: 'on-host',
            acceptsPartitionModelOverride: false,
            supportedMediaTypes: ['image/png'],
            async recognizePage() {
              return { text: `Enterprise:${settings.token}` }
            },
          }
        },
      }),
    )
    const settingsSpy = jest.fn(() => ({ token: 'ent-ok' }))
    setOcrProviderRegistrations([
      defineOcrProviderRegistration({
        packageMetadata: {
          name: '@open-mercato/ocr-provider-enterprise-fake',
          version: '0.11.0',
          openMercato: {
            ocrProvider: {
              contractVersion: 1,
              id: 'open-mercato/enterprise-fake',
              edition: 'enterprise',
              label: 'Enterprise Fake OCR',
              processingLocation: 'on-host',
              acceptsPartitionModelOverride: false,
            },
          },
        },
        load: loadSpy,
        settings: settingsSpy,
      }),
    ])

    const denied = await resolveManagedOcrProvider({
      [OCR_PROVIDER_ENV]: 'open-mercato/enterprise-fake',
      OPENAI_API_KEY: 'sk-must-not-fallback',
    })
    expect(denied.kind).toBe('unavailable')
    if (denied.kind === 'unavailable') {
      expect(denied.error.code).toBe('edition_unavailable')
      expect(denied.snapshot.reasonCode).toBe('edition_unavailable')
    }
    expect(loadSpy).not.toHaveBeenCalled()
    expect(settingsSpy).not.toHaveBeenCalled()

    const allowed = await resolveManagedOcrProvider({
      [OCR_PROVIDER_ENV]: 'open-mercato/enterprise-fake',
      [ENTERPRISE_OCR_MODULES_ENV]: 'true',
    })
    expect(allowed.kind).toBe('provider')
    expect(loadSpy).toHaveBeenCalledTimes(1)
    expect(settingsSpy).toHaveBeenCalledTimes(1)

    const deniedAgain = await resolveManagedOcrProvider({
      [OCR_PROVIDER_ENV]: 'open-mercato/enterprise-fake',
      [ENTERPRISE_OCR_MODULES_ENV]: 'false',
    })
    expect(deniedAgain.kind).toBe('unavailable')
    if (deniedAgain.kind === 'unavailable') {
      expect(deniedAgain.error.code).toBe('edition_unavailable')
    }
  })

  it('passes the shared conformance suite on a conforming provider', async () => {
    await verifyOcrProviderConformance({
      packageMetadata: FAKE_PACKAGE_META,
      provider: createFakeProviderDef(),
      validSettings: () => ({ token: 'hello' }),
      invalidSettings: { token: '' },
      expectedTextSubstring: 'Recognized with hello',
    })
    expect(isOcrProviderError(new Error('nope'))).toBe(false)
  })
})
