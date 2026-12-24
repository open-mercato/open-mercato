import type { EntityManager } from '@mikro-orm/postgresql'
import { AttachmentPartition } from '../data/entities'
import { resolveDefaultAttachmentOcrEnabled } from './ocrConfig'
import { parseBooleanToken } from '@open-mercato/shared/lib/boolean'
import { E } from '#generated/entities.ids.generated'
import { getDeclaredAttachmentAccessRequirements, getInitialLibraryExcludedEntities } from './access-protection'

export type AttachmentPartitionSeed = {
  code: string
  title: string
  description?: string | null
  isPublic?: boolean
}

export {
  FORM_LOGO_PARTITION_CODE,
  DATA_EXIT_PARTITION_CODE,
  RESERVED_SYSTEM_PARTITION_CODES,
  isReservedSystemPartitionCode,
  extractPartitionCandidatesFromStoragePath,
  isReservedStoragePath,
  hasReservedStoragePartitionTarget,
} from './reserved-partitions'

export const DEFAULT_ATTACHMENT_PARTITIONS: AttachmentPartitionSeed[] = [
  {
    code: 'productsMedia',
    title: 'Products media',
    description: 'Public media uploaded for catalog products.',
    isPublic: true,
  },
  {
    code: 'privateAttachments',
    title: 'Private attachments',
    description: 'Internal attachments scoped to tenants and organizations.',
    isPublic: false,
  },
]

const PRODUCT_MEDIA_ENTITY_IDS = new Set<string>(
  [(E as any).catalog?.catalog_product].filter(Boolean) as string[]
)

const FALLBACK_PARTITION = 'privateAttachments'

export function resolveDefaultPartitionCode(entityId: string | null | undefined): string {
  if (!entityId) return FALLBACK_PARTITION
  if (PRODUCT_MEDIA_ENTITY_IDS.has(entityId)) return 'productsMedia'
  return FALLBACK_PARTITION
}

export async function ensureDefaultPartitions(em: EntityManager): Promise<void> {
  const repo = em.getRepository(AttachmentPartition)
  const existing = await repo.find({ tenantId: null, organizationId: null }, { fields: ['code'] })
  const existingCodes = new Set(existing.map((entry) => entry.code))
  const pending = DEFAULT_ATTACHMENT_PARTITIONS.filter((seed) => !existingCodes.has(seed.code))
  for (const seed of pending) {
    const record = repo.create({
      code: seed.code,
      title: seed.title,
      description: seed.description ?? null,
      storageDriver: 'local',
      isPublic: seed.isPublic ?? false,
      accessResolverRequirements: getDeclaredAttachmentAccessRequirements(seed.code),
      libraryExcludedEntities: getInitialLibraryExcludedEntities(seed.code),
      requiresOcr: resolveDefaultAttachmentOcrEnabled(),
    })
    em.persist(record)
  }
  if (pending.length) await em.flush()
}

export function sanitizePartitionCode(input: string): string {
  const trimmed = input.trim()
  const normalized = trimmed.replace(/[^a-zA-Z0-9_-]/g, '')
  return normalized
}

export function isPartitionSettingsLocked(): boolean {
  const demoModeParsed = parseBooleanToken(process.env.DEMO_MODE ?? '')
  const demoModeEnabled = demoModeParsed === false ? false : true
  const onboardingEnabled = parseBooleanToken(process.env.SELF_SERVICE_ONBOARDING_ENABLED ?? '') === true
  return demoModeEnabled || onboardingEnabled
}
