import { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { resolveContactsAccess } from '../../../lib/contacts-access'
import { findActiveContactImportForUser } from '../../../lib/contact-import-store'
import {
  CONTACTS_IMPORT_FEATURE,
  CUSTOMERS_COMPANIES_MANAGE_FEATURE,
  CUSTOMERS_COMPANIES_VIEW_FEATURE,
  CUSTOMERS_PEOPLE_MANAGE_FEATURE,
  CUSTOMERS_PEOPLE_VIEW_FEATURE,
  PROGRESS_VIEW_FEATURE,
  accessGateResponse,
  callerHasFeatures,
  contactsAccessDeps,
  contactsAccessScope,
  handleContactsRouteError,
  jsonNoStore,
  resolveContactMatchService,
  resolveContactsRouteContext,
  resolveImportEffectiveStatus,
  resolveProgressService,
  type ContactsRouteHandlerContext,
} from '../../../lib/contacts-route-support'

export const metadata = {
  GET: { requireAuth: true, requireFeatures: [CONTACTS_IMPORT_FEATURE] },
}

export async function GET(req: Request, context?: ContactsRouteHandlerContext): Promise<Response> {
  try {
    const ctx = await resolveContactsRouteContext(req, context)
    if (ctx instanceof Response) return ctx

    const crmAvailable = resolveContactMatchService(ctx.container) !== null
    const [canViewCrm, canImport, canCreateCompanies, canViewProgress] = await Promise.all([
      callerHasFeatures(ctx, [CUSTOMERS_PEOPLE_VIEW_FEATURE, CUSTOMERS_COMPANIES_VIEW_FEATURE]),
      callerHasFeatures(ctx, [CUSTOMERS_PEOPLE_MANAGE_FEATURE]),
      callerHasFeatures(ctx, [CUSTOMERS_COMPANIES_MANAGE_FEATURE]),
      callerHasFeatures(ctx, [PROGRESS_VIEW_FEATURE]),
    ])

    const access = await resolveContactsAccess(contactsAccessScope(ctx), contactsAccessDeps(ctx))
    if (!access.ok && access.code === 'channel_in_other_organization') {
      return accessGateResponse(ctx.translate, access)
    }

    const active = await findActiveContactImportForUser(ctx.em, {
      tenantId: ctx.tenantId,
      organizationId: ctx.organizationId,
      userId: ctx.userId,
    })
    const activeEffectiveStatus = active
      ? await resolveImportEffectiveStatus(resolveProgressService(ctx.container), ctx, active)
      : null
    const activeImport = active && (activeEffectiveStatus === 'queued' || activeEffectiveStatus === 'running')
      ? { id: active.id, progressJobId: active.progressJobId ?? null, effectiveStatus: activeEffectiveStatus }
      : null

    return jsonNoStore({
      channel: access.channel ? { id: access.channel.id, email: access.channel.email, status: access.channel.status } : null,
      contactsImportEnabled: access.contactsImportEnabled,
      scopeGranted: access.scopeGranted,
      gateCode: access.ok ? null : access.code,
      crmAvailable,
      canViewCrm,
      canImport,
      canCreateCompanies,
      canViewProgress,
      activeImport,
    })
  } catch (error) {
    return handleContactsRouteError(error, 'channel_ms365.contacts_status_failed')
  }
}

const importStatusSchema = z.enum(['queued', 'running', 'completed', 'failed', 'cancelled'])

const statusResponseSchema = z.object({
  channel: z.object({ id: z.string(), email: z.string().nullable(), status: z.string() }).nullable(),
  contactsImportEnabled: z.boolean(),
  scopeGranted: z.boolean(),
  gateCode: z
    .enum(['channel_not_connected', 'contacts_import_disabled', 'reauth_required', 'contacts_scope_missing'])
    .nullable(),
  crmAvailable: z.boolean(),
  canViewCrm: z.boolean(),
  canImport: z.boolean(),
  canCreateCompanies: z.boolean(),
  canViewProgress: z.boolean(),
  activeImport: z
    .object({ id: z.string(), progressJobId: z.string().nullable(), effectiveStatus: importStatusSchema })
    .nullable(),
})

const errorSchema = z.object({ error: z.string(), code: z.string().optional(), organizationId: z.string().nullable().optional() })

export const openApi: OpenApiRouteDoc = {
  tag: 'Microsoft 365',
  summary: 'Microsoft 365 contacts import status',
  methods: {
    GET: {
      summary: 'Read the contacts import status',
      description:
        'Reports the caller\'s Microsoft 365 mailbox, the tenant opt-in flag, whether Contacts.Read was granted (advisory), whether the CRM is available, the caller\'s CRM and progress permissions, and the caller\'s active import in the selected organization.',
      responses: [
        { status: 200, description: 'Contacts import status', schema: statusResponseSchema },
        { status: 400, description: 'No single organization selected (organization_scope_required)', schema: errorSchema },
        { status: 401, description: 'Unauthorized', schema: errorSchema },
        { status: 409, description: 'The mailbox is connected in another organization (channel_in_other_organization)', schema: errorSchema },
      ],
    },
  },
}
