import type { AiToolExecutionContext } from '@open-mercato/shared/lib/ai/api-operation-runner'
import { emitCitations, toRecordCitation, type AiCitationCandidate } from '@open-mercato/shared/lib/ai/citations'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { isEncryptionUnavailableError } from '@open-mercato/shared/lib/encryption/encryptionUnavailableError'
import { reportError } from '@open-mercato/telemetry'
import { isInAiToolScope, resolveAiToolScope } from '@open-mercato/core/modules/directory/utils/aiToolScope'
import { CustomerCompanyProfile, CustomerPersonProfile } from '../data/entities'
import {
  CUSTOMER_COMPANY_PROFILE_ENTITY_ID,
  CUSTOMER_DEAL_ENTITY_ID,
  CUSTOMER_PERSON_PROFILE_ENTITY_ID,
  buildCompanyHref,
  buildDealHref,
  buildPersonHref,
} from '../lib/recordLinks'
import { resolveEm } from './_shared'
import type { CustomersToolContext } from './types'

export type CustomerProfileKind = 'person' | 'company'

type CitationContext = CustomersToolContext | AiToolExecutionContext

function readId(value: unknown): string | null {
  if (typeof value === 'string' && value.length > 0) return value
  if (value && typeof value === 'object') {
    const id = (value as { id?: unknown }).id
    if (typeof id === 'string' && id.length > 0) return id
  }
  return null
}

export function toCustomerCitation(
  kind: CustomerProfileKind,
  input: { customerId: string; profileId: string; label?: string | null },
): AiCitationCandidate {
  return toRecordCitation({
    entityId: kind === 'person' ? CUSTOMER_PERSON_PROFILE_ENTITY_ID : CUSTOMER_COMPANY_PROFILE_ENTITY_ID,
    recordId: input.profileId,
    label: input.label ?? null,
    href: kind === 'person' ? buildPersonHref(input.customerId) : buildCompanyHref(input.customerId),
    aliases: [input.customerId],
  })
}

export function toDealCitation(input: { dealId: string; label?: string | null }): AiCitationCandidate {
  return toRecordCitation({
    entityId: CUSTOMER_DEAL_ENTITY_ID,
    recordId: input.dealId,
    label: input.label ?? null,
    href: buildDealHref(input.dealId),
  })
}

export function registerCitations(ctx: CitationContext, candidates: readonly AiCitationCandidate[]): void {
  if (candidates.length === 0) return
  emitCitations(ctx, candidates, { candidatesOnly: true })
}

export async function loadCustomerProfileIds(
  ctx: CitationContext,
  kind: CustomerProfileKind,
  customerIds: readonly (string | null | undefined)[],
): Promise<Map<string, string>> {
  const profileIdByCustomerId = new Map<string, string>()
  const ids = Array.from(new Set(customerIds.filter((id): id is string => typeof id === 'string' && id.length > 0)))
  if (ids.length === 0 || !ctx.citationCandidates) return profileIdByCustomerId
  try {
    const scope = await resolveAiToolScope(ctx)
    if (scope.denyAll) return profileIdByCustomerId
    const em = resolveEm(ctx)
    const where = { ...scope.where, entity: { $in: ids } }
    const profiles =
      kind === 'person'
        ? await findWithDecryption(em, CustomerPersonProfile, where, undefined, scope)
        : await findWithDecryption(em, CustomerCompanyProfile, where, undefined, scope)
    for (const profile of profiles) {
      if (!isInAiToolScope(profile, scope)) continue
      const customerId = readId((profile as { entity?: unknown }).entity)
      if (customerId && !profileIdByCustomerId.has(customerId)) profileIdByCustomerId.set(customerId, profile.id)
    }
    return profileIdByCustomerId
  } catch (error) {
    if (isEncryptionUnavailableError(error)) throw error
    reportError(error, { module: 'customers', code: 'customers.ai_citations.profile_lookup_failed' })
    return new Map<string, string>()
  }
}

export async function registerCustomerListCitations(
  ctx: CitationContext,
  kind: CustomerProfileKind,
  rows: readonly { id?: string | null; label: string | null }[],
): Promise<void> {
  if (!ctx.citationCandidates || rows.length === 0) return
  const profileIds = await loadCustomerProfileIds(
    ctx,
    kind,
    rows.map((row) => row.id),
  )
  const candidates: AiCitationCandidate[] = []
  for (const row of rows) {
    const customerId = row.id
    const profileId = customerId ? profileIds.get(customerId) : undefined
    if (!customerId || !profileId) continue
    candidates.push(toCustomerCitation(kind, { customerId, profileId, label: row.label }))
  }
  registerCitations(ctx, candidates)
}
