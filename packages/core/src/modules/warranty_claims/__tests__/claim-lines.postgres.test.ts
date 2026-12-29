import { randomUUID } from 'node:crypto'
import { MikroORM, SchemaGenerator } from '@mikro-orm/postgresql'
import { Client } from 'pg'
import type { CommandHandler, CommandRuntimeContext, CommandUndoLogEntry } from '@open-mercato/shared/lib/commands'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { listClaimEvents, loadPortalEndingTransitions } from '../lib/claimEventPages'
import * as entities from '../data/entities'
import { WarrantyClaim, WarrantyClaimEvent, WarrantyClaimLine } from '../data/entities'
import { deleteClaimLineCommand, setClaimLineAssessmentCommand, updateClaimLineCommand } from '../commands/claim-lines'
import handleVendorReconciliation from '../subscribers/vendor-recovery-reconciliation'
import sweepSla from '../workers/sla-escalation-sweep'
import {
  commentClaimCommand, createVendorRecoveryCommand, deleteClaimCommand, submitClaimCommand, transitionClaimCommand,
} from '../commands/claims'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (key: string, fallback?: string) => fallback ?? key }),
}))

const clientUrl = process.env.OM_WARRANTY_CLAIM_PG_URL
const postgresDescribe = clientUrl ? describe : describe.skip
const scope = { tenantId: randomUUID(), organizationId: randomUUID() }
const schema = `wc_arbitration_${randomUUID().replaceAll('-', '')}`
const versionHeader = 'x-om-ext-optimistic-lock-expected-updated-at'
type Operation = 'update' | 'delete' | 'assessment'
type Outcome = { status: number; body?: Record<string, unknown> }

