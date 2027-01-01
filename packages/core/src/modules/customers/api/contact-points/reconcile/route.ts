import { contactPointRequestResources } from '../requestResources'
import type { CommandBus } from '@open-mercato/shared/lib/commands'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { contactPointReconcileRequestSchema } from '../../../data/validators'
import { buildContactPointCommandContext, resolveContactPointParent } from '../../../lib/contactPoints/access'
import { contactPointReconcileResponseSchema, contactPointWriteResponses } from '../../../lib/contactPoints/responseSchemas'
import {
  bindReconcileTarget, contactPointGuardAuth, contactPointResponse, executeInRouteTransaction, withContactPointRoute,
  type ContactPointHandlerContext,
} from '../../../lib/contactPoints/routeExecution'
import { runReconcileGuardPass } from '../../../lib/contactPoints/routeGuards'

export const metadata = { POST: { requireAuth: true } }

export async function POST(req: Request, handlerContext?: ContactPointHandlerContext) {
  return withContactPointRoute(req, await contactPointRequestResources(), contactPointReconcileRequestSchema, async ({ entityId, kinds }, context) => {
    const { em, container, auth, filterIds, scope } = context
    const parent = await resolveContactPointParent(em, container, { auth, filterIds, entityId, mode: 'write' })
    const pass = await runReconcileGuardPass({
      container, req, auth: contactPointGuardAuth(context, parent), parentId: parent.id, entityId, kinds,
    })
    if (!pass.ok) return pass.response
    const { result } = await executeInRouteTransaction({
      em, commandBus: container.resolve<CommandBus>('commandBus'), commandId: 'customers.contact_points.reconcile',
      input: { ...pass.input, tenantId: parent.tenantId, organizationId: parent.organizationId },
      ctx: buildContactPointCommandContext(req, auth, container, scope),
      bind: (transactionLifetime) => bindReconcileTarget({ em, transactionLifetime, entityId, guardedKinds: pass.input.kinds }),
    })
    await pass.runAfterSuccess(parent.id)
    return contactPointResponse(contactPointReconcileResponseSchema, result)
  }, handlerContext)
}

export const openApi: OpenApiRouteDoc = {
  tag: 'Customers', summary: 'Reconcile contact points', methods: {
    POST: {
      summary: 'Reconcile stored primary rows with the parent projections',
      requestBody: { schema: contactPointReconcileRequestSchema },
      ...contactPointWriteResponses(200, contactPointReconcileResponseSchema, false),
    },
  },
}
