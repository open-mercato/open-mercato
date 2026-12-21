import fs from 'node:fs'
import path from 'node:path'
import { purgeConfiguredCachePatternsAcrossTenantScopes } from '@open-mercato/shared/lib/cache/maintenance'
import { createTenantCacheRecordSealer } from '@open-mercato/shared/lib/cache/tenant-record-sealer'

const STRUCTURAL_CACHE_PATTERNS = [
  'nav:*',
  'crud|*|*|*/admin/nav|*',
  'crud|*|*|*/portal/nav|*',
]
const TOUCHABLE_GENERATED_FILE_PATTERN = /\.generated(?:\.[a-z0-9]+)?(?:\.ts|\.checksum)$/i

export type PostGenerateStructuralInvalidationResult = {
  cacheEntriesDeleted: number
  generatedFilesTouched: string[]
  cacheError: unknown | null
  generatedFilesError: unknown | null
}

function touchGeneratedFiles(appDir: string): string[] {
  const generatedDir = path.join(appDir, '.mercato', 'generated')
  if (!fs.existsSync(generatedDir) || !fs.statSync(generatedDir).isDirectory()) return []

  const touched: string[] = []
  // `utimes` advances mtime without opening the file for writing. Rewriting the
  // identical bytes would truncate multi-megabyte registries first, and Turbopack
  // reads them concurrently during a dev compile — it can observe the empty window.
  const touchedAt = new Date()
  const entries = fs.readdirSync(generatedDir, { withFileTypes: true })
    .sort((left, right) => left.name.localeCompare(right.name))
  for (const entry of entries) {
    if (!entry.isFile() || !TOUCHABLE_GENERATED_FILE_PATTERN.test(entry.name)) continue
    const filePath = path.join(generatedDir, entry.name)
    fs.utimesSync(filePath, touchedAt, touchedAt)
    touched.push(filePath)
  }
  return touched
}

export async function runPostGenerateStructuralInvalidation(
  appDir: string,
): Promise<PostGenerateStructuralInvalidationResult> {
  let cacheEntriesDeleted = 0
  let generatedFilesTouched: string[] = []
  let cacheError: unknown | null = null
  let generatedFilesError: unknown | null = null

  try {
    generatedFilesTouched = touchGeneratedFiles(appDir)
  } catch (error) {
    generatedFilesError = error
  }

  try {
    const recordSealer = createTenantCacheRecordSealer(async () => {
      const { loadBootstrapData } = await import('@open-mercato/shared/lib/bootstrap/dynamicLoader')
      const { getOrm, registerOrmEntities } = await import('@open-mercato/shared/lib/db/mikro')
      const { TenantDataEncryptionService } = await import('@open-mercato/shared/lib/encryption/tenantDataEncryptionService')
      const { entities } = await loadBootstrapData(appDir)
      registerOrmEntities(entities)
      const orm = await getOrm()
      return new TenantDataEncryptionService(orm.em, { defaultEncryptionMaps: [] })
    })
    cacheEntriesDeleted = await purgeConfiguredCachePatternsAcrossTenantScopes(STRUCTURAL_CACHE_PATTERNS, { recordSealer })
  } catch (error) {
    cacheError = error
  }

  return {
    cacheEntriesDeleted,
    generatedFilesTouched,
    cacheError,
    generatedFilesError,
  }
}
