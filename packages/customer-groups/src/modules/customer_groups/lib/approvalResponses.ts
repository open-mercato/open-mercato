import { z } from 'zod'
import { moneyInputSchema, serializeMoney, type MoneyInput } from '@open-mercato/shared/lib/money'
import {
  customerPurchaseApprovalActorTypeSchema,
  customerPurchaseApprovalSlotDecisionSchema,
  customerPurchaseApprovalStatusSchema,
  customerPurchaseApprovalSubjectTypeSchema,
  customerPurchaseApprovalWithdrawnReasonSchema,
} from '../data/validators'
import type { ApprovalView } from '../services/customerPurchaseApprovalService'

export type ApprovalViewResponse = Omit<ApprovalView, 'amountGross'> & { amountGross: MoneyInput }

// Every staff and portal approval response writes the amount as `MoneyInput` (spec §9 "Money on
// the wire"); a `Money` object never reaches `NextResponse.json`.
export function serializeApprovalView(view: ApprovalView): ApprovalViewResponse {
  return { ...view, amountGross: serializeMoney(view.amountGross) }
}

const approvalActorSchema = z.object({
  actorType: customerPurchaseApprovalActorTypeSchema,
  actorId: z.string().uuid(),
})

const approvalSlotSchema = z.object({
  decision: customerPurchaseApprovalSlotDecisionSchema,
  decidedBy: approvalActorSchema.nullable(),
  decidedAt: z.string().nullable(),
  note: z.string().nullable(),
})

export const approvalViewResponseSchema = z.object({
  id: z.string().uuid(),
  customerId: z.string().uuid(),
  subjectType: customerPurchaseApprovalSubjectTypeSchema,
  subjectId: z.string().uuid(),
  amountGross: moneyInputSchema,
  approvalPolicy: z.enum(['buyer', 'merchant', 'both']),
  status: customerPurchaseApprovalStatusSchema,
  requestedBy: approvalActorSchema,
  buyer: approvalSlotSchema,
  merchant: approvalSlotSchema,
  withdrawnReason: customerPurchaseApprovalWithdrawnReasonSchema.nullable(),
  decidedAt: z.string().nullable(),
  expiresAt: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
})

export const approvalItemResponseSchema = z.object({ item: approvalViewResponseSchema })

export const approvalListResponseSchema = z.object({
  items: z.array(approvalViewResponseSchema),
  total: z.number().int(),
  page: z.number().int(),
  pageSize: z.number().int(),
  totalPages: z.number().int(),
})

export const approvalErrorResponseSchema = z.object({ error: z.string(), code: z.string().optional() })

const approvalSlotDecisionDetailsSchema = z.object({
  decision: customerPurchaseApprovalSlotDecisionSchema,
  decidedBy: approvalActorSchema.nullable(),
  decidedAt: z.string().nullable(),
})

export const approvalNotPendingResponseSchema = z.object({
  error: z.string(),
  code: z.string(),
  status: customerPurchaseApprovalStatusSchema.nullable().optional(),
  buyerDecision: customerPurchaseApprovalSlotDecisionSchema.nullable().optional(),
  merchantDecision: customerPurchaseApprovalSlotDecisionSchema.nullable().optional(),
  buyer: approvalSlotDecisionDetailsSchema.nullable().optional(),
  merchant: approvalSlotDecisionDetailsSchema.nullable().optional(),
})
