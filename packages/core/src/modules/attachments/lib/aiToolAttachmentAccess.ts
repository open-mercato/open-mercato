import type { AttachmentService, DescribeScopedAttachmentInput } from '@open-mercato/core/modules/attachments'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { isInAiToolScope, type AiToolScope } from '@open-mercato/core/modules/directory/utils/aiToolScope'
import type { AwilixContainer } from 'awilix'

type AttachmentCandidate = {
  id: string
  entityId: string
  recordId: string
  tenantId?: string | null
  organizationId?: string | null
}

type AttachmentToolContext = { container: AwilixContainer; userId: string | null; apiKeyId?: string | null }

export function resolveAiToolAttachmentActor(ctx: AttachmentToolContext) {
  const sub = ctx.apiKeyId ? `api_key:${ctx.apiKeyId}` : ctx.userId
  if (!sub) return null
  const keyId = sub.startsWith('api_key:') ? sub.slice('api_key:'.length) : undefined
  return { sub, ...(keyId ? { isApiKey: true, keyId } : {}) }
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
    if (!isCrudHttpError(error) || ![401, 403, 404].includes(error.status)) throw error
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
): Promise<Row[]> {
  const actor = resolveAiToolAttachmentActor(ctx)
  if (!actor || scope.denyAll || rows.length === 0) return []
  const service = ctx.container.resolve<AttachmentService>('attachmentService', { allowUnregistered: true })
  if (!service?.describeScoped) return []

  const itemsByOrganization = new Map<string, Array<Omit<DescribeScopedAttachmentInput, 'auth'>>>()
  for (const row of rows) {
    if (!row.organizationId || !isInAiToolScope(row, scope)) continue
    const items = itemsByOrganization.get(row.organizationId) ?? []
    items.push({ attachmentId: row.id, expectedOwner: { entityId: row.entityId, recordId: row.recordId } })
    itemsByOrganization.set(row.organizationId, items)
  }
  const visibleIds = new Set<string>()
  for (const [organizationId, items] of itemsByOrganization) {
    const auth = { ...actor, tenantId: scope.tenantId, orgId: organizationId }
    const ids = await describeVisibleIds(service, auth, items)
    for (const id of ids) visibleIds.add(id)
  }
  return rows.filter((row) => visibleIds.has(row.id))
}
