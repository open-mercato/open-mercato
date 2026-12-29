import { existsSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { VECTOR_PROVIDERS_GENERATED_FILE } from './generators/vector-providers'

type VectorProviderRuntimeModule = {
  initializeVectorStoreProviders: (registrations?: ReadonlyArray<unknown>) => Promise<void>
  isVectorStoreProviderError: (error: unknown) => boolean
}

type VectorProviderManifest = {
  vectorProviders?: unknown
}

const VECTOR_PROVIDER_RUNTIME_SPECIFIER = '@open-mercato/search/vector/provider'

function isModuleNotFound(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const code = (error as { code?: unknown }).code
  return code === 'ERR_MODULE_NOT_FOUND' || code === 'MODULE_NOT_FOUND'
}

export async function bootstrapVectorStoreProviders(appDir: string): Promise<void> {
  const generatedDir = path.join(appDir, '.mercato', 'generated')
  const entry = path.join(generatedDir, VECTOR_PROVIDERS_GENERATED_FILE)
  const hasExplicitSelector = Boolean(process.env.VECTOR_STORE_PROVIDER?.trim())
  const hasEntry = existsSync(entry)

  if (!hasEntry && !hasExplicitSelector) {
    return
  }

  let runtime: VectorProviderRuntimeModule
  try {
    runtime = (await import(VECTOR_PROVIDER_RUNTIME_SPECIFIER)) as VectorProviderRuntimeModule
  } catch (error) {
    if (!hasExplicitSelector && isModuleNotFound(error)) {
      return
    }
    throw error
  }

  let manifest: VectorProviderManifest = { vectorProviders: [] }
  if (hasEntry) {
    const { compileAppSourceFile } = await import('@open-mercato/shared/lib/bootstrap/dynamicLoader')
    const outFile = path.join(generatedDir, 'vector-providers.compiled.mjs')
    try {
      await compileAppSourceFile(entry, { appRoot: appDir, outFile, silent: true })
      const generated = (await import(pathToFileURL(outFile).href)) as VectorProviderManifest
      if (!Array.isArray(generated.vectorProviders)) {
        throw new Error('[internal] Expected an array of vector store providers')
      }
      manifest = generated
    } catch (error) {
      if (runtime.isVectorStoreProviderError(error)) throw error
      throw new Error(
        '[internal] Could not load the vector store provider manifest. Check src/providers/vector.ts and run yarn generate.',
      )
    }
  }

  const registrations = Array.isArray(manifest.vectorProviders) ? manifest.vectorProviders : []
  if (registrations.length === 0 && !hasExplicitSelector) {
    return
  }

  await runtime.initializeVectorStoreProviders(registrations)
}
