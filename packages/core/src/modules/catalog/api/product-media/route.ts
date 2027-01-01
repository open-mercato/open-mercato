import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import {
  isSelectionRejectedByFeatureScope,
  resolveOrganizationScopeForRequest,
} from '@open-mercato/core/modules/directory/utils/organizationScope'
import { SELECTED_ORGANIZATION_COOKIE } from '@open-mercato/core/modules/directory/constants'
import { isExplicitlyEmptyOrganizationScope } from '@open-mercato/shared/lib/auth/organizationScope'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { Attachment } from '@open-mercato/core/modules/attachments/data/entities'
import { buildAttachmentImageUrl, slugifyAttachmentFileName } from '@open-mercato/core/modules/attachments/lib/imageUrls'
import { CatalogProduct } from '../../data/entities'
import {
  resolveCatalogDecryptionOrganizationId,
  resolveCatalogOrganizationIds,
} from '../../lib/organizationScope'
import { E } from '#generated/entities.ids.generated'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { resolveRouteRecordReadGuard } from '@open-mercato/shared/lib/access/route'

// record_locks decision: this route is read-only (GET only) and projects the
// attachment side-table for a product. It is EXEMPT from the optimistic-lock /
// record-lock guard (Phase 4) — there is no mutating method here, and media
// uploads/deletes are owned by the attachments module's own write paths.
export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['catalog.products.view'] },
}

const querySchema = z.object({
  productId: z.string().uuid(),
})

export async function GET(request: Request) {
  const url = new URL(request.url)
  const parsed = querySchema.safeParse({ productId: url.searchParams.get('productId') })
  if (!parsed.success) {
    return NextResponse.json({ error: 'productId is required' }, { status: 400 })
  }

  const auth = await getAuthFromRequest(request)
  if (!auth) {
    throw new CrudHttpError(401, { error: 'Unauthorized' })
  }

  const container = await createRequestContainer()
  const scope = await resolveOrganizationScopeForRequest({ container, auth, request })
  if (typeof isSelectionRejectedByFeatureScope === 'function' && isSelectionRejectedByFeatureScope(scope)) {
    throw new CrudHttpError(403, { error: 'Forbidden' })
  }
  if (scope.selectionRejected) {
    const { translate } = await resolveTranslations()
    throw new CrudHttpError(
      422,
      {
        error: translate(
          'directory.errors.organizationSelectionInvalid',
          'Your selected organization is no longer available. Please re-select an organization and try again.',
        ),
        code: 'organization_selection_invalid',
      },
      { headers: { 'set-cookie': `${SELECTED_ORGANIZATION_COOKIE}=; Path=/; Max-Age=0; SameSite=Lax` } },
    )
  }
  const allowedOrganizationIds = resolveCatalogOrganizationIds(scope)
  const tenantId = scope.tenantId ?? auth.tenantId ?? null
  if (!tenantId || isExplicitlyEmptyOrganizationScope(scope) || (allowedOrganizationIds !== null && allowedOrganizationIds.length === 0)) {
    throw new CrudHttpError(404, { error: 'Product not found' })
  }
  const organizationFilter = allowedOrganizationIds === null
    ? {}
    : allowedOrganizationIds.length === 1
      ? { organizationId: allowedOrganizationIds[0] }
      : { organizationId: { $in: allowedOrganizationIds } }
  const em = (container.resolve('em') as EntityManager).fork()
  const decryptionScope = {
    tenantId,
    organizationId: resolveCatalogDecryptionOrganizationId(scope.selectedId, allowedOrganizationIds),
  }

  const product = await findOneWithDecryption(
    em,
    CatalogProduct,
    {
      id: parsed.data.productId,
      tenantId,
      ...organizationFilter,
    },
    { fields: ['id', 'organizationId', 'tenantId'] },
    decryptionScope,
  )
  if (!product) {
    throw new CrudHttpError(404, { error: 'Product not found' })
  }
  const recordAccess = resolveRouteRecordReadGuard(
    container,
    { request, auth, requiredFeatures: metadata.GET.requireFeatures },
    { organizationScope: { allowedOrganizationIds } },
  )
  if (!(await recordAccess.canRead(E.catalog.catalog_product, product.id, { organizationId: product.organizationId }))) {
    throw new CrudHttpError(404, { error: 'Product not found' })
  }

  const productTenantId = product.tenantId ?? tenantId
  const attachments = await findWithDecryption(
    em,
    Attachment,
    {
      entityId: E.catalog.catalog_product,
      recordId: product.id,
      tenantId: productTenantId,
      ...(product.organizationId ? { organizationId: product.organizationId } : {}),
    },
    { fields: ['id', 'fileName', 'url'] },
    { tenantId: productTenantId, organizationId: product.organizationId ?? null },
  )

  const items = attachments.map((attachment) => ({
    id: attachment.id,
    fileName: attachment.fileName,
    url: attachment.url,
    thumbnailUrl: buildAttachmentImageUrl(attachment.id, {
      width: 360,
      height: 360,
      slug: slugifyAttachmentFileName(attachment.fileName),
    }),
  }))

  return NextResponse.json({ items })
}

const mediaItemSchema = z.object({
  id: z.string().uuid(),
  fileName: z.string(),
  url: z.string(),
  thumbnailUrl: z.string(),
})

const mediaListResponseSchema = z.object({
  items: z.array(mediaItemSchema),
})

const errorSchema = z.object({ error: z.string(), code: z.string().optional() })

export const openApi: OpenApiRouteDoc = {
  tag: 'Catalog',
  summary: 'Product Media management',
  methods: {
    GET: {
      summary: 'List product media',
      description: 'Returns a list of media attachments for a specific product.',
      query: querySchema,
      responses: [
        {
          status: 200,
          description: 'List of product media',
          schema: mediaListResponseSchema,
        },
      ],
      errors: [
        { status: 400, description: 'Invalid query', schema: errorSchema },
        { status: 401, description: 'Unauthorized', schema: errorSchema },
        { status: 403, description: 'Missing catalog.products.view or organization outside feature scope', schema: errorSchema },
        { status: 404, description: 'Product not found in scope', schema: errorSchema },
        { status: 422, description: 'Selected organization is no longer available', schema: errorSchema },
      ],
    },
  },
}
