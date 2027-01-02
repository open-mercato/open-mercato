import type { EntityManager } from '@mikro-orm/postgresql'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import type { StorageScope } from '@open-mercato/shared/lib/storage/storage-service'
import { sql } from 'kysely'
import { getAttachmentAccessRegistry } from './access-registry'
import { DEFAULT_ATTACHMENT_PARTITIONS } from './default-partitions'
import { extractPartitionCandidatesFromStoragePath } from './reserved-partitions'

export const ATTACHMENT_RAW_OBJECT_GUARD_DI_KEY = 'attachmentRawObjectGuard' as const

const MAX_DECODE_PASSES = 3
const CONTROL_CHARACTER_PATTERN = /[\u0000-\u001f\u007f-\u009f]/

type AttachmentObjectDatabase = {
  attachments: { storage_path: string; tenant_id: string | null }
  attachment_partitions: { code: string; tenant_id: string | null }
}

/**
 * Decides which raw object keys are owned by the attachments module. Raw storage
 * routes authorize by storage scope only, so they must refuse or omit every key
 * reported here and leave it to the attachment routes, which apply owner access.
 */
export interface AttachmentRawObjectGuard {
  findProtectedKeys(keys: readonly string[], scope: StorageScope): Promise<ReadonlySet<string>>
  isProtectedKey(key: string, scope: StorageScope): Promise<boolean>
  isProtectedPrefix(prefix: string, scope: StorageScope): Promise<boolean>
}

function decodeAsciiEscapes(value: string): string {
  return value.replace(/%([0-7][0-9a-f])/gi, (_match, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)))
}

function canonicalizeKey(value: string): string | null {
  if (CONTROL_CHARACTER_PATTERN.test(value)) return null
  const segments = value
    .replace(/\\/g, '/')
    .split('/')
    .map((segment) => segment.trim())
    .filter((segment) => segment && segment !== '.')
  return segments.includes('..') ? null : segments.join('/')
}

/** Every spelling a storage endpoint could treat as the same object, or null when that is undecidable. */
function resolveEquivalentKeys(key: string): string[] | null {
  const equivalents = new Set<string>([key])
  let current = key
  for (let pass = 0; pass <= MAX_DECODE_PASSES; pass += 1) {
    const canonical = canonicalizeKey(current)
    if (canonical === null) return null
    equivalents.add(canonical)
    const decoded = decodeAsciiEscapes(current)
    if (decoded === current) return [...equivalents]
    current = decoded
  }
  return null
}

function getDeclaredPartitionCodes(): string[] {
  return [
    ...DEFAULT_ATTACHMENT_PARTITIONS.map((partition) => partition.code),
    ...getAttachmentAccessRegistry().protectedTargets.map((target) => target.targetPartition),
  ].filter((code) => !code.includes('*'))
}

function belongsToPartition(equivalentKeys: readonly string[], partitionCodes: ReadonlySet<string>): boolean {
  return equivalentKeys.some((key) => (
    extractPartitionCandidatesFromStoragePath(key).some((segment) => partitionCodes.has(segment.toLowerCase()))
  ))
}

export class DefaultAttachmentRawObjectGuard implements AttachmentRawObjectGuard {
  /** Without an entity manager only the partitions declared in code are protected. */
  constructor(private readonly em: EntityManager | null) {}

  async findProtectedKeys(keys: readonly string[], scope: StorageScope): Promise<ReadonlySet<string>> {
    const protectedKeys = new Set<string>()
    if (keys.length === 0) return protectedKeys
    const partitionCodes = await this.loadPartitionCodes(scope)
    const spellings = new Set<string>()
    const keysByPath = new Map<string, Set<string>>()
    for (const key of new Set(keys)) {
      const equivalentKeys = resolveEquivalentKeys(key)
      if (!equivalentKeys || belongsToPartition(equivalentKeys, partitionCodes)) {
        protectedKeys.add(key)
        continue
      }
      for (const equivalent of equivalentKeys) {
        const path = equivalent.toLowerCase()
        spellings.add(equivalent).add(path)
        const candidates = keysByPath.get(path) ?? new Set<string>()
        keysByPath.set(path, candidates.add(key))
      }
    }
    for (const storagePath of await this.findAttachmentPaths([...spellings], scope)) {
      for (const key of keysByPath.get(storagePath.toLowerCase()) ?? []) protectedKeys.add(key)
    }
    return protectedKeys
  }

  async isProtectedKey(key: string, scope: StorageScope): Promise<boolean> {
    return (await this.findProtectedKeys([key], scope)).has(key)
  }

  async isProtectedPrefix(prefix: string, scope: StorageScope): Promise<boolean> {
    const equivalentPrefixes = resolveEquivalentKeys(prefix)
    return !equivalentPrefixes || belongsToPartition(equivalentPrefixes, await this.loadPartitionCodes(scope))
  }

  private async loadPartitionCodes(scope: StorageScope): Promise<ReadonlySet<string>> {
    const codes = getDeclaredPartitionCodes()
    if (this.em) {
      const rows = await this.em.getKysely<AttachmentObjectDatabase>()
        .selectFrom('attachment_partitions')
        .select('code')
        .where((expression) => expression.or([
          expression('tenant_id', 'is', null),
          expression('tenant_id', '=', scope.tenantId),
        ]))
        .execute()
      codes.push(...rows.map((row) => String(row.code)))
    }
    return new Set(codes.map((code) => code.trim().toLowerCase()))
  }

  // Organization is left out on purpose: a copied attachment keeps the source object's path.
  // Both sides use the database's lower(), because it can differ from toLowerCase() outside ASCII.
  private async findAttachmentPaths(paths: string[], scope: StorageScope): Promise<string[]> {
    if (!this.em || paths.length === 0) return []
    const rows = await this.em.getKysely<AttachmentObjectDatabase>()
      .selectFrom('attachments')
      .select('storage_path')
      .where((expression) => expression.or([
        expression('tenant_id', 'is', null),
        expression('tenant_id', '=', scope.tenantId),
      ]))
      .where(sql<string>`lower(storage_path)`, 'in', paths.map((path) => sql<string>`lower(${path})`))
      .execute()
    return rows.map((row) => String(row.storage_path))
  }
}

/**
 * Returns the registered guard, or one limited to code-declared partitions when
 * the attachments module is not enabled. A guard that is registered but cannot
 * be built throws, so callers refuse the operation instead of skipping the check.
 */
export function resolveAttachmentRawObjectGuard(container: AppContainer): AttachmentRawObjectGuard {
  const isRegistered = typeof container.hasRegistration !== 'function'
    || container.hasRegistration(ATTACHMENT_RAW_OBJECT_GUARD_DI_KEY)
  const guard = isRegistered
    ? container.resolve<AttachmentRawObjectGuard | null>(ATTACHMENT_RAW_OBJECT_GUARD_DI_KEY)
    : null
  return guard ?? new DefaultAttachmentRawObjectGuard(null)
}
