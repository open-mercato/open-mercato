import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { attachmentPartitionVisibility, indexAttachmentPartitions } from '../../lib/partitionScope'
import { createAttachmentAccessContext } from '../../lib/access-runner'
import { requiresAttachmentAccessScan, scanAuthorizedAttachments } from '../../lib/access-query'
import { withAttachmentAccessErrors } from '../../lib/access-errors'
import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { resolveAuthorizedOrganizationIdForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import type { EntityManager } from '@mikro-orm/postgresql'
import { sql } from 'kysely'
import { Attachment, AttachmentPartition } from '../../data/entities'
import { buildAttachmentImageUrl, slugifyAttachmentFileName } from '../../lib/imageUrls'
import { readAttachmentMetadata } from '../../lib/metadata'
import type { QueryEngine } from '@open-mercato/shared/lib/query/types'
import { applyAssignmentEnrichments, resolveAssignmentEnrichments } from '../../lib/assignmentDetails'
import { buildIlikeTerm } from '@open-mercato/shared/lib/db/buildIlikeTerm'
import { ensureDefaultPartitions } from '../../lib/partitions'
import { resolveLibraryExcludedEntities } from '../../lib/access-protection'
import {
  attachmentsTag,
  attachmentListQuerySchema as openApiListQuerySchema,
  attachmentListResponseSchema,
  attachmentErrorSchema,
} from '../openapi'

const listQuerySchema = z.object({
  page: z.coerce.number().min(1).default(1),
  pageSize: z.coerce.number().min(1).max(100).default(25),
  search: z.string().optional(),
  partition: z.string().optional(),
  tags: z.string().optional(),
  sortField: z.enum(['fileName', 'fileSize', 'createdAt']).optional(),
  sortDir: z.enum(['asc', 'desc']).optional(),
})

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['attachments.view'] },
}

function buildTagFilter(raw?: string): string[] {
  if (!raw) return []
  return raw
    .split(',')
    .map((tag) => tag.trim())
    .filter((tag) => tag.length > 0)
}

function formatDateValue(value: unknown): string {
  const toDate = (): Date => {
    if (value instanceof Date) return value
    if (typeof value === 'string') {
      const parsed = new Date(value)
      if (!Number.isNaN(parsed.getTime())) return parsed
    }
    const fallback = new Date(value as any)
    if (!Number.isNaN(fallback.getTime())) return fallback
    return new Date()
  }
  return toDate().toISOString()
}

