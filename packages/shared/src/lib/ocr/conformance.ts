import { spawnSync } from 'node:child_process'
import {
  defineOcrProviderRegistration,
  isOcrProviderError,
  OCR_PROVIDER_CONTRACT_VERSION,
  type OcrProviderDefinition,
  type OcrProviderInstance,
} from './provider'

/**
 * Shared conformance fixture helpers for `@open-mercato/ocr-provider-*` packages.
 * Runs completely offline against local HTTP stubs or fake CLI binaries.
 */

/** Minimal valid 1x1 transparent PNG bytes for offline conformance tests. */
export const CONFORMANCE_SAMPLE_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
)

export type OcrConformanceContext<TSettings> = {
  packageMetadata: unknown
  provider: OcrProviderDefinition<TSettings>
  validSettings: () => Promise<TSettings> | TSettings
  invalidSettings: unknown
  expectedTextSubstring: string
  sandboxUnavailable?: boolean
  unsupportedMediaType?: string
  teardown?: () => Promise<void> | void
}

export function hasOcrConformanceSandbox(): boolean {
  const result = spawnSync('/usr/bin/bwrap', [
    '--unshare-user', '--unshare-pid', '--unshare-ipc', '--unshare-uts', '--disable-userns',
    '--ro-bind', '/', '/', '--', '/bin/true',
  ], { timeout: 5_000 })
  return result.status === 0
}

function createSilentHost(deadlineMs = 10_000, enterpriseEnabled = false) {
  const controller = new AbortController()
  return {
    signal: controller.signal,
    deadlineMs,
    enterpriseEnabled,
    logger: {
      debug: () => undefined,
      info: () => undefined,
      warn: () => undefined,
      error: () => undefined,
    },
  }
}

/**
 * Assert all v1 OCR provider contract invariants on a provider definition and its package metadata.
 * Designed to be called inside a Jest `describe()` block in each provider package.
 */
