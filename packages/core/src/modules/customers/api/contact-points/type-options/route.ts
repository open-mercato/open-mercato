import { contactPointRequestResources } from '../requestResources'
import { resolveRouteRecordReadGuard } from '@open-mercato/shared/lib/access/route'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { contactPointTypeOptionsQuerySchema } from '../../../data/validators'
import { resolveContactPointParent } from '../../../lib/contactPoints/access'
import { contactPointReadErrors, contactPointTypeOptionsResponseSchema } from '../../../lib/contactPoints/responseSchemas'
import { contactPointResponse, withContactPointRoute, type ContactPointHandlerContext } from '../../../lib/contactPoints/routeExecution'
import { listContactPointTypeOptions } from '../../../lib/contactPoints/typeOptions'

export const metadata = { GET: { requireAuth: true } }

export async function GET(req: Request, handlerContext?: ContactPointHandlerContext) {
  return withContactPointRoute(req, await contactPointRequestResources(), contactPointTypeOptionsQuerySchema, async ({ entityId, q, page, pageSize }, context) => {
    const { em, auth, container, filterIds } = context
    const readGuard = resolveRouteRecordReadGuard(container, { request: req, auth })
    const parent = await resolveContactPointParent(em, container, { auth, filterIds, entityId, readGuard, mode: 'read' })
    const options = await listContactPointTypeOptions(em, container, {
      tenantId: parent.tenantId, organizationId: parent.organizationId, parentKind: parent.kind, q, page, pageSize,
    })
    return contactPointResponse(contactPointTypeOptionsResponseSchema, { ...options, page, pageSize })
  }, handlerContext)
}

export const openApi: OpenApiRouteDoc = {
  tag: 'Customers', summary: 'Contact point type options', methods: {
    GET: {
      summary: 'List contact point types available to this parent', query: contactPointTypeOptionsQuerySchema,
      responses: [{ status: 200, description: 'Matching contact point types', schema: contactPointTypeOptionsResponseSchema }],
      errors: contactPointReadErrors,
    },
  },
}
