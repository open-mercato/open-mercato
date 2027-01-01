import type { AwilixContainer } from 'awilix'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { buildAccessSubject } from '@open-mercato/shared/lib/access/subject'
import { createRecordReadGuard } from '@open-mercato/shared/lib/access/route'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { authorizeFeatures } from '@open-mercato/shared/security/featurePolicy'
import type { MessageObjectTypeDefinition, ObjectPreviewData } from '@open-mercato/shared/modules/messages/types'
import type { EntityManager } from '@mikro-orm/postgresql'
import { E } from '#generated/entities.ids.generated'
import { CustomerCompanyProfile, CustomerDeal, CustomerEntity, CustomerPersonProfile } from '../data/entities'

type PreviewContext = {
  tenantId: string
  organizationId?: string | null
}

function formatCurrency(amount: string | null | undefined, currency: string | null | undefined): string | null {
  if (!amount) return null
  const value = Number(amount)
  if (!Number.isFinite(value)) return currency ? `${amount} ${currency}` : amount
  if (!currency) return value.toLocaleString()
  try {
    return new Intl.NumberFormat(undefined, { style: 'currency', currency }).format(value)
  } catch {
    return `${value.toLocaleString()} ${currency}`
  }
}

function statusColor(status: string | null | undefined): string | undefined {
  if (!status) return undefined
  const value = status.toLowerCase()
  if (value.includes('won') || value.includes('active') || value.includes('qualified')) return 'green'
  if (value.includes('lost') || value.includes('rejected') || value.includes('inactive')) return 'red'
  if (value.includes('open') || value.includes('new') || value.includes('pending')) return 'amber'
  return 'blue'
}

async function resolveEm() {
  const { resolve } = await createRequestContainer()
  return resolve('em') as EntityManager
}

export async function loadCustomerPersonPreview(entityId: string, ctx: PreviewContext): Promise<ObjectPreviewData> {
  const { t } = await resolveTranslations()
  const defaultTitle = t('customers.messageObjects.person.title')

  if (!ctx.organizationId) {
    return { title: defaultTitle, subtitle: entityId }
  }

  const em = await resolveEm()
  const entity = await findOneWithDecryption(
    em,
    CustomerEntity,
    {
      id: entityId,
      kind: 'person',
      tenantId: ctx.tenantId,
      organizationId: ctx.organizationId,
      deletedAt: null,
    },
    undefined,
    { tenantId: ctx.tenantId, organizationId: ctx.organizationId },
  )

  if (!entity) {
    return { title: defaultTitle, subtitle: entityId, status: t('customers.messageObjects.notFound'), statusColor: 'gray' }
  }

  const profile = await findOneWithDecryption(
    em,
    CustomerPersonProfile,
    {
      entity,
      tenantId: ctx.tenantId,
      organizationId: ctx.organizationId,
    },
    undefined,
    { tenantId: ctx.tenantId, organizationId: ctx.organizationId },
  )

  const subtitleParts = [entity.primaryEmail, entity.primaryPhone]
    .filter((part): part is string => Boolean(part && part.trim().length > 0))
  const metadata: Record<string, string> = {}
  const phoneLabel = t('customers.people.detail.highlights.primaryPhone')
  const jobTitleLabel = t('customers.people.detail.fields.jobTitle')
  if (entity.primaryPhone && entity.primaryPhone.trim().length > 0) metadata[phoneLabel] = entity.primaryPhone
  if (profile?.jobTitle && profile.jobTitle.trim().length > 0) metadata[jobTitleLabel] = profile.jobTitle

  return {
    title: entity.displayName,
    subtitle: subtitleParts.join(' • ') || entityId,
    status: entity.status ?? undefined,
    statusColor: statusColor(entity.status),
    metadata: Object.keys(metadata).length > 0 ? metadata : undefined,
  }
}

export async function loadCustomerCompanyPreview(entityId: string, ctx: PreviewContext): Promise<ObjectPreviewData> {
  const { t } = await resolveTranslations()
  const defaultTitle = t('customers.messageObjects.company.title')

  if (!ctx.organizationId) {
    return { title: defaultTitle, subtitle: entityId }
  }

  const em = await resolveEm()
  const entity = await findOneWithDecryption(
    em,
    CustomerEntity,
    {
      id: entityId,
      kind: 'company',
      tenantId: ctx.tenantId,
      organizationId: ctx.organizationId,
      deletedAt: null,
    },
    undefined,
    { tenantId: ctx.tenantId, organizationId: ctx.organizationId },
  )

  if (!entity) {
    return { title: defaultTitle, subtitle: entityId, status: t('customers.messageObjects.notFound'), statusColor: 'gray' }
  }

  const profile = await findOneWithDecryption(
    em,
    CustomerCompanyProfile,
    {
      entity,
      tenantId: ctx.tenantId,
      organizationId: ctx.organizationId,
    },
    undefined,
    { tenantId: ctx.tenantId, organizationId: ctx.organizationId },
  )

  const subtitleParts = [entity.primaryEmail, entity.primaryPhone]
    .filter((part): part is string => Boolean(part && part.trim().length > 0))
  const metadata: Record<string, string> = {}
  const phoneLabel = t('customers.companies.detail.highlights.primaryPhone')
  const industryLabel = t('customers.companies.detail.fields.industry')
  if (entity.primaryPhone && entity.primaryPhone.trim().length > 0) metadata[phoneLabel] = entity.primaryPhone
  if (profile?.industry && profile.industry.trim().length > 0) metadata[industryLabel] = profile.industry

  return {
    title: entity.displayName,
    subtitle: subtitleParts.join(' • ') || entityId,
    status: entity.status ?? undefined,
    statusColor: statusColor(entity.status),
    metadata: Object.keys(metadata).length > 0 ? metadata : undefined,
  }
}