export async function verifyOcrProviderConformance<TSettings>(
  ctx: OcrConformanceContext<TSettings>,
): Promise<void> {
  let instance: OcrProviderInstance | null = null
  try {
    // 1. Static package.json registration matches provider descriptor without side effects
    const registration = defineOcrProviderRegistration({
      packageMetadata: ctx.packageMetadata,
      load: async () => ctx.provider as unknown as OcrProviderDefinition,
      settings: () => ({}),
    })
    if (registration.id !== ctx.provider.id) {
      throw new Error(`Registration id "${registration.id}" !== provider id "${ctx.provider.id}"`)
    }
    if (registration.contractVersion !== OCR_PROVIDER_CONTRACT_VERSION) {
      throw new Error(`Unexpected contractVersion: ${registration.contractVersion}`)
    }
    if (registration.edition !== ctx.provider.edition) {
      throw new Error(`Registration edition "${registration.edition}" !== provider edition "${ctx.provider.edition}"`)
    }

    // 2. Invalid settings fail schema validation cleanly
    const badParse = ctx.provider.settingsSchema.safeParse(ctx.invalidSettings)
    if (badParse.success) {
      throw new Error(`Expected invalidSettings to fail safeParse for ${ctx.provider.id}`)
    }

    // 3. Valid settings pass schema validation and create a provider instance
    const rawSettings = await ctx.validSettings()
    const goodParse = ctx.provider.settingsSchema.safeParse(rawSettings)
    if (!goodParse.success) {
      throw new Error(
        `Expected validSettings to pass safeParse for ${ctx.provider.id}: ${JSON.stringify(goodParse.error.issues)}`,
      )
    }

    // 3b. Enterprise providers MUST fail closed when Enterprise activation is disabled
    if (ctx.provider.edition === 'enterprise') {
      let enterpriseGateErr: unknown = null
      try {
        await ctx.provider.create(goodParse.data, createSilentHost(10_000, false))
      } catch (error) {
        enterpriseGateErr = error
      }
      if (!isOcrProviderError(enterpriseGateErr) || enterpriseGateErr.code !== 'edition_unavailable') {
        throw new Error(
          `Expected Enterprise provider ${ctx.provider.id} to reject create() with OcrProviderError('edition_unavailable') when Enterprise is disabled, got ${String(enterpriseGateErr)}`,
        )
      }
    }

    instance = await ctx.provider.create(
      goodParse.data,
      createSilentHost(10_000, ctx.provider.edition === 'enterprise'),
    )
    if (instance.id !== ctx.provider.id) {
      throw new Error(`Instance id "${instance.id}" !== definition id "${ctx.provider.id}"`)
    }

    if (ctx.sandboxUnavailable) {
      try {
        await instance.recognizePage({
          image: CONFORMANCE_SAMPLE_PNG,
          mediaType: 'image/png',
          signal: new AbortController().signal,
          maxOutputChars: 1_000,
        })
      } catch (error) {
        if (isOcrProviderError(error) && error.code === 'unavailable') return
        throw error
      }
      throw new Error(`Expected ${ctx.provider.id} to fail closed without a sandbox`)
    }

    // 4. Probe succeeds without document input (if implemented)
    if (instance.probe) {
      await instance.probe({ signal: new AbortController().signal, deadlineMs: 5_000 })
    }

    // 5. Unsupported media type fails closed with OcrProviderError('unsupported_input')
    const unsupportedMedia = ctx.unsupportedMediaType ?? 'application/pdf'
    let unsupportedErr: unknown = null
    try {
      await instance.recognizePage({
        image: CONFORMANCE_SAMPLE_PNG,
        mediaType: unsupportedMedia,
        signal: new AbortController().signal,
        maxOutputChars: 1_000,
      })
    } catch (error) {
      unsupportedErr = error
    }
    if (!isOcrProviderError(unsupportedErr) || unsupportedErr.code !== 'unsupported_input') {
      throw new Error(
        `Expected OcrProviderError('unsupported_input') for ${unsupportedMedia}, got ${String(unsupportedErr)}`,
      )
    }

    // 6. Pre-aborted AbortSignal rejects with OcrProviderError('aborted')
    const preAborted = new AbortController()
    preAborted.abort()
    let abortErr: unknown = null
    try {
      await instance.recognizePage({
        image: CONFORMANCE_SAMPLE_PNG,
        mediaType: 'image/png',
        signal: preAborted.signal,
        maxOutputChars: 1_000,
      })
    } catch (error) {
      abortErr = error
    }
    if (!isOcrProviderError(abortErr) || abortErr.code !== 'aborted') {
      throw new Error(`Expected OcrProviderError('aborted') on pre-aborted signal, got ${String(abortErr)}`)
    }

    // 7. Happy path returns trimmed text containing expected substring
    const result = await instance.recognizePage({
      image: CONFORMANCE_SAMPLE_PNG,
      mediaType: 'image/png',
      signal: new AbortController().signal,
      maxOutputChars: 10_000,
    })
    if (typeof result.text !== 'string' || !result.text.includes(ctx.expectedTextSubstring)) {
      throw new Error(
        `Expected recognized text to include "${ctx.expectedTextSubstring}", got "${String(result.text)}"`,
      )
    }

    // 8. Output is strictly bounded by maxOutputChars
    const bounded = await instance.recognizePage({
      image: CONFORMANCE_SAMPLE_PNG,
      mediaType: 'image/png',
      signal: new AbortController().signal,
      maxOutputChars: 5,
    })
    if (bounded.text.length > 5) {
      throw new Error(`Expected output length <= 5, got ${bounded.text.length}`)
    }

    // 9. close() is idempotent
    if (instance.close) {
      await instance.close()
      await instance.close()
    }
  } finally {
    if (instance?.close) {
      await Promise.resolve(instance.close()).catch(() => undefined)
    }
    if (ctx.teardown) {
      await ctx.teardown()
    }
  }
}
