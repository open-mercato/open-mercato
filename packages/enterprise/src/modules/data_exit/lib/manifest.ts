import type { DataExitMode, DataExitScope } from '@open-mercato/shared/modules/data-exit'
import { DATA_EXIT_MANIFEST_SCHEMA_VERSION } from './constants'
import type { PlanSkip } from './planner'

export type ManifestFileChunk = {
  path: string
  rows: number
  bytes: number
  sha256: string
  part: number
}

export type ManifestItem = {
  moduleId: string
  strategyId: string
  format: string
  status: 'done' | 'failed' | 'skipped'
  rows: number
  files: ManifestFileChunk[]
  errorCode?: string | null
  restarted?: boolean
  unmapped?: boolean
}

export type ManifestPartRef = {
  seq: number
  file: string
  sizeBytes: number | null
  sha256: string | null
  oversize: boolean
  final?: boolean
}

export type DataExitManifest = {
  schemaVersion: number
  format: 'open-mercato.data-exit'
  runId: string
  scope: DataExitScope & { kind: 'tenant' | 'organization' }
  mode: DataExitMode
  includeFiles: boolean
  consistency: 'per-batch'
  generatedAt: { startedAt: string; finishedAt: string }
  status: 'complete' | 'incomplete'
  modules: ManifestItem[]
  omittedColumns: Record<string, string[]>
  excludedTables: PlanSkip[]
  excludedTenantShared: Record<string, number>
  files: { ok: number; failed: Array<{ attachmentId: string; reason: string }> }
  oversizeParts: number[]
  restartedItems: string[]
  parts: ManifestPartRef[]
}

export function buildManifest(input: Omit<DataExitManifest, 'schemaVersion' | 'format' | 'consistency' | 'status' | 'scope'> & {
  scope: DataExitScope
}): DataExitManifest {
  const failedItems = input.modules.some((item) => item.status === 'failed')
  return {
    schemaVersion: DATA_EXIT_MANIFEST_SCHEMA_VERSION,
    format: 'open-mercato.data-exit',
    runId: input.runId,
    scope: { ...input.scope, kind: input.scope.organizationId ? 'organization' : 'tenant' },
    mode: input.mode,
    includeFiles: input.includeFiles,
    consistency: 'per-batch',
    generatedAt: input.generatedAt,
    status: failedItems || input.files.failed.length > 0 ? 'incomplete' : 'complete',
    modules: input.modules,
    omittedColumns: input.omittedColumns,
    excludedTables: input.excludedTables,
    excludedTenantShared: input.excludedTenantShared,
    files: input.files,
    oversizeParts: input.oversizeParts,
    restartedItems: input.restartedItems,
    parts: input.parts,
  }
}

export function buildIndex(parts: readonly ManifestPartRef[]): { schemaVersion: number; parts: ManifestPartRef[] } {
  return { schemaVersion: DATA_EXIT_MANIFEST_SCHEMA_VERSION, parts: [...parts] }
}

export function buildReadme(input: {
  runId: string
  scope: DataExitScope
  mode: DataExitMode
  seq: number
  archiveEncrypted?: boolean
}): string {
  const scopeLine = input.scope.organizationId
    ? `organization ${input.scope.organizationId} of tenant ${input.scope.tenantId}`
    : `tenant ${input.scope.tenantId} (all organizations)`
  const modeLine =
    input.mode === 'plain'
      ? 'plain — field-level encrypted values were decrypted. Treat this archive as sensitive personal data.'
      : 'encrypted — field-level encrypted values are exported exactly as stored; encryption/maps.json lists the encrypted fields. No key material is included.'
  return [
    'Open Mercato data exit archive',
    '',
    `Run: ${input.runId}`,
    `Part: ${input.seq} (each part is a standalone ZIP archive; manifest.json and index.json are in the last part)`,
    `Scope: ${scopeLine}`,
    `Mode: ${modeLine}`,
    ...(input.archiveEncrypted ? ['Archive encryption: AES-256 (WinZip AE-2, password-protected)'] : []),
    '',
    'Layout:',
    '  modules/<moduleId>/<file>.jsonl  JSON Lines, one record per line, database column names and values.',
    '                                   Large files continue as <file>.0002.jsonl, <file>.0003.jsonl, ...',
    '  files/<attachmentId>             Stored file bytes.',
    '  files/<attachmentId>.json        Attachment metadata including the original file name.',
    '  encryption/maps.json             Encrypted mode only: encrypted fields per entity and key identifiers.',
    '',
    'Consistency: rows are read in short per-batch transactions; see generatedAt in manifest.json.',
    'Authoritative files: only files listed in manifest.json. A module restarted after a failure (manifest restartedItems)',
    'may leave superseded chunks in earlier parts; ignore files the manifest does not list.',
    '',
  ].join('\n')
}

export function chunkPath(moduleId: string, file: string, chunkIndex: number): string {
  if (chunkIndex <= 1) return `modules/${moduleId}/${file}`
  const extension = file.endsWith('.jsonl') ? '.jsonl' : ''
  const stem = extension ? file.slice(0, -extension.length) : file
  return `modules/${moduleId}/${stem}.${String(chunkIndex).padStart(4, '0')}${extension}`
}
