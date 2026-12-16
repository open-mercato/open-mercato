import { z } from 'zod'
import { moneyInputSchema } from '@open-mercato/shared/lib/money'
import { customerCreditAccountCrud, customerCreditAccountRouteMetadata } from './crud'
import {
  customerCreditAccountCreateRequestSchema,
  customerCreditAccountListQuerySchema,
  customerCreditAccountUpdateRequestSchema,
} from '../../../data/validators'
import { withCreateConflictRecheck } from '../../../lib/createConflictRecheck'
import { createCustomerGroupsCrudOpenApi, createPagedListResponseSchema, defaultOkResponseSchema } from '../../openapi'

// GET (list, or detail via `?id=`) + POST (operator provisioning, D-R5-5) + PUT (limit and
// hold through the `customer_groups.credit_account.update` command, id in the body). No
// DELETE export: Release 5 has no delete route for credit accounts (§9).
export const metadata = customerCreditAccountRouteMetadata

export const GET = customerCreditAccountCrud.GET
export const POST = withCreateConflictRecheck(customerCreditAccountCrud.POST)
export const PUT = customerCreditAccountCrud.PUT

export const customerCreditAccountListItemSchema = z.object({
  id: z.string().uuid(),
  organization_id: z.string().uuid(),
  tenant_id: z.string().uuid(),
  customer_id: z.string().uuid(),
  currency_code: z.string(),
  creditLimit: moneyInputSchema.nullable(),
  exposure: moneyInputSchema.nullable(),
  available: moneyInputSchema.nullable(),
  is_on_hold: z.boolean(),
  hold_reason: z.string().nullable().optional(),
  updated_by_user_id: z.string().uuid().nullable().optional(),
  created_at: z.string().nullable().optional(),
  updated_at: z.string().nullable().optional(),
})

const customerCreditAccountCreateResponseSchema = z.object({
  id: z.string().uuid(),
  organizationId: z.string().uuid(),
  customerId: z.string().uuid(),
  currencyCode: z.string(),
  creditLimit: moneyInputSchema,
  isOnHold: z.boolean(),
  updatedAt: z.string().nullable(),
})

export const openApi = createCustomerGroupsCrudOpenApi({
  resourceName: 'CustomerCreditAccount',
  pluralName: 'CustomerCreditAccounts',
  querySchema: customerCreditAccountListQuerySchema,
  listResponseSchema: createPagedListResponseSchema(customerCreditAccountListItemSchema),
  create: {
    schema: customerCreditAccountCreateRequestSchema,
    responseSchema: customerCreditAccountCreateResponseSchema,
    description:
      'Provisions a credit account for a customer in one currency (operator only). The account currency is creditLimit.currencyCode; the customer must belong to the caller\'s selected organization, and tenant, organization and the acting user are set by the server. Answers 409 credit_account_exists for a live account in the same currency, 400 credit_currency_unsupported when the currency cannot be resolved or does not have 2 decimal places, and 400 invalid_amount for a limit that is not a non-negative decimal string within the currency precision.',
  },
  update: {
    schema: customerCreditAccountUpdateRequestSchema,
    responseSchema: defaultOkResponseSchema,
    description:
      'Changes the credit limit and the hold through the audited, undoable customer_groups.credit_account.update command. creditLimit must be in the account currency (otherwise 400 invalid_amount); a hold reason is required while the account is on hold, and lifting the hold clears it. Supports optimistic locking via the extension header.',
  },
})
