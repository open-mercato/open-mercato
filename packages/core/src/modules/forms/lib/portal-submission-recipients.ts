import { TableNotFoundException } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'

const logger = createLogger('forms').child({ component: 'portal-submission-recipients' })

type PortalRecipientsDb = {
  forms_form_submission_actor: {
    submission_id: string
    organization_id: string
    user_id: string
    revoked_at: Date | null
    deleted_at: Date | null
  }
  customer_users: {
    id: string
    tenant_id: string
    organization_id: string
    is_active: boolean
    deleted_at: Date | null
  }
}

export type PortalSubmissionRecipientsArgs = {
  submissionId: string
  tenantId: string
  organizationId: string
}

/**
 * Customer users holding an active actor row on the submission. The join on
 * `customer_users` is what excludes staff actors and anonymous invitation
 * principals, which share the same `user_id` column. Fails closed to nobody.
 */
export async function resolvePortalSubmissionRecipients(
  em: EntityManager,
  args: PortalSubmissionRecipientsArgs,
): Promise<string[]> {
  try {
    const rows = await em
      .getKysely<PortalRecipientsDb>()
      .selectFrom('forms_form_submission_actor as actor')
      .innerJoin('customer_users as customer', 'customer.id', 'actor.user_id')
      .select('customer.id as id')
      .distinct()
      .where('actor.submission_id', '=', args.submissionId)
      .where('actor.organization_id', '=', args.organizationId)
      .where('actor.revoked_at', 'is', null)
      .where('actor.deleted_at', 'is', null)
      .where('customer.tenant_id', '=', args.tenantId)
      .where('customer.organization_id', '=', args.organizationId)
      .where('customer.is_active', '=', true)
      .where('customer.deleted_at', 'is', null)
      .execute()
    return rows.map((row) => row.id)
  } catch (error) {
    if (isMissingTableError(error)) return []
    logger.warn('Could not resolve the portal recipients of a submission', { submissionId: args.submissionId, err: error })
    reportTelemetryError(error, { module: 'forms', code: 'forms.portal_recipients_resolve_failed' })
    return []
  }
}

function isMissingTableError(error: unknown): boolean {
  return error instanceof TableNotFoundException || (error as { code?: unknown } | null)?.code === '42P01'
}
