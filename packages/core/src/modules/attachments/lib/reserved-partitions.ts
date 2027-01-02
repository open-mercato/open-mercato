export const FORM_LOGO_PARTITION_CODE = 'formLogos'
export const DATA_EXIT_PARTITION_CODE = 'data_exit'
export const RESERVED_SYSTEM_PARTITION_CODES = new Set<string>([
  FORM_LOGO_PARTITION_CODE,
  DATA_EXIT_PARTITION_CODE,
])

/** Names the raw storage routes use for their own objects, which a partition of the same name would claim. */
const RAW_STORAGE_NAMES: ReadonlySet<string> = new Set(['uploads', 'storage'])

export function isRawStorageName(partitionCode: string): boolean {
  return RAW_STORAGE_NAMES.has(partitionCode.toLowerCase())
}

export function isReservedSystemPartitionCode(value: string | null | undefined): boolean {
  if (typeof value !== 'string') return false
  const normalized = value.trim().toLowerCase()
  if (!normalized) return false
  for (const code of RESERVED_SYSTEM_PARTITION_CODES) {
    if (code.toLowerCase() === normalized) return true
  }
  return false
}

export function extractPartitionCandidatesFromStoragePath(keyOrPrefix: string | null | undefined): string[] {
  if (typeof keyOrPrefix !== 'string') return []
  const normalized = keyOrPrefix.trim().replace(/\\/g, '/')
  if (!normalized) return []
  const segments = normalized
    .split('/')
    .map((segment) => segment.trim())
    .filter(Boolean)
  if (segments.length === 0) return []

  let scopeIndex = -1
  for (let index = segments.length - 2; index >= 0; index -= 1) {
    if (segments[index].startsWith('org_') && segments[index + 1]?.startsWith('tenant_')) {
      scopeIndex = index
      break
    }
  }
  if (scopeIndex > 0) {
    return segments.slice(0, scopeIndex)
  }
  if (scopeIndex === 0) {
    return []
  }

  const candidates = [segments[0]]
  if (segments[0].toLowerCase() === 'public' && segments[1]) {
    candidates.push(segments[1])
  }
  return candidates
}

export function isReservedStoragePath(keyOrPrefix: string | null | undefined): boolean {
  return extractPartitionCandidatesFromStoragePath(keyOrPrefix).some((segment) =>
    isReservedSystemPartitionCode(segment),
  )
}

export function hasReservedStoragePartitionTarget(input: {
  readonly namespace?: string | null
  readonly key?: string | null
  readonly prefix?: string | null
}): boolean {
  return (
    isReservedSystemPartitionCode(input.namespace) ||
    isReservedStoragePath(input.key) ||
    isReservedStoragePath(input.prefix)
  )
}