async function listAttachments(req: Request) {
  const auth = await getAuthFromRequest(req)
  if (!auth || !auth.tenantId || (!auth.orgId && !auth.isSuperAdmin)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }
  const url = new URL(req.url)
  const parsed = listQuerySchema.safeParse(Object.fromEntries(url.searchParams.entries()))
  if (!parsed.success) {
    return NextResponse.json({ error: 'Invalid query' }, { status: 400 })
  }

  const { page, pageSize, search, partition, tags, sortField, sortDir } = parsed.data
  const tagList = buildTagFilter(tags)
  const offset = (page - 1) * pageSize
  const container = await createRequestContainer()
  const organizationId = await resolveAuthorizedOrganizationIdForRequest({
    container,
    auth,
    request: req,
    allowAllOrganizations: true,
  })
  if (!organizationId && !auth.isSuperAdmin) {
    const { translate } = await resolveTranslations()
    return NextResponse.json({ error: translate('api.errors.unauthorized', 'Unauthorized') }, { status: 401 })
  }
  const scopedAuth = { ...auth, orgId: organizationId }
  const { resolve } = container
  const em = resolve('em') as EntityManager
  await ensureDefaultPartitions(em)
  let queryEngine: QueryEngine | null = null
  try {
    queryEngine = resolve('queryEngine') as QueryEngine
  } catch {
    queryEngine = null
  }
  const scope = { tenantId: auth.tenantId, organizationId }
  const partitions = await em.find(AttachmentPartition, attachmentPartitionVisibility(scope, !organizationId), { orderBy: { title: 'asc' } })
  // Owners declared `listInLibrary: false` (in the registry or durably on a partition) never
  // enter the candidate queries, so their rows cost neither a fetch nor an owner-access
  // resolver call in the records, count and facet passes below.
  const excludedEntityIds = resolveLibraryExcludedEntities(partitions)
  const qb = em.createQueryBuilder(Attachment, 'a')
  const baseFilter: Record<string, unknown> = { tenantId: auth.tenantId }
  if (organizationId) {
    baseFilter.organizationId = organizationId
  }
  if (excludedEntityIds.length > 0) {
    baseFilter.entityId = { $nin: excludedEntityIds }
  }
  qb.where(baseFilter)
  if (search && search.trim().length > 0) {
    qb.andWhere({ fileName: { $ilike: buildIlikeTerm(search.trim()) } })
  }
  if (partition && partition.trim().length > 0) {
    qb.andWhere({ partitionCode: partition.trim() })
  }
  if (tagList.length > 0) {
    qb.andWhere(`coalesce(a.storage_metadata->'tags', '[]'::jsonb) @> ?::jsonb`, [JSON.stringify(tagList)])
  }
  const countQb = qb.clone()
  const orderMap: Record<string, string> = {
    fileName: 'a.file_name',
    fileSize: 'a.file_size',
    createdAt: 'a.created_at',
  }
  const orderColumn = orderMap[sortField ?? 'createdAt'] ?? 'a.created_at'
  qb.orderBy({ [orderColumn]: sortDir === 'asc' ? 'asc' : 'desc', 'a.id': 'asc' })
  qb.limit(pageSize).offset(offset)

  const protectedScan = requiresAttachmentAccessScan(partitions)
  const accessContext = createAttachmentAccessContext(container)
  const deadline = Date.now() + 15_000
  let records: Attachment[]
  let total: number
  let authorizedTags: string[] | null = null
  if (protectedScan) {
    const scanned = await scanAuthorizedAttachments({
      auth: scopedAuth, context: accessContext, partitions, offset, limit: pageSize, deadline,
      loadBatch: (batchOffset, limit) => qb.clone().limit(limit).offset(batchOffset).getResultList(),
    })
    records = scanned.records
    total = scanned.total
    const facetQuery = em.createQueryBuilder(Attachment, 'a').where(baseFilter).orderBy({ 'a.id': 'asc' })
    const facets = await scanAuthorizedAttachments({
      auth: scopedAuth, context: accessContext, partitions, limit: 0, collectTags: true, deadline,
      loadBatch: (batchOffset, limit) => facetQuery.clone().limit(limit).offset(batchOffset).getResultList(),
    })
    authorizedTags = facets.tags
  } else {
    ;[records, total] = await Promise.all([qb.getResultList(), countQb.getCount('a.id', true)])
  }
  const partitionFor = indexAttachmentPartitions(partitions)
  const items = records.map((record) => {
    const metadata = readAttachmentMetadata(record.storageMetadata)
    const fileName = record.fileName || ''
    const isImage = typeof record.mimeType === 'string' && record.mimeType.toLowerCase().startsWith('image/')
    const thumbnailUrl = isImage
      ? buildAttachmentImageUrl(record.id, {
          width: 200,
          height: 200,
          slug: slugifyAttachmentFileName(fileName),
        })
      : undefined
    return {
      id: record.id,
      fileName,
      fileSize: record.fileSize,
      mimeType: record.mimeType,
      partitionCode: record.partitionCode,
      partitionTitle: partitionFor(record.partitionCode, record)?.title ?? null,
      url: record.url,
      createdAt: formatDateValue(record.createdAt),
      tags: metadata.tags ?? [],
      assignments: metadata.assignments ?? [],
      thumbnailUrl,
      content: record.content && record.content.trim() ? record.content : null,
    }
  })

  const allAssignments = items.flatMap((item) => item.assignments ?? [])
  const enrichments = await resolveAssignmentEnrichments(allAssignments, {
    queryEngine,
    authorization: { auth: scopedAuth, container },
    tenantId: auth.tenantId,
    organizationId,
  })
  const enrichedItems = enrichments.size
    ? items.map((item) => ({
        ...item,
        assignments: applyAssignmentEnrichments(item.assignments ?? [], enrichments),
      }))
    : items

  const totalPages = Math.max(1, Math.ceil(Number(total) / pageSize))
  let availableTags = authorizedTags ?? []
  if (!protectedScan) {
  const db = em.getKysely<any>() as any
  let tagQuery = db
    .selectFrom('attachments')
    .select(sql<string>`distinct jsonb_array_elements_text(coalesce(storage_metadata->'tags', '[]'::jsonb))`.as('tag'))
    .where('tenant_id', '=', auth.tenantId)
  if (organizationId) {
    tagQuery = tagQuery.where('organization_id', '=', organizationId)
  }
  if (excludedEntityIds.length > 0) {
    tagQuery = tagQuery.where('entity_id', 'not in', excludedEntityIds)
  }
  const tagRows = await tagQuery.orderBy('tag', 'asc').execute() as Array<{ tag?: string | null }>
  availableTags = tagRows
    .map((row) => (typeof row.tag === 'string' ? row.tag.trim() : ''))
    .filter((tag) => tag.length > 0)
  }

  return NextResponse.json({
    items: enrichedItems,
    page,
    pageSize,
    total,
    totalPages,
    availableTags,
    partitions: partitions.map((entry) => ({
      code: entry.code,
      title: entry.title,
      description: entry.description ?? null,
      isPublic: entry.isPublic ?? false,
    })),
  }, { headers: protectedScan ? { 'Cache-Control': 'private, no-store' } : undefined })
}

export const GET = withAttachmentAccessErrors(listAttachments)

export const openApi: OpenApiRouteDoc = {
  tag: attachmentsTag,
  summary: 'Attachment library management',
  methods: {
    GET: {
      summary: 'List attachments',
      description: 'Returns paginated list of attachments with optional filtering by search term, partition, and tags. Includes available tags and partitions.',
      query: openApiListQuerySchema,
      responses: [
        { status: 200, description: 'Attachments list with pagination and metadata', schema: attachmentListResponseSchema },
      ],
      errors: [
        { status: 400, description: 'Invalid query parameters', schema: attachmentErrorSchema },
        { status: 401, description: 'Unauthorized', schema: attachmentErrorSchema },
        { status: 403, description: 'Owner policy denies access', schema: attachmentErrorSchema },
        { status: 404, description: 'Attachment or owner is unavailable', schema: attachmentErrorSchema },
        { status: 504, description: 'Owner authorization timed out', schema: attachmentErrorSchema },
      ],
    },
  },
}
