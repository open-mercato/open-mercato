import type { EntityManager } from '@mikro-orm/postgresql'
import { sql } from 'kysely'
import { getEntityIds } from '@open-mercato/shared/lib/encryption/entityIds'
import { seedRecordId } from '@open-mercato/shared/lib/perfSeed'
import { DEFAULT_SLA_HOURS } from '@open-mercato/core/modules/warranty_claims/data/constants'
import { WarrantyClaimSequence, WarrantyClaimSettings } from '@open-mercato/core/modules/warranty_claims/data/entities'
import { CLAIM_TYPES, type WarrantyClaimType } from '@open-mercato/core/modules/warranty_claims/data/validators'
import {
  loadWarrantyClaimDictionaryOptions,
  seedWarrantyClaimDictionaries,
} from '@open-mercato/core/modules/warranty_claims/lib/dictionaries'
import {
  DEFAULT_FAULT_CODES,
  DEFAULT_REASON_CODES,
  DEFAULT_REJECTION_REASON_CODES,
} from './profile'
import type {
  DictionaryCodeRefs,
  LinkedUpstreamData,
  PerfSeedDb,
  SeedRefs,
  SeedScope,
} from './types'

export async function validatePerfSeedScope(
  db: PerfSeedDb,
  scope: SeedScope,
  owners: readonly string[],
): Promise<string | null> {
  const orgResult = await sql<{ id: string }>`
    select id
    from organizations
    where id = ${scope.organizationId}
      and tenant_id = ${scope.tenantId}
      and is_active = true
      and deleted_at is null
    limit 1
  `.execute(db)
  if (!orgResult.rows.length) {
    return 'The organization must be active and belong to the selected tenant.'
  }

  const uniqueOwners = Array.from(new Set(owners))
  if (uniqueOwners.length > 0) {
    const userResult = await sql<{ id: string }>`
      select id
      from users
      where id in (${sql.join(uniqueOwners)})
        and tenant_id = ${scope.tenantId}
        and deleted_at is null
    `.execute(db)
    if (userResult.rows.length !== uniqueOwners.length) {
      return 'Every owner must be an existing user of the selected tenant.'
    }
  }
  return null
}

function defaultDictionaryCodes(): DictionaryCodeRefs {
  return {
    faultCodes: [...DEFAULT_FAULT_CODES],
    reasonCodes: [...DEFAULT_REASON_CODES],
    rejectionReasonCodes: [...DEFAULT_REJECTION_REASON_CODES],
  }
}

export function buildPlaceholderRefs(
  namespace: string,
  owners: readonly string[],
  linked: Pick<LinkedUpstreamData, 'mode' | 'fingerprint'>,
): SeedRefs {
  const sequenceIds = {} as Record<WarrantyClaimType, string>
  for (const claimType of CLAIM_TYPES) {
    sequenceIds[claimType] = seedRecordId(namespace, 'sequence', claimType)
  }
  return {
    owners: [...owners],
    dictionaries: defaultDictionaryCodes(),
    settingsId: seedRecordId(namespace, 'settings', 'default'),
    sequenceIds,
    linkedMode: linked.mode,
    linkedFingerprint: linked.fingerprint,
  }
}

export type EnsurePerfSetupResult = {
  refs: SeedRefs
  createdSettings: number
  createdSequences: number
}

export async function ensurePerfSetup(
  em: EntityManager,
  scope: SeedScope,
  owners: readonly string[],
  linked: Pick<LinkedUpstreamData, 'mode' | 'fingerprint'>,
  now: Date,
): Promise<EnsurePerfSetupResult> {
  let dictionaries = defaultDictionaryCodes()
  if (getEntityIds(false).dictionaries?.dictionary) {
    await seedWarrantyClaimDictionaries(em, scope)
    await em.flush()
    const [faultOpts, reasonOpts, rejectionOpts] = await Promise.all([
      loadWarrantyClaimDictionaryOptions(em, scope, 'warranty-claim-fault-code'),
      loadWarrantyClaimDictionaryOptions(em, scope, 'warranty-claim-reason'),
      loadWarrantyClaimDictionaryOptions(em, scope, 'warranty-claim-rejection-reason'),
    ])
    const faultCodes = faultOpts.map((entry) => entry.value)
    const reasonCodes = reasonOpts.map((entry) => entry.value)
    const rejectionReasonCodes = rejectionOpts.map((entry) => entry.value)
    dictionaries = {
      faultCodes: faultCodes.length > 0 ? faultCodes : [...DEFAULT_FAULT_CODES],
      reasonCodes: reasonCodes.length > 0 ? reasonCodes : [...DEFAULT_REASON_CODES],
      rejectionReasonCodes:
        rejectionReasonCodes.length > 0 ? rejectionReasonCodes : [...DEFAULT_REJECTION_REASON_CODES],
    }
  }

  let createdSettings = 0
  let settings = await em.findOne(WarrantyClaimSettings, {
    tenantId: scope.tenantId,
    organizationId: scope.organizationId,
  })
  if (settings && settings.deletedAt != null) {
    settings.deletedAt = null
    settings.updatedAt = now
    createdSettings = 1
  } else if (!settings) {
    settings = em.create(WarrantyClaimSettings, {
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
      slaHours: DEFAULT_SLA_HOURS,
      slaPauseOnInfoRequested: true,
      slaAtRiskThresholdPct: 75,
      autoApproveEnabled: false,
      autoApproveMaxAmount: '250',
      autoApproveCurrencyCode: 'USD',
      autoApproveRequireInWarranty: true,
      defaultWarrantyMonths: 24,
      businessHours: {
        timezone: 'UTC',
        week: {
          mon: [{ start: '09:00', end: '17:00' }],
          tue: [{ start: '09:00', end: '17:00' }],
          wed: [{ start: '09:00', end: '17:00' }],
          thu: [{ start: '09:00', end: '17:00' }],
          fri: [{ start: '09:00', end: '17:00' }],
        },
        holidays: [],
      },
      escalationTiers: [
        { atPct: 75, action: 'notify' },
        { atPct: 100, action: 'notify' },
      ],
      adjudicationUseRules: false,
      quarantineGrades: ['C', 'D'],
      returnLabelProvider: 'stub',
      returnWindowDays: 30,
      createdAt: now,
      updatedAt: now,
    })
    em.persist(settings)
    createdSettings = 1
  }

  let createdSequences = 0
  const sequenceByType = new Map<WarrantyClaimType, WarrantyClaimSequence>()
  for (const claimType of CLAIM_TYPES) {
    let sequence = await em.findOne(WarrantyClaimSequence, {
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
      claimType,
    })
    if (!sequence) {
      sequence = em.create(WarrantyClaimSequence, {
        tenantId: scope.tenantId,
        organizationId: scope.organizationId,
        claimType,
        nextNumber: 1,
        createdAt: now,
        updatedAt: now,
      })
      em.persist(sequence)
      createdSequences += 1
    }
    sequenceByType.set(claimType, sequence)
  }

  await em.flush()

  const sequenceIds = {} as Record<WarrantyClaimType, string>
  for (const claimType of CLAIM_TYPES) {
    const sequence = sequenceByType.get(claimType)
    if (!sequence?.id) {
      throw new Error(`WarrantyClaimSequence id missing after flush for claimType=${claimType}`)
    }
    sequenceIds[claimType] = sequence.id
  }

  return {
    refs: {
      owners: [...owners],
      dictionaries,
      settingsId: settings.id,
      sequenceIds,
      linkedMode: linked.mode,
      linkedFingerprint: linked.fingerprint,
    },
    createdSettings,
    createdSequences,
  }
}
