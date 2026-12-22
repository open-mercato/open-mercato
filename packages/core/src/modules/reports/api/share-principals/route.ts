import { NextResponse } from 'next/server'
import { z } from 'zod'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { Role, User } from '@open-mercato/core/modules/auth/data/entities'
import { Organization } from '@open-mercato/core/modules/directory/data/entities'
import { resolveReportsRequestAccess } from '../../lib/access'
import { hasAnyReportFeature } from '../../lib/feature-access'
import { reportsTag, reportsErrorSchema } from '../openapi'

export const metadata = {
  // `reports.share` (folder sharing) or `reports.schedule` (schedule recipients): checked in the handler.
  GET: { requireAuth: true, requireFeatures: ['reports.view'] },
}

/** Either feature lets the caller pick people: to share a folder with, or to send a schedule to. */
const PRINCIPAL_FEATURES = ['reports.share', 'reports.schedule'] as const

const MAX_PRINCIPALS = 500

const principalsQuerySchema = z.object({
  /** `subtree` also lists users whose home organization is below the active one (view-as picker). */
  scope: z.enum(['organization', 'subtree']).default('organization'),
})

const principalsResponseSchema = z.object({
  users: z.array(z.object({ id: z.string().uuid(), label: z.string(), email: z.string().nullable() })),
  roles: z.array(z.object({ id: z.string().uuid(), name: z.string() })),
})

/**
 * Users and roles a report folder can be shared with: people of the caller's
 * tenant whose home organization is the active organization (or tenant-wide
 * users), and the tenant's roles. Gated by `reports.share` so sharing does
 * not require the auth administration features. `?scope=subtree` adds users
 * of organizations below the active one (dashboard view-as candidates).
 */
export async function GET(req: Request) {
  const resolved = await resolveReportsRequestAccess(req)
  if (!resolved.ok) return resolved.response
  const { access, em } = resolved
  if (!hasAnyReportFeature(access.userFeatures, PRINCIPAL_FEATURES)) {
    return NextResponse.json({ error: { code: 'FORBIDDEN', message: 'Requires reports.share or reports.schedule' } }, { status: 403 })
  }
  const scope = { tenantId: access.tenantId, organizationId: access.organizationId }
  const query = principalsQuerySchema.safeParse(Object.fromEntries(new URL(req.url).searchParams))
  if (!query.success) {
    return NextResponse.json({ error: { code: 'VALIDATION_FAILED', message: 'Invalid principals query' } }, { status: 400 })
  }
  const organizationIds = new Set<string>([access.organizationId])
  if (query.data.scope === 'subtree') {
    const organization = await em.findOne(Organization, { id: access.organizationId, tenant: access.tenantId } as Record<string, unknown>)
    for (const id of Array.isArray(organization?.descendantIds) ? organization!.descendantIds : []) organizationIds.add(id)
  }

  const users = await findWithDecryption(
    em,
    User,
    { tenantId: access.tenantId, deletedAt: null } as Record<string, unknown>,
    { limit: MAX_PRINCIPALS, orderBy: { createdAt: 'ASC' } } as Record<string, unknown>,
    scope,
  )
  const roles = await findWithDecryption(
    em,
    Role,
    { tenantId: access.tenantId, deletedAt: null } as Record<string, unknown>,
    { limit: MAX_PRINCIPALS, orderBy: { name: 'ASC' } } as Record<string, unknown>,
    scope,
  )

  return NextResponse.json({
    users: users
      .filter((user) => {
        const kind = (user as { kind?: string }).kind
        if (kind && kind !== 'human') return false
        return !user.organizationId || organizationIds.has(user.organizationId)
      })
      .map((user) => {
        const email = typeof user.email === 'string' ? user.email : null
        const name = typeof user.name === 'string' && user.name.trim() ? user.name.trim() : null
        return { id: user.id, label: name ?? email ?? user.id, email }
      })
      .sort((a, b) => a.label.localeCompare(b.label)),
    roles: roles.map((role) => ({ id: role.id, name: role.name })),
  })
}

export const openApi = {
  tag: reportsTag,
  summary: 'Principals a report folder can be shared with or a schedule sent to',
  methods: {
    GET: {
      summary: 'List users and roles for folder sharing and schedule recipients',
      description: 'Requires `reports.share` or `reports.schedule` (plus `reports.view`).',
      tags: [reportsTag],
      query: principalsQuerySchema,
      responses: [{ status: 200, description: 'Users and roles of the tenant', schema: principalsResponseSchema }],
      errors: [
        { status: 400, description: 'Invalid query', schema: reportsErrorSchema },
        { status: 401, description: 'Auth required', schema: reportsErrorSchema },
        { status: 403, description: 'Neither reports.share nor reports.schedule', schema: reportsErrorSchema },
      ],
    },
  },
}