function formatProjectedDealPreview(
  entityId: string,
  deal: Record<string, unknown>,
  labels: { defaultTitle: string; valueLabel: string; probabilityLabel: string },
): ObjectPreviewData {
  const rawTitle = typeof deal.title === 'string' && deal.title.length > 0 ? deal.title : labels.defaultTitle
  const rawAmount = deal.valueAmount
  const rawCurrency = typeof deal.valueCurrency === 'string' ? deal.valueCurrency : null
  const amount = typeof rawAmount === 'string' || typeof rawAmount === 'number'
    ? (() => {
      const text = String(rawAmount)
      return Number.isFinite(Number(text)) ? formatCurrency(text, rawCurrency) : text
    })()
    : null
  const rawProbability = deal.probability
  const probability = typeof rawProbability === 'number'
    ? `${rawProbability}%`
    : typeof rawProbability === 'string' && rawProbability.length > 0
      ? rawProbability
      : null
  const status = typeof deal.status === 'string' ? deal.status : undefined
  const subtitle = [amount, probability].filter((part): part is string => Boolean(part && part.length > 0)).join(' • ')
  const metadata: Record<string, string> = {}
  if (amount) metadata[labels.valueLabel] = amount
  if (probability) metadata[labels.probabilityLabel] = probability

  return {
    title: rawTitle,
    subtitle: subtitle || entityId,
    status,
    statusColor: statusColor(status),
    metadata: Object.keys(metadata).length > 0 ? metadata : undefined,
  }
}

export const loadAuthorizedCustomerDealPreview: NonNullable<MessageObjectTypeDefinition['loadAuthorizedPreview']> = async (
  entityId,
  { userId, tenantId, organizationId, grantedFeatures, container },
) => {
  if (!userId || !tenantId || !organizationId) return null
  if (!authorizeFeatures(['customers.deals.view'], { grantedFeatures })) return null

  const subject = buildAccessSubject({
    auth: { sub: userId, tenantId, orgId: organizationId },
    requiredFeatures: ['customers.deals.view'],
    effectiveOrganizationId: organizationId,
  })
  const recordAccess = createRecordReadGuard(container as AwilixContainer, subject)
  if (!(await recordAccess.canRead(E.customers.customer_deal, entityId))) return null

  const em = container.resolve<EntityManager>('em')
  const deal = await findOneWithDecryption(
    em,
    CustomerDeal,
    {
      id: entityId,
      tenantId,
      organizationId,
      deletedAt: null,
    },
    undefined,
    { tenantId, organizationId },
  )
  if (!deal) return null

  const projected = await recordAccess.projectRecord(E.customers.customer_deal, {
    id: deal.id,
    organizationId: deal.organizationId,
    title: deal.title,
    valueAmount: deal.valueAmount,
    valueCurrency: deal.valueCurrency,
    probability: deal.probability,
    status: deal.status,
  })
  const { t } = await resolveTranslations()
  return formatProjectedDealPreview(entityId, projected, {
    defaultTitle: t('customers.messageObjects.deal.title'),
    valueLabel: t('customers.deals.detail.fields.value'),
    probabilityLabel: t('customers.deals.detail.fields.probability'),
  })
}

export async function loadCustomerDealPreview(entityId: string, ctx: PreviewContext): Promise<ObjectPreviewData> {
  const { t } = await resolveTranslations()
  const defaultTitle = t('customers.messageObjects.deal.title')

  if (!ctx.organizationId) {
    return { title: defaultTitle, subtitle: entityId }
  }

  const em = await resolveEm()
  const deal = await findOneWithDecryption(
    em,
    CustomerDeal,
    {
      id: entityId,
      tenantId: ctx.tenantId,
      organizationId: ctx.organizationId,
      deletedAt: null,
    },
    undefined,
    { tenantId: ctx.tenantId, organizationId: ctx.organizationId },
  )

  if (!deal) {
    return { title: defaultTitle, subtitle: entityId, status: t('customers.messageObjects.notFound'), statusColor: 'gray' }
  }

  return formatProjectedDealPreview(
    entityId,
    {
      title: deal.title,
      valueAmount: deal.valueAmount,
      valueCurrency: deal.valueCurrency,
      probability: deal.probability,
      status: deal.status,
    },
    {
      defaultTitle,
      valueLabel: t('customers.deals.detail.fields.value'),
      probabilityLabel: t('customers.deals.detail.fields.probability'),
    },
  )
}