postgresDescribe('actual claim line commands against disposable PostgreSQL', () => {
  let orm: MikroORM
  let observer: Client
  const previousLockSetting = process.env.OM_OPTIMISTIC_LOCK

  beforeAll(async () => {
    if (!clientUrl) throw new Error('[internal] Disposable PostgreSQL URL is required')
    const target = new URL(clientUrl)
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(target.hostname)) {
      throw new Error('[internal] PostgreSQL regression requires an explicit loopback disposable database')
    }
    process.env.OM_OPTIMISTIC_LOCK = 'all'
    observer = new Client({ connectionString: clientUrl, statement_timeout: 10000 })
    await observer.connect()
    orm = await MikroORM.init({
      clientUrl,
      schema,
      entities: Object.values(entities),
      extensions: [SchemaGenerator],
      pool: { min: 0, max: 8 },
      driverOptions: { statement_timeout: 10000, lock_timeout: 10000, connectionTimeoutMillis: 5000, options: `-c search_path=${schema}` },
    })
    await orm.schema.create()
  })

  afterAll(async () => {
    try {
      await orm?.close(true)
    } finally {
      if (observer) {
        try {
          await observer.query(`drop schema if exists "${schema}" cascade`)
          expect((await observer.query('select 1 from pg_namespace where nspname = $1', [schema])).rowCount).toBe(0)
        } finally {
          await observer.end()
        }
      }
      if (previousLockSetting === undefined) delete process.env.OM_OPTIMISTIC_LOCK
      else process.env.OM_OPTIMISTIC_LOCK = previousLockSetting
    }
  })

  test('an overdue resume and a missing legacy stamp reuse one published breach', async () => {
    const { claim } = await fixture()
    const where = { id: claim.id, ...scope }
    const due = new Date(Date.now() - 3_600_000)
    await orm.em.fork().nativeUpdate(WarrantyClaim, where, {
      status: 'in_review', submittedAt: new Date(Date.now() - 72 * 3_600_000), slaDueAt: due,
    })
    const sweep = () => sweepSla(
      { payload: { scope } } as Parameters<typeof sweepSla>[0],
      { resolve: () => orm.em.fork() } as unknown as Parameters<typeof sweepSla>[1],
    )
    const read = () => orm.em.fork().findOneOrFail(WarrantyClaim, where)
    await sweep()
    const stamp = (await read()).slaBreachedNotifiedAt
    expect(stamp).toBeInstanceOf(Date)
    for (const toStatus of ['info_requested', 'in_review'] as const) {
      const current = await read()
      await transitionClaimCommand.execute({ id: claim.id, toStatus }, context(current.updatedAt.toISOString()).ctx)
    }
    expect((await read()).slaBreachedNotifiedAt).toEqual(stamp)
    await orm.em.fork().nativeUpdate(WarrantyClaim, where, { slaBreachedNotifiedAt: null })
    await sweep()
    await sweep()
    expect((await read()).slaBreachedNotifiedAt).toBeInstanceOf(Date)
    const signals = await orm.em.fork().find(entities.WarrantyClaimSlaSignal, { ...scope, claimId: claim.id })
    expect(signals).toMatchObject([{
      eventId: 'warranty_claims.claim.sla_breached', cycleKey: due.toISOString(), publishedAt: expect.any(Date),
    }])
  })

  test('reconciliation ignores rejected closures and removes reopened recoveries on replay', async () => {
    const { claim: source } = await fixture()
    const rejected = await fixture()
    const successful = await fixture()
    const em = orm.em.fork()
    const linkage = { sourceClaimId: source.id, claimType: 'vendor_recovery' as const }
    await em.nativeUpdate(WarrantyClaim, { id: rejected.claim.id, ...scope }, { ...linkage, status: 'in_review' })
    await em.nativeUpdate(WarrantyClaim, { id: successful.claim.id, ...scope }, { ...linkage, status: 'approved' })
    await em.nativeUpdate(WarrantyClaimLine, { id: successful.line.id, ...scope }, {
      lineStatus: 'resolved', coreCreditAmount: '2', restockingFee: '1',
    })
    await updateClaimLineCommand.execute(
      { id: rejected.line.id, ...scope, lineStatus: 'approved' },
      context(rejected.line.updatedAt.toISOString()).ctx,
    )
    async function move(claimId: string, toStatus: 'rejected' | 'resolved' | 'closed' | 'in_review', recovered: string) {
      const current = await orm.em.fork().findOneOrFail(WarrantyClaim, { id: claimId, ...scope })
      const { ctx } = context(current.updatedAt.toISOString())
      Object.assign(ctx.container.resolve('dataEngine'), { flushOrmEntityChanges: async () => undefined })
      await transitionClaimCommand.execute({
        id: claimId, toStatus, ...(toStatus === 'rejected' ? { rejectionReasonCode: 'denied' } : {}),
      }, ctx)
      const event = { claimId, claimType: 'vendor_recovery', fromStatus: current.status, toStatus }
      const trusted = { ...scope, resolve: ctx.container.resolve.bind(ctx.container) }
      await handleVendorReconciliation(event, trusted)
      await handleVendorReconciliation(event, trusted)
      const after = await orm.em.fork().findOneOrFail(WarrantyClaim, { id: source.id, ...scope })
      expect(after.totalRecoveredAmount ?? '0').toBe(recovered)
    }
    await move(rejected.claim.id, 'rejected', '0')
    await move(rejected.claim.id, 'closed', '0')
    await move(successful.claim.id, 'resolved', '9')
    await move(successful.claim.id, 'closed', '9')
    await move(successful.claim.id, 'in_review', '0')
  })

  async function fixture() {
    const em = orm.em.fork()
    const claim = em.create(WarrantyClaim, {
      ...scope, id: randomUUID(), claimNumber: randomUUID(), claimType: 'warranty', status: 'received',
      channel: 'staff', priority: 'normal', advanceReplacement: false,
      vendorRef: 'Unrelated vendor reference', totalClaimedAmount: '9', totalApprovedAmount: '9',
    })
    const line = em.create(WarrantyClaimLine, {
      ...scope, id: randomUUID(), claim, lineNo: 1, qtyClaimed: '1', qtyApproved: '1', qtyReceived: '0',
      warrantyStatus: 'unknown', lineStatus: 'pending',
      productName: 'Original product', inspectionNotes: 'Unrelated inspection', creditAmount: '9',
      updatedAt: new Date('2026-07-01T00:00:00.000Z'),
    })
    em.persist([claim, line])
    await em.flush()
    await em.refresh(line)
    return { claim, line }
  }

  test('pages 2,000 tied timeline entries without gaps and preserves customer-visible closure details', async () => {
    const { claim } = await fixture()
    const claimId = claim.id
    const baseTime = Date.parse('2026-07-01T00:00:00.000Z')
    const comments = Array.from({ length: 2000 }, (_, index) => ({
      ...scope, claim: claimId, id: randomUUID(), kind: 'comment' as const, visibility: 'customer' as const,
      body: 'Comment ' + index, createdAt: new Date(baseTime + Math.floor(index / 125)),
    }))
    const em = orm.em.fork()
    await em.insertMany(WarrantyClaimEvent, comments)
    await em.insertMany(WarrantyClaimEvent, [
      { ...scope, claim: claimId, kind: 'status_changed', visibility: 'customer', payload: { from: 'in_review', to: 'rejected' }, createdAt: new Date(baseTime - 2) },
      { ...scope, claim: claimId, kind: 'status_changed', visibility: 'customer', payload: { from: 'rejected', to: 'closed' }, createdAt: new Date(baseTime - 1) },
      { ...scope, claim: claimId, kind: 'status_changed', visibility: 'internal', payload: { from: 'resolved', to: 'closed' }, createdAt: new Date(baseTime + 20) },
    ])
    const legacy = await listClaimEvents(orm.em.fork(), scope, { claimId }, 'customer')
    const first = await listClaimEvents(orm.em.fork(), scope, { claimId, pageSize: 50 }, 'customer')
    const transitions = await loadPortalEndingTransitions(orm.em.fork(), scope, claimId, 'closed')
    expect(legacy.events).toHaveLength(2002)
    expect(first.events).toHaveLength(50)
    expect(first.events.every((event) => event.kind === 'comment')).toBe(true)
    expect(transitions.map((event) => event.payload)).toEqual([
      { from: 'in_review', to: 'rejected' }, { from: 'rejected', to: 'closed' },
    ])
    expect(JSON.stringify({ events: first.events, transitions }).length).toBeLessThan(JSON.stringify(legacy.events).length / 10)
    const ids = first.events.map((event) => event.id)
    let cursor = first.nextCursor
    while (cursor && ids.length <= legacy.events.length) {
      const page = await listClaimEvents(orm.em.fork(), scope, { claimId, cursor, pageSize: 50 }, 'customer')
      expect(page.events.length).toBeGreaterThan(0)
      expect(page.events.length).toBeLessThanOrEqual(50)
      ids.unshift(...page.events.map((event) => event.id))
      cursor = page.nextCursor
    }
    expect(cursor).toBeNull()
    expect(ids).toEqual(legacy.events.map((event) => event.id))
    const staff = await listClaimEvents(orm.em.fork(), scope, { claimId, pageSize: 50 }, 'staff')
    expect(staff.events).toHaveLength(50)
    expect(staff.events.at(-1)?.visibility).toBe('internal')
  }, 30000)

  function context(version: string, requestScope = scope) {
    const changes: unknown[] = []
    const dataEngine = { markOrmEntityChange: (change: unknown) => changes.push(change) }
    const ctx = {
      container: {
        resolve: (key: string) => {
          if (key === 'em') return orm.em
          if (key === 'dataEngine') return dataEngine
          if (key === 'warrantyAdjudicationEvaluator') return { evaluate: async () => ({ decision: 'manual_review' }) }
          throw new Error(`[internal] Unregistered optional regression dependency ${key}`)
        },
      },
      auth: { tenantId: requestScope.tenantId, orgId: requestScope.organizationId, sub: randomUUID(), isSuperAdmin: true },
      selectedOrganizationId: requestScope.organizationId,
      organizationIds: [requestScope.organizationId],
      organizationScope: null,
      request: new Request('http://localhost/api/warranty_claims/lines', { headers: { [versionHeader]: version } }),
    } as unknown as CommandRuntimeContext
    return { ctx, changes }
  }

  async function execute(operation: Operation, lineId: string, contender: number, ctx: CommandRuntimeContext): Promise<Outcome> {
    try {
      const input = { id: lineId, ...scope }
      if (operation === 'update') await updateClaimLineCommand.execute({ ...input, productName: `Contender ${contender}` }, ctx)
      else if (operation === 'delete') await deleteClaimLineCommand.execute(input, ctx)
      else await setClaimLineAssessmentCommand.execute({ ...input, assessmentPayload: { contender } }, ctx)
      return { status: 200 }
    } catch (error) {
      if (!(error instanceof CrudHttpError)) throw error
      return { status: error.status, body: error.body as Record<string, unknown> }
    }
  }

  async function waitForBlocked(ownerPid: number, count: number) {
    const deadline = Date.now() + 8000
    while (Date.now() < deadline) {
      const result = await observer.query<{ count: string }>(
        `with recursive waiting(pid) as (
           select pid from pg_stat_activity where $1 = any(pg_blocking_pids(pid))
           union
           select activity.pid from pg_stat_activity activity
           join waiting on waiting.pid = any(pg_blocking_pids(activity.pid))
         ) select count(*)::text as count from waiting`, [ownerPid],
      )
      if (Number(result.rows[0]?.count) === count) return
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    throw new Error(`[internal] Expected ${count} actual PostgreSQL lock waiters`)
  }

  async function heldParent(claimId: string) {
    const lock = new Client({ connectionString: clientUrl, statement_timeout: 10000 })
    await lock.connect()
    await lock.query('begin')
    const owner = await lock.query<{ pid: number }>('select pg_backend_pid() as pid')
    await lock.query(`select id from "${schema}".warranty_claims where id=$1 and tenant_id=$2 and organization_id=$3 for update`,
      [claimId, scope.tenantId, scope.organizationId])
    return { lock, pid: owner.rows[0].pid }
  }

  test.each([
    ['in_review', 'approved', 'cancelled'],
    ['draft', 'submitted', 'submitted'],
    ['draft', 'submitted', 'delete'],
    ['draft', 'delete', 'submitted'],
    ['info_requested', 'cancelled', 'reply'],
    ['info_requested', 'reply', 'cancelled'],
  ] as const)('serializes %s claim actions %s and %s', async (status, first, second) => {
    const { claim } = await fixture()
    const where = { id: claim.id, ...scope }
    await orm.em.fork().nativeUpdate(WarrantyClaim, where, { status })
    const initial = await orm.em.fork().findOneOrFail(WarrantyClaim, where)
    const { lock, pid } = await heldParent(claim.id)
    const pending: Promise<number>[] = []
    try {
      for (const action of [first, second]) {
        const { ctx } = context(initial.updatedAt.toISOString())
        const run = async () => {
          if (action === 'delete') return deleteClaimCommand.execute(where, ctx)
          if (action === 'submitted') return submitClaimCommand.execute(where, ctx)
          if (action === 'reply') return commentClaimCommand.execute({
            claimId: claim.id, visibility: 'customer', body: 'Requested details', actorCustomerId: randomUUID(),
          }, ctx)
          return transitionClaimCommand.execute({ id: claim.id, toStatus: action }, ctx)
        }
        pending.push(run().then(() => 200, (error: unknown) => {
          if (!(error instanceof CrudHttpError)) throw error
          return error.status
        }))
        await waitForBlocked(pid, pending.length)
      }
    } finally {
      await lock.query('rollback')
      await lock.end()
      await Promise.allSettled(pending)
    }
    expect(await Promise.all(pending)).toEqual([200, 409])
    const em = orm.em.fork()
    const current = await em.findOneOrFail(WarrantyClaim, where)
    const events = await em.find(WarrantyClaimEvent, { claim: claim.id, ...scope })
    const to = first === 'reply' ? 'in_review' : first
    if (first === 'delete') {
      expect(current.deletedAt).toBeInstanceOf(Date)
      expect(events).toHaveLength(0)
    } else {
      expect(current.deletedAt).toBeFalsy()
      expect(current.status).toBe(to)
      expect(events.filter((event) => event.kind === 'status_changed').map((event) => event.payload))
        .toEqual([{ from: status, to }])
    }
    expect(events.filter((event) => event.kind === 'comment')).toHaveLength(first === 'reply' ? 1 : 0)
  })

  async function removeWithUndo<Input, Result>(command: CommandHandler<Input, Result>, input: Input, ctx: CommandRuntimeContext) {
    const prepared = await command.prepare!(input, ctx)
    const result = await command.execute(input, ctx)
    const after = await command.captureAfter!(input, result, ctx)
    const logEntry = await command.buildLog!({ input, result, ctx, snapshots: { before: prepared?.before, after } })
    return async () => command.undo!({ input, logEntry: logEntry as CommandUndoLogEntry, ctx })
  }

  test.each(['claim', 'line'])('deleting a recovery %s frees its source and undo respects a replacement', async (kind) => {
    const { claim, line } = await fixture()
    const em = orm.em.fork()
    await em.nativeUpdate(WarrantyClaim, { id: claim.id, ...scope }, { status: 'resolved', resolvedAt: new Date() })
    await em.nativeUpdate(WarrantyClaimLine, { id: line.id, ...scope }, { lineStatus: 'resolved' })
    const readLink = async () => (await orm.em.fork().findOneOrFail(WarrantyClaimLine, { id: line.id, ...scope })).vendorClaimLineId
    const recover = async () => {
      const current = await orm.em.fork().findOneOrFail(WarrantyClaim, { id: claim.id, ...scope })
      return createVendorRecoveryCommand.execute(
        { ...scope, claimId: claim.id, lineIds: [line.id], vendorName: 'Supplier' }, context(current.updatedAt.toISOString()).ctx,
      )
    }
    const { claimId } = await recover()
    const childLineId = (await readLink())!
    const remove = async () => {
      const fresh = orm.em.fork()
      if (kind === 'claim') {
        const draft = await fresh.findOneOrFail(WarrantyClaim, { id: claimId, ...scope })
        return removeWithUndo(deleteClaimCommand, { id: claimId, ...scope }, context(draft.updatedAt.toISOString()).ctx)
      }
      const child = await fresh.findOneOrFail(WarrantyClaimLine, { id: childLineId, ...scope })
      return removeWithUndo(deleteClaimLineCommand, { id: child.id, ...scope }, context(child.updatedAt.toISOString()).ctx)
    }
    const undo = await remove()
    expect(await readLink()).toBeNull()
    await undo()
    expect(await readLink()).toBe(childLineId)
    const staleUndo = await remove()
    await recover()
    const replacement = await readLink()
    expect(replacement).toBeTruthy()
    expect(replacement).not.toBe(childLineId)
    await expect(staleUndo()).rejects.toMatchObject({ status: 409 })
    expect(await readLink()).toBe(replacement)
    expect((await orm.em.fork().findOneOrFail(WarrantyClaimLine, { id: childLineId, ...scope })).deletedAt).toBeInstanceOf(Date)
  })

  test.each<[Operation, Operation]>([['update', 'update'], ['update', 'delete'], ['assessment', 'assessment']])(
    '%s/%s same-version contenders commit once, reject the loser, and allow a refreshed retry', async (first, second) => {
      const { claim, line } = await fixture()
      const contenders = [context(line.updatedAt.toISOString()), context(line.updatedAt.toISOString())]
      const { lock, pid } = await heldParent(claim.id)
      const pending: Array<Promise<Outcome>> = []
      try {
        pending.push(execute(first, line.id, 0, contenders[0].ctx))
        await waitForBlocked(pid, 1)
        pending.push(execute(second, line.id, 1, contenders[1].ctx))
        await waitForBlocked(pid, 2)
      } finally {
        await lock.query('rollback')
        await lock.end()
        await Promise.allSettled(pending)
      }
      const outcomes = await Promise.all(pending)
      expect(outcomes.map((outcome) => outcome.status)).toEqual([200, 409])
      expect(outcomes[1].body).toMatchObject({ code: 'optimistic_lock_conflict' })
      expect(contenders[0].changes).toHaveLength(2)
      expect(contenders[1].changes).toHaveLength(0)
      const stored = await orm.em.fork().findOneOrFail(WarrantyClaimLine, { id: line.id, ...scope })
      expect(stored.deletedAt).toBeNull()
      expect(stored.creditAmount).toBe('9')
      expect(stored.inspectionNotes).toBe('Unrelated inspection')
      expect(stored.qtyClaimed).toBe(line.qtyClaimed)
      if (first === 'update') expect(stored.productName).toBe('Contender 0')
      else expect(stored.assessmentPayload).toEqual({ contender: 0 })
      expect(await orm.em.fork().count(WarrantyClaimEvent, { claim: claim.id, ...scope })).toBe(first === 'assessment' ? 1 : 0)
      const storedClaim = await orm.em.fork().findOneOrFail(WarrantyClaim, { id: claim.id, ...scope })
      expect(storedClaim.vendorRef).toBe(claim.vendorRef)
      expect(storedClaim.totalClaimedAmount).toBe('9')
      const retry = context(stored.updatedAt.toISOString())
      expect(await execute(second, line.id, 1, retry.ctx)).toEqual({ status: 200 })
      expect(retry.changes).toHaveLength(2)
      const retried = await orm.em.fork().findOneOrFail(WarrantyClaimLine, { id: line.id, ...scope })
      expect(retried.inspectionNotes).toBe('Unrelated inspection')
      expect(retried.creditAmount).toBe('9')
      if (second === 'delete') {
        expect(retried.deletedAt).toBeInstanceOf(Date)
        expect((await orm.em.fork().findOneOrFail(WarrantyClaim, { id: claim.id, ...scope })).totalClaimedAmount).toBe('0')
      } else if (second === 'update') expect(retried.productName).toBe('Contender 1')
      else expect(retried.assessmentPayload).toEqual({ contender: 1 })
      expect(await orm.em.fork().count(WarrantyClaimEvent, { claim: claim.id, ...scope })).toBe(first === 'assessment' ? 2 : 0)
    },
  )

  test.each<Operation>(['update', 'delete', 'assessment'])('%s refuses a parent closed while waiting with no writes or effects', async (operation) => {
    const { claim, line } = await fixture()
    const contender = context(line.updatedAt.toISOString())
    const { lock, pid } = await heldParent(claim.id)
    let pending: Promise<Outcome> | undefined
    try {
      pending = execute(operation, line.id, 0, contender.ctx)
      await waitForBlocked(pid, 1)
      await lock.query(`update "${schema}".warranty_claims set status='closed' where id=$1`, [claim.id])
      await lock.query('commit')
    } finally {
      await lock.query('rollback')
      await lock.end()
      await pending
    }
    expect(await pending).toMatchObject({ status: 400 })
    const stored = await orm.em.fork().findOneOrFail(WarrantyClaimLine, { id: line.id, ...scope })
    expect(stored.updatedAt.toISOString()).toBe(line.updatedAt.toISOString())
    expect(stored.productName).toBe(line.productName)
    expect(stored.assessmentPayload).toBeNull()
    expect(stored.deletedAt).toBeNull()
    expect(contender.changes).toHaveLength(0)
    expect(await orm.em.fork().count(WarrantyClaimEvent, { claim: claim.id, ...scope })).toBe(0)
  })
})
