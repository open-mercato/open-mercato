import type { EntityManager } from '@mikro-orm/postgresql'
import { tryResolve, type SoftResolver } from '@open-mercato/shared/lib/di/tryResolve'
import { resolveTenantEncryptionService } from '@open-mercato/shared/lib/encryption/customFieldValues'
import type { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import type { CustomerPurchaseApprovalEmailKind } from '../data/entities'
import { MAX_PORTAL_APPROVAL_RECIPIENTS } from './approvalPortalAudience'
import { CUSTOMER_USERS_TABLE } from './creditIdentity'

// `customer_users` belongs to `customer_accounts`; it is read by FK id with SQL through the
// caller's `em` (no import of that module). Its `email` column is encrypted at rest, so every
// address is decrypted before use and a value that does not decrypt to an address is never
// sent to.
const CUSTOMER_USER_ENTITY_ID = 'customer_accounts:customer_user'

export type ApprovalEmailContext = {
  tenantId: string
  organizationId: string
  approvalId: string
  kind: CustomerPurchaseApprovalEmailKind
}

export type ApprovalEmailRecipient = { id: string; email: string }

type CustomerUserEmailRow = { id?: unknown; email?: unknown }

function reportUnusableAddress(context: ApprovalEmailContext): void {
  reportTelemetryError(new Error('[internal] customer user e-mail did not decrypt to an address'), {
    module: 'customer_groups',
    code: 'customer_groups.approval_email_recipient_unusable',
    attributes: {
      tenantId: context.tenantId,
      organizationId: context.organizationId,
      approvalId: context.approvalId,
      kind: context.kind,
    },
  })
}

async function decryptRecipients(
  em: EntityManager,
  container: SoftResolver,
  context: ApprovalEmailContext,
  rows: CustomerUserEmailRow[],
): Promise<ApprovalEmailRecipient[]> {
  const encryption = resolveTenantEncryptionService(em, tryResolve<TenantDataEncryptionService>(container, 'tenantEncryptionService'))
  const recipients: ApprovalEmailRecipient[] = []
  for (const row of rows) {
    if (typeof row.id !== 'string' || typeof row.email !== 'string' || !row.email) continue
    const decrypted = encryption
      ? await encryption.decryptEntityPayload(CUSTOMER_USER_ENTITY_ID, { email: row.email }, context.tenantId, context.organizationId, { recordId: row.id })
      : { email: row.email }
    const email = decrypted.email
    if (typeof email === 'string' && email.includes('@')) {
      recipients.push({ id: row.id, email })
    } else {
      reportUnusableAddress(context)
    }
  }
  return recipients
}

export async function listBuyerDeciderCandidates(
  em: EntityManager,
  container: SoftResolver,
  context: ApprovalEmailContext,
  customerId: string,
): Promise<ApprovalEmailRecipient[]> {
  const rows = await em.execute<CustomerUserEmailRow[]>(
    `select id, email from ${CUSTOMER_USERS_TABLE}
      where tenant_id = ? and organization_id = ? and customer_entity_id = ?
        and deleted_at is null and is_active = true and email is not null and email <> ''
      order by id
      limit ${MAX_PORTAL_APPROVAL_RECIPIENTS}`,
    [context.tenantId, context.organizationId, customerId],
  )
  return decryptRecipients(em, container, context, rows)
}

export async function resolveRequesterEmail(
  em: EntityManager,
  container: SoftResolver,
  context: ApprovalEmailContext,
  customerUserId: string,
): Promise<string | null> {
  const rows = await em.execute<CustomerUserEmailRow[]>(
    `select id, email from ${CUSTOMER_USERS_TABLE}
      where id = ? and tenant_id = ? and organization_id = ?
        and deleted_at is null and is_active = true
      limit 1`,
    [customerUserId, context.tenantId, context.organizationId],
  )
  const [recipient] = await decryptRecipients(em, container, context, rows)
  return recipient?.email ?? null
}
