import { createRequire } from 'node:module'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { z } from 'zod'
import { bootstrapFromAppRoot } from '@open-mercato/shared/lib/bootstrap/dynamicLoader'
import { installNextSubpathResolveHook } from '@open-mercato/shared/lib/bootstrap/next-subpath-resolve-hook'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { runInOwnedRequestScope } from '@open-mercato/shared/lib/di/request-scope'
import { readRequestCost } from '@open-mercato/shared/lib/db/requestCost'
import { getOrm } from '@open-mercato/shared/lib/db/mikro'
import { createRecordAccess, createKyselyIdQueryRunner, getRecordAccess } from '@open-mercato/shared/lib/access/facade'
import type { filterRecordLockTargetReaders as FilterRecordLockTargetReaders } from '@open-mercato/enterprise/modules/record_locks/lib/recordReadAccess'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'

const schema = z.object({
  appRoot: z.string().min(1), tenantId: z.string().uuid(), organizationId: z.string().uuid(),
  resourceKind: z.string().min(1), resourceId: z.string().uuid(), hiddenResourceId: z.string().uuid(), interactionId: z.string().uuid(), userIds: z.array(z.string().uuid()).min(2),
})
const input = schema.parse(JSON.parse(process.env.OM_LOCK_RECIPIENT_PROBE ?? '{}'))
if (process.env.OM_INTEGRATION_TEST !== 'true' || !process.env.DATABASE_URL) {
  throw new Error('[internal] Recipient probe requires the managed integration environment')
}
let container: Awaited<ReturnType<typeof createRequestContainer>> | null = null
let bootstrapped = false
try {
  installNextSubpathResolveHook()
  await bootstrapFromAppRoot(input.appRoot)
  bootstrapped = true
  const requireFromApp = createRequire(path.join(input.appRoot, 'package.json'))
  const recordReadAccessPath = requireFromApp.resolve('@open-mercato/enterprise/modules/record_locks/lib/recordReadAccess')
  const { filterRecordLockTargetReaders } = await import(pathToFileURL(recordReadAccessPath).href) as {
    filterRecordLockTargetReaders: typeof FilterRecordLockTargetReaders
  }
  container = await createRequestContainer()
  const em = container.resolve<EntityManager>('em')
  const rbac = container.resolve<RbacService>('rbacService')
  const target = { tenantId: input.tenantId, organizationId: input.organizationId, resourceKind: input.resourceKind, resourceId: input.resourceId }
  const sqlStatements: string[] = []
  const connection = em.getConnection()
  const execute = connection.execute
  connection.execute = function (this: typeof connection, ...args: Parameters<typeof execute>) {
    if (typeof args[0] === 'string') sqlStatements.push(args[0])
    return Reflect.apply(execute, this, args)
  } as typeof execute
  const hook = getRecordAccess(container).queryHook
  const entityId = 'customers:customer_deal'
  if (!hook || !hook.governs(entityId)) throw new Error('[internal] Probe requires the actual governing row provider')
  const governingHook = hook

  async function measure(ids: string[], withProvider: boolean, resourceId = input.resourceId, resourceKind = input.resourceKind) {
    const decisions: string[] = []
    const firstStatement = sqlStatements.length
    return runInOwnedRequestScope(async () => {
      const allowed = await filterRecordLockTargetReaders(em, rbac, { ...target, resourceId, resourceKind }, ids, withProvider ? (readEm) => createRecordAccess({
        queryHook: { governs: (entity) => governingHook.governs(entity), decide: async (entity, subject) => {
          const decision = await governingHook.decide(entity, subject)
          decisions.push(decision.kind)
          return decision
        } }, runIdQuery: createKyselyIdQueryRunner(() => readEm),
      }) : undefined)
      const cost = readRequestCost()
      if (!cost) throw new Error('[internal] Actual recipient SQL accounting is unavailable')
      return { allowed: allowed.length, decisions, shareQueries: sqlStatements.slice(firstStatement).filter((query) => /\bfrom\s+"?customer_email_conversation_shares"?\b/i.test(query)).length, statements: cost.statements - (cost.byTable.encryption_maps ?? 0), byTable: cost.byTable }
    })
  }
  await measure(input.userIds, false)
  await measure(input.userIds, true)
  const absent = { single: await measure(input.userIds.slice(0, 1), false), multiple: await measure(input.userIds, false) }
  const registered = { single: await measure(input.userIds.slice(0, 1), true), multiple: await measure(input.userIds, true) }
  const sources = [recordReadAccessPath, requireFromApp.resolve('@open-mercato/core/modules/auth/services/rbacService')]
  const denied = await measure(input.userIds, true, input.hiddenResourceId)
  const interactionSingle = await measure(input.userIds.slice(0, 1), false, input.interactionId, 'customers.interaction')
  const interactionMultiple = await measure(input.userIds, false, input.interactionId, 'customers.interaction')
  await em.getConnection().execute('update customer_email_conversation_shares set deleted_at=now() where tenant_id=? and organization_id=? and person_entity_id=(select entity_id from customer_interactions where id=? and tenant_id=? and organization_id=?)',
    [input.tenantId, input.organizationId, input.interactionId, input.tenantId, input.organizationId])
  const interaction = { single: interactionSingle, multiple: interactionMultiple,
    afterRevocation: await measure(input.userIds, false, input.interactionId, 'customers.interaction') }
  process.stdout.write('LOCK_PROBE=' + JSON.stringify({ absent, registered, denied, interaction, sources }) + '\n')
} finally {
  if (container) await container.dispose()
  if (bootstrapped) await (await getOrm()).close(true)
}
