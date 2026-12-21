<<<<<<< HEAD
=======
import { organizationEventScope } from '@open-mercato/shared/lib/events/organization-scope'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { InboxDiscrepancy } from '../../../../../data/entities'
import { resolveCustomerEntityIdByEmail } from '../../../../../lib/executionHelpers'
>>>>>>> e8e1e8a834 (fix(inbox_ops): preserve incoming orders and make proposal retries safe (#13568) (#13576))
import type { ZodError } from 'zod'
import { NextResponse } from 'next/server'
import { LockMode } from '@mikro-orm/core'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { runWithCacheTenant } from '@open-mercato/cache'
import { enforceCommandOptimisticLockWithGuards } from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import { actionEditSchema, validateActionPayloadForType } from '../../../../../data/validators'
import { emitInboxOpsEvent } from '../../../../../events'
import { resolveCache, invalidateCountsCache } from '../../../../../lib/cache'
import {
  resolveRequestContext,
  resolveActionAndProposal,
  handleRouteError,
  isErrorResponse,
} from '../../../../routeHelpers'
import { createLogger } from '@open-mercato/shared/lib/logger'

const logger = createLogger('inbox_ops').child({ component: 'action-edit' })

export const metadata = {
  PATCH: { requireAuth: true, requireFeatures: ['inbox_ops.proposals.manage'] },
}

function invalidPayloadResponse(error: ZodError) {
  return NextResponse.json({ error: 'Invalid payload', details: error.issues }, { status: 400 })
}

export async function PATCH(req: Request) {
  try {
    let body: unknown
    try {
      body = await req.json()
    } catch {
      return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 })
    }

    const parsed = actionEditSchema.safeParse(body)
    if (!parsed.success) return invalidPayloadResponse(parsed.error)

    const ctx = await resolveRequestContext(req)
    const result = await ctx.em.transactional(async (em) => {
      const resolved = await resolveActionAndProposal(new URL(req.url), { ...ctx, em }, LockMode.PESSIMISTIC_WRITE)
      if (isErrorResponse(resolved)) return resolved

      const { action } = resolved
      if (action.status !== 'pending' && action.status !== 'failed') {
        return NextResponse.json({ error: 'Action already processed' }, { status: 409 })
      }

      // Optimistic lock: refuse a stale overwrite when two tabs edit the same action
      // payload. Strictly additive — a no-op without the expected-version header.
      try {
        await enforceCommandOptimisticLockWithGuards(ctx.container, {
          resourceKind: 'inbox_ops.action',
          resourceId: action.id,
          current: action.updatedAt ?? null,
          request: req,
        })
      } catch (err) {
        if (isCrudHttpError(err)) return NextResponse.json(err.body, { status: err.status })
        throw err
      }

<<<<<<< HEAD
      let mergedPayload = { ...action.payload as Record<string, unknown>, ...parsed.data.payload }
=======
      const mergePayload = (payload: Record<string, unknown>) => {
        const merged = { ...action.payload as Record<string, unknown>, ...payload }
        if (action.actionType === 'update_shipment') {
          if (merged.shipmentId === '') delete merged.shipmentId
          if (merged.shipmentNumber === '') delete merged.shipmentNumber
        }
        if (action.actionType === 'update_order' || action.actionType === 'update_shipment') {
          if (merged.orderId === '') delete merged.orderId
        }
        if (action.actionType === 'create_order' || action.actionType === 'create_quote') {
          if (merged.customerEmail === '') delete merged.customerEmail
          if (merged.customerEmail !== action.payload.customerEmail || merged.customerName !== action.payload.customerName) {
            delete merged.customerEntityId
            delete merged.billingAddressId
            delete merged.shippingAddressId
          }
        }
        return action.actionType === 'create_contact' || action.actionType === 'link_contact'
          ? normalizeContactTypeFields(merged)
          : merged
      }
      let mergedPayload = mergePayload(parsed.data.payload)
>>>>>>> e8e1e8a834 (fix(inbox_ops): preserve incoming orders and make proposal retries safe (#13568) (#13576))
      const { getInboxAction } = await import('@/.mercato/generated/inbox-actions.generated')
      const definition = getInboxAction(action.actionType)
      const validatePayload = (payload: Record<string, unknown>) => {
        const validation = validateActionPayloadForType(action.actionType, payload, definition?.payloadSchema)
        return validation.success ? null : NextResponse.json({ error: validation.error }, { status: 400 })
      }
      let payloadError = validatePayload(mergedPayload)
      if (payloadError) return payloadError

      const guardResult = await runRouteMutationGuards({
        container: ctx.container,
        req,
        auth: {
          tenantId: ctx.tenantId,
          organizationId: ctx.organizationId,
          userId: ctx.userId,
        },
        input: {
          resourceKind: 'inbox_ops:inbox_proposal_action',
          resourceId: action.id,
          operation: 'update',
          mutationPayload: parsed.data,
        },
      })
      if (!guardResult.ok) {
        return guardResult.response
      }
      if (guardResult.modifiedPayload) {
        const updated = actionEditSchema.safeParse(guardResult.modifiedPayload)
        if (!updated.success) return invalidPayloadResponse(updated.error)
        mergedPayload = { ...action.payload as Record<string, unknown>, ...updated.data.payload }
        payloadError = validatePayload(mergedPayload)
        if (payloadError) return payloadError
      }

      const recipientChanged = action.actionType === 'draft_reply' && action.payload.to !== mergedPayload.to
      action.payload = mergedPayload
      await em.flush()
      if (recipientChanged && typeof mergedPayload.to === 'string') {
        const to = mergedPayload.to.trim().toLowerCase()
        const contactId = await resolveCustomerEntityIdByEmail({ ...ctx, em }, to)
        const errors = await findWithDecryption(
          em, InboxDiscrepancy,
          { ...ctx.scope, proposalId: action.proposalId, actionId: action.id, type: 'unknown_contact', resolved: false, deletedAt: null },
          undefined, ctx.scope,
        )
        for (const error of errors) error.resolved = true
        action.matchedEntityId = contactId
        action.matchedEntityType = null
        if (!contactId) {
          em.persist(em.create(InboxDiscrepancy, {
            ...ctx.scope, proposalId: action.proposalId, actionId: action.id, type: 'unknown_contact',
            severity: 'error', description: 'inbox_ops.discrepancy.desc.draft_reply_no_contact', foundValue: to,
          }))
        }
        await em.flush()
      } else if (action.actionType === 'create_order' || action.actionType === 'create_quote') {
        const { revalidateOrder } = await import('../../../../../lib/revalidateOrder')
        await revalidateOrder(em, action, ctx.scope, ctx.container, { edited: true })
        await em.flush()
      }
      return { action, guardResult }
    })
    if (result instanceof Response) return result
    const { action, guardResult } = result

    await guardResult.runAfterSuccess()

    const cache = resolveCache(ctx.container)
    await runWithCacheTenant(ctx.tenantId, () => invalidateCountsCache(cache, ctx.tenantId))

    try {
      await emitInboxOpsEvent('inbox_ops.action.edited', {
        actionId: action.id,
        proposalId: action.proposalId,
        actionType: action.actionType,
        tenantId: ctx.tenantId,
        organizationId: ctx.organizationId,
      })
    } catch (eventError) {
      logger.error('Failed to emit event', { err: eventError })
    }

    return NextResponse.json({ ok: true, action })
  } catch (err) {
    return handleRouteError(err, 'edit action')
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: 'InboxOps',
  summary: 'Edit action',
  methods: {
    PATCH: {
      summary: 'Edit action payload before accepting',
      responses: [
        { status: 200, description: 'Action updated' },
        { status: 404, description: 'Action not found' },
        { status: 409, description: 'Action already processed or stale (optimistic-lock conflict)' },
      ],
    },
  },
}
