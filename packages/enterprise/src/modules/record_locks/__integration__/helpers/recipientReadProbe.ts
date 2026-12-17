import { createRequire } from 'node:module'
import path from 'node:path'
import { z } from 'zod'
import { bootstrapFromAppRoot } from '@open-mercato/shared/lib/bootstrap/dynamicLoader'
import { installNextSubpathResolveHook } from '@open-mercato/shared/lib/bootstrap/next-subpath-resolve-hook'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { runInRequestScope } from '@open-mercato/shared/lib/di/request-scope'
import { readRequestCost } from '@open-mercato/shared/lib/db/requestCost'
import { getOrm } from '@open-mercato/shared/lib/db/mikro'
import { createRecordAccess, createKyselyIdQueryRunner, getRecordAccess } from '@open-mercato/shared/lib/access/facade'
import { filterRecordLockTargetReaders } from '@open-mercato/enterprise/modules/record_locks/lib/recordReadAccess'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'

const schema = z.object({
  appRoot: z.string().min(1), tenantId: z.string().uuid(), organizationId: z.string().uuid(),
  resourceKind: z.string().min(1), resourceId: z.string().uuid(), userIds: z.array(z.string().uuid()).min(2),
})
const input = schema.parse(JSON.parse(process.env.OM_LOCK_RECIPIENT_PROBE ?? '{}'))
if (process.env.OM_INTEGRATION_TEST !== 'true' || !process.env.DATABASE_URL) {
  throw new Error('[internal] Recipient probe requires the managed integration environment')
}
installNextSubpathResolveHook()
await bootstrapFromAppRoot(input.appRoot)
const container = await createRequestContainer()
const em = container.resolve<EntityManager>('em')
const rbac = container.resolve<RbacService>('rbacService')
const target = { tenantId: input.tenantId, organizationId: input.organizationId, resourceKind: input.resourceKind, resourceId: input.resourceId }
const hook = getRecordAccess(container).queryHook

async function measure(ids: string[], withProvider: boolean) {
  return runInRequestScope(async () => {
    const allowed = await filterRecordLockTargetReaders(em, rbac, target, ids, withProvider ? (readEm) => createRecordAccess({
      queryHook: hook, runIdQuery: createKyselyIdQueryRunner(() => readEm),
    }) : undefined)
    const cost = readRequestCost()
    if (!cost) throw new Error('[internal] Actual recipient SQL accounting is unavailable')
    return { allowed: allowed.length, statements: cost.statements - (cost.byTable.encryption_maps ?? 0), byTable: cost.byTable }
  })
}
try {
  await measure(input.userIds, false)
  await measure(input.userIds, true)
  const absent = { single: await measure(input.userIds.slice(0, 1), false), multiple: await measure(input.userIds, false) }
  const registered = { single: await measure(input.userIds.slice(0, 1), true), multiple: await measure(input.userIds, true) }
  const requireFromApp = createRequire(path.join(input.appRoot, 'package.json'))
  const sources = ['@open-mercato/enterprise/modules/record_locks/lib/recordReadAccess', '@open-mercato/core/modules/auth/services/rbacService']
    .map((entry) => requireFromApp.resolve(entry))
  process.stdout.write('LOCK_PROBE=' + JSON.stringify({ absent, registered, sources }) + '\n')
} finally {
  await container.dispose()
  await (await getOrm()).close(true)
}
