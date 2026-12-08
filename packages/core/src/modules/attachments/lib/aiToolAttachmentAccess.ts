import type { AttachmentService, DescribeScopedAttachmentInput } from '@open-mercato/core/modules/attachments'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { isInAiToolScope, type AiToolScope } from '@open-mercato/core/modules/directory/utils/aiToolScope'
import type { AwilixContainer } from 'awilix'
import { buildAttachmentAccessAuth } from './access-rows'
import { attachmentParentCacheRecordId, authorizeAttachmentParentEntityRequest } from './parent-entity-access'

type AttachmentCandidate = {
  id: string
  entityId: string
  recordId: string
  tenantId?: string | null
  organizationId?: string | null
}

type AttachmentToolContext = {
  container: AwilixContainer
  userId: string | null
  apiKeyId?: string | null
  principalApiKeyId?: string
  apiKeyUserId?: string
}

export function resolveAiToolAttachmentActor(
  ctx: AttachmentToolContext,
  tenantId: string,
  organizationId: string,
) {
  return buildAttachmentAccessAuth({
    tenantId,
    organizationId,
    userId: ctx.userId,
    apiKeyId: ctx.principalApiKeyId ?? ctx.apiKeyId,
    apiKeyUserId: ctx.apiKeyUserId,
  })
}

async function describeVisibleIds(
  service: AttachmentService,
  auth: DescribeScopedAttachmentInput['auth'],
  items: Array<Omit<DescribeScopedAttachmentInput, 'auth'>>,
): Promise<string[]> {
  try {
    if (service.describeManyScoped && items.length > 1) {
      return (await service.describeManyScoped({ auth, items })).map((item) => item.id)
    }
    if (items.length === 1 && service.describeScoped) {
      await service.describeScoped({ auth, ...items[0] })
      return [items[0].attachmentId]
    }
  } catch (error) {
    if (!isCrudHttpError(error) || ![401, 403, 404, 504].includes(error.status)) throw error
    if (items.length === 1) return []
  }
  const middle = Math.ceil(items.length / 2)
  const left = await describeVisibleIds(service, auth, items.slice(0, middle))
  const right = await describeVisibleIds(service, auth, items.slice(middle))
  return [...left, ...right]
}

export async function filterAiToolAttachments<Row extends AttachmentCandidate>(
  ctx: AttachmentToolContext,
  scope: AiToolScope,
  rows: Row[],
  access?: DescribeScopedAttachmentInput['access'],
): Promise<Row[]> {
  if (scope.denyAll || rows.length === 0) return []
  const service = ctx.container.resolve<AttachmentService>('attachmentService', { allowUnregistered: true })
  if (!service?.describeScoped) return []

  const itemsByOrganization = new Map<string, Array<Omit<DescribeScopedAttachmentInput, 'auth'>>>()
  for (const row of rows) {
    if (!row.organizationId || !isInAiToolScope(row, scope)) continue
    const items = itemsByOrganization.get(row.organizationId) ?? []
    items.push({
      attachmentId: row.id,
      expectedOwner: { entityId: row.entityId, recordId: row.recordId },
      ...(access ? { access } : {}),
    })
    itemsByOrganization.set(row.organizationId, items)
  }
  const visibleIds = new Set<string>()
  const parentDecisionCache = new Map<string, Promise<boolean>>()
  for (const [organizationId, items] of itemsByOrganization) {
    const auth = resolveAiToolAttachmentActor(ctx, scope.tenantId, organizationId)
    if (!auth) continue
    const authorizedItems: Array<Omit<DescribeScopedAttachmentInput, 'auth'>> = []
    for (const item of items) {
      const entityId = item.expectedOwner.entityId
      const { recordId } = item.expectedOwner
      const cacheKey = JSON.stringify([organizationId, entityId, attachmentParentCacheRecordId(entityId, recordId)])
      let allowed = parentDecisionCache.get(cacheKey)
      if (!allowed) {
        allowed = authorizeAttachmentParentEntityRequest({
          container: ctx.container,
          auth,
          entityId,
          recordId,
          action: 'view',
          tenantId: scope.tenantId,
          organizationId,
        }).then((decision) => decision.ok)
        parentDecisionCache.set(cacheKey, allowed)
      }
      if (await allowed) authorizedItems.push(item)
    }
    if (authorizedItems.length === 0) continue
    const ids = await describeVisibleIds(service, auth, authorizedItems)
    for (const id of ids) visibleIds.add(id)
  }
  return rows.filter((row) => visibleIds.has(row.id))
}
