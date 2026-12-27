import { NextResponse } from 'next/server'
import { z } from 'zod'
import { loadCustomFieldValues } from '@open-mercato/shared/lib/crud/custom-fields'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { CheckoutLink } from '../../../data/entities'
import { checkoutLinkCartTemplateLinesSchema } from '../../../data/validators'
import { serializeLinkRecord } from '../../../commands/links'
import {
  loadLiveCartTemplateLines,
  assertFlatRateMatchesLineCurrency,
  prepareLinkCartTemplateLines,
  resolveCartTemplateTarget,
  serializeCartTemplateLine,
  splitCartTemplateLinesBody,
  syncLinkCartTemplateLines,
} from '../../../lib/cartTemplateLines'
import { CHECKOUT_ENTITY_IDS } from '../../../lib/constants'
import { requireCheckoutScope, resolveLoadedCheckoutCustomFields } from '../../../lib/utils'
import { linkResponseSchema } from '../route'
import {
  attachOperationMetadataHeader,
  buildCommandRuntimeContext,
  handleCheckoutRouteError,
  requireAdminContext,
} from '../../helpers'
import { checkoutTag } from '../../openapi'

export const metadata = {
  path: '/checkout/links/[id]',
  GET: { requireAuth: true, requireFeatures: ['checkout.view'] },
  PUT: { requireAuth: true, requireFeatures: ['checkout.edit'] },
  DELETE: { requireAuth: true, requireFeatures: ['checkout.delete'] },
}

export async function GET(req: Request, { params }: { params: Promise<{ id: string }> | { id: string } }) {
  try {
    const { auth, em } = await requireAdminContext(req)
    const resolvedParams = await params
    const link = await findOneWithDecryption(em, CheckoutLink, {
      id: resolvedParams.id,
      organizationId: auth.orgId,
      tenantId: auth.tenantId,
      deletedAt: null,
    }, undefined, { organizationId: auth.orgId, tenantId: auth.tenantId })
    if (!link) {
      return NextResponse.json({ error: 'Link not found' }, { status: 404 })
    }
    const customValues = await loadCustomFieldValues({
      em,
      entityId: CHECKOUT_ENTITY_IDS.link,
      recordIds: [link.id],
      tenantIdByRecord: { [link.id]: auth.tenantId },
      organizationIdByRecord: { [link.id]: auth.orgId },
    })
    const cartTemplateLines = await loadLiveCartTemplateLines(em, link.id, requireCheckoutScope({ auth }))
    return NextResponse.json({
      ...serializeLinkRecord(link),
      customFields: resolveLoadedCheckoutCustomFields(customValues[link.id]),
      cartTemplateLines: cartTemplateLines.map(serializeCartTemplateLine),
    })
  } catch (error) {
    return handleCheckoutRouteError(error)
  }
}

export async function PUT(req: Request, { params }: { params: Promise<{ id: string }> | { id: string } }) {
  try {
    const { auth, container, commandBus, em } = await requireAdminContext(req)
    const resolvedParams = await params
    const body = await req.json().catch(() => ({}))
    const { linkBody, rawLines, present } = splitCartTemplateLinesBody(body)
    const scope = requireCheckoutScope({ auth })
    const ctx = buildCommandRuntimeContext(req, container, auth)
    const flatRateChanges = Object.prototype.hasOwnProperty.call(linkBody, 'flatRateShipping')
    const link = present || flatRateChanges
      ? await findOneWithDecryption(em, CheckoutLink, {
          id: resolvedParams.id,
          organizationId: scope.organizationId,
          tenantId: scope.tenantId,
          deletedAt: null,
        }, undefined, scope)
      : null
    const existingRows = link ? await loadLiveCartTemplateLines(em, link.id, scope) : []
    const target = link ? resolveCartTemplateTarget(linkBody, link) : null
    const lines = target && present
      ? await prepareLinkCartTemplateLines({
          rawLines,
          target,
          existingRows,
          container,
          scope,
        })
      : null
    if (target && !present && target.checkoutType === 'simple_checkout') {
      assertFlatRateMatchesLineCurrency(target.flatRateCurrencyCode, existingRows[0]?.currencyCode)
    }
    const { result, logEntry } = await commandBus.execute<Record<string, unknown>, { ok: true; slug: string }>('checkout.link.update', {
      input: { ...linkBody, id: resolvedParams.id },
      ctx,
    })
    if (link && lines) await syncLinkCartTemplateLines({ commandBus, ctx, linkId: link.id, lines, existingRows })
    return attachOperationMetadataHeader(
      NextResponse.json(result),
      logEntry,
      { resourceKind: 'checkout.link', resourceId: resolvedParams.id },
    )
  } catch (error) {
    return handleCheckoutRouteError(error)
  }
}

export async function DELETE(req: Request, { params }: { params: Promise<{ id: string }> | { id: string } }) {
  try {
    const { auth, container, commandBus } = await requireAdminContext(req)
    const resolvedParams = await params
    const { result, logEntry } = await commandBus.execute<Record<string, unknown>, { ok: true }>('checkout.link.delete', {
      input: { id: resolvedParams.id },
      ctx: buildCommandRuntimeContext(req, container, auth),
    })
    return attachOperationMetadataHeader(
      NextResponse.json(result),
      logEntry,
      { resourceKind: 'checkout.link', resourceId: resolvedParams.id },
    )
  } catch (error) {
    return handleCheckoutRouteError(error)
  }
}

const cartTemplateLineResponseSchema = z.object({
  id: z.string().uuid(),
  productId: z.string().uuid().nullable(),
  variantId: z.string().uuid().nullable(),
  name: z.string(),
  description: z.string().nullable(),
  sku: z.string().nullable(),
  quantity: z.number().int(),
  unitPriceOverride: z.object({ amount: z.string(), currencyCode: z.string() }).nullable(),
  currencyCode: z.string(),
  imageUrl: z.string().nullable(),
  isQuantityEditable: z.boolean(),
  sortOrder: z.number().int(),
  updatedAt: z.string().datetime().nullable(),
})

export const openApi = {
  tags: [checkoutTag],
  methods: {
    GET: {
      summary: 'Get a checkout link',
      responses: [{
        status: 200,
        description: 'The checkout link with its custom fields and live cart template lines in order',
        schema: linkResponseSchema.extend({
          customFields: z.record(z.string(), z.unknown()),
          cartTemplateLines: z.array(cartTemplateLineResponseSchema),
        }),
      }],
    },
    PUT: {
      summary: 'Update a checkout link',
      description: 'Accepts the link fields. `cartTemplateLines`, when present, is the full desired list in order: lines not named are deleted, named lines are updated, new lines are created. Absent leaves the lines unchanged.',
      requestBody: {
        schema: z.object({ cartTemplateLines: checkoutLinkCartTemplateLinesSchema.optional() }).loose(),
      },
      responses: [{
        status: 200,
        description: 'Updated checkout link',
        schema: z.object({ ok: z.literal(true), slug: z.string() }).loose(),
      }],
    },
    DELETE: {
      summary: 'Delete a checkout link',
      responses: [{ status: 200, description: 'Deleted checkout link', schema: z.object({ ok: z.literal(true) }) }],
    },
  },
}

export default { GET, PUT, DELETE }
