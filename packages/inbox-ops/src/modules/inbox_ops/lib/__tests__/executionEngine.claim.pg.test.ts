/** @jest-environment node */

import { randomUUID } from 'node:crypto'
import type { AwilixContainer } from 'awilix'
import { MikroORM, PostgreSqlDriver, type EntityManager } from '@mikro-orm/postgresql'
import type { StartedTestContainer } from 'testcontainers'
import {
  InboxDiscrepancy,
  InboxEmail,
  InboxProposal,
  InboxProposalAction,
  InboxSettings,
} from '../../data/entities'
import { executeAction } from '../executionEngine'

jest.mock('@/.mercato/generated/inbox-actions.generated', () => {
  const customers = require('@open-mercato/core/modules/customers/inbox-actions')
  const allActions = [...(customers.default ?? customers.inboxActions ?? [])]
  const actionTypeMap = new Map(allActions.map((definition: { type: string }) => [definition.type, definition]))
  return {
    inboxActions: allActions,
    getInboxAction: (type: string) => actionTypeMap.get(type),
    getRegisteredActionTypes: () => Array.from(actionTypeMap.keys()),
  }
})

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

const PEOPLE_FEATURE = 'customers.people.manage'
const COMPANIES_FEATURE = 'customers.companies.manage'

type StoredAction = {
  status: string
  execution_error: string | null
  created_entity_id: string | null
}

describeWithPostgres('inbox_ops execution claim against disposable real PostgreSQL', () => {
  let postgres: StartedTestContainer | undefined
  let orm: MikroORM<PostgreSqlDriver, EntityManager<PostgreSqlDriver>> | undefined

  const userHasAllFeatures = jest.fn()
  const commandBusExecute = jest.fn()
  const container = {
    resolve: (name: string) => {
      if (name === 'rbacService') return { userHasAllFeatures }
      if (name === 'commandBus') return { execute: commandBusExecute }
      throw new Error(`[internal] unexpected resolve(${name})`)
    },
  } as unknown as AwilixContainer

  function fork(): EntityManager {
    if (!orm) throw new Error('[internal] PostgreSQL test ORM not initialized')
    return orm.em.fork()
  }

  function grantFeatures(...granted: string[]) {
    const grantedSet = new Set(granted)
    userHasAllFeatures.mockImplementation(
      async (_userId: string, features: string[]) => features.every((feature) => grantedSet.has(feature)),
    )
  }

  async function seedContactAction(input: {
    storedType: string
    status: 'pending' | 'failed'
    executionError: string | null
  }) {
    const tenantId = randomUUID()
    const organizationId = randomUUID()
    const emailId = randomUUID()
    const proposalId = randomUUID()
    const actionId = randomUUID()
    const now = new Date()
    const scope = [organizationId, tenantId, now, now]

    await fork().execute(
      `insert into inbox_emails
        (id, forwarded_by_address, to_address, subject, received_at, status, is_active,
         organization_id, tenant_id, created_at, updated_at)
       values (?, 'forwarder@inbox-claim-fixture.invalid', 'ops@inbox-claim-fixture.invalid',
         'Claim fixture', ?, 'processed', true, ?, ?, ?, ?)`,
      [emailId, now, ...scope],
    )
    await fork().execute(
      `insert into inbox_proposals
        (id, inbox_email_id, summary, participants, confidence, status, possibly_incomplete,
         is_active, organization_id, tenant_id, created_at, updated_at)
       values (?, ?, 'Claim fixture proposal', '[]'::jsonb, '0.90', 'pending', false, true, ?, ?, ?, ?)`,
      [proposalId, emailId, ...scope],
    )
    await fork().execute(
      `insert into inbox_proposal_actions
        (id, proposal_id, sort_order, action_type, description, payload, status, confidence,
         execution_error, is_active, organization_id, tenant_id, created_at, updated_at)
       values (?, ?, 0, 'create_contact', 'Create contact', ?::jsonb, ?, '0.90', ?, true, ?, ?, ?, ?)`,
      [
        actionId,
        proposalId,
        JSON.stringify({ type: input.storedType, name: 'Acme Wholesale', source: 'inbox_ops' }),
        input.status,
        input.executionError,
        ...scope,
      ],
    )

    const staleAction = {
      id: actionId,
      proposalId,
      actionType: 'create_contact',
      status: input.status,
      executionError: input.executionError,
      payload: { type: 'person', name: 'Acme Wholesale', source: 'inbox_ops' },
      tenantId,
      organizationId,
      deletedAt: null,
    } as unknown as InboxProposalAction

    return { tenantId, organizationId, actionId, staleAction }
  }

  async function readStoredAction(actionId: string): Promise<StoredAction> {
    const rows = await fork().execute<StoredAction[]>(
      'select status, execution_error, created_entity_id from inbox_proposal_actions where id = ?',
      [actionId],
    )
    return rows[0]
  }

  async function waitForLockWaiter() {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const rows = await fork().execute<Array<{ waiting: number | string }>>(
        "select count(*) as waiting from pg_stat_activity where wait_event_type = 'Lock' and datname = current_database()",
      )
      if (Number(rows[0]?.waiting ?? 0) > 0) return
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    throw new Error('[internal] the claim never waited for the row lock')
  }

  function makeContext(scope: { tenantId: string; organizationId: string }) {
    return {
      em: fork(),
      userId: randomUUID(),
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
      eventBus: null,
      container,
      entities: {} as never,
    }
  }

  beforeAll(async () => {
    const { GenericContainer, Wait } = await import('testcontainers')
    postgres = await new GenericContainer('postgres:16')
      .withEnvironment({
        POSTGRES_DB: 'inbox_ops_claim_pg_test',
        POSTGRES_USER: 'inbox_ops_claim_pg_test',
        POSTGRES_PASSWORD: 'inbox_ops_claim_pg_test',
      })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
      .start()

    orm = await MikroORM.init<PostgreSqlDriver, EntityManager<PostgreSqlDriver>>({
      driver: PostgreSqlDriver,
      host: postgres.getHost(),
      port: postgres.getMappedPort(5432),
      dbName: 'inbox_ops_claim_pg_test',
      user: 'inbox_ops_claim_pg_test',
      password: 'inbox_ops_claim_pg_test',
      entities: [InboxSettings, InboxEmail, InboxProposal, InboxProposalAction, InboxDiscrepancy],
      debug: false,
    })
    await orm.schema.create()
  }, 120_000)

  beforeEach(() => {
    userHasAllFeatures.mockReset()
    commandBusExecute.mockReset()
  })

  afterAll(async () => {
    if (orm) await orm.close(true)
    if (postgres) await postgres.stop()
  })

  it('leaves a denied action in its stored state and lets an authorized user execute it afterwards', async () => {
    const seeded = await seedContactAction({ storedType: 'Company', status: 'failed', executionError: 'Earlier failure' })
    grantFeatures(PEOPLE_FEATURE)

    const denied = await executeAction(seeded.staleAction, makeContext(seeded))

    expect(denied).toEqual({
      success: false,
      error: `Insufficient permissions: ${COMPANIES_FEATURE} required`,
      statusCode: 403,
    })
    await expect(readStoredAction(seeded.actionId)).resolves.toEqual({
      status: 'failed',
      execution_error: 'Earlier failure',
      created_entity_id: null,
    })
    expect(commandBusExecute).not.toHaveBeenCalled()

    const companyId = randomUUID()
    grantFeatures(PEOPLE_FEATURE, COMPANIES_FEATURE)
    commandBusExecute.mockResolvedValue({ result: { entityId: companyId } })

    const executed = await executeAction(seeded.staleAction, makeContext(seeded))

    expect(executed).toEqual(expect.objectContaining({ success: true, createdEntityId: companyId, statusCode: 200 }))
    expect(commandBusExecute).toHaveBeenCalledWith('customers.companies.create', expect.anything())
    await expect(readStoredAction(seeded.actionId)).resolves.toEqual({
      status: 'executed',
      execution_error: null,
      created_entity_id: companyId,
    })
  })

  it('claims a PostgreSQL version within the observed millisecond but refuses the prior millisecond', async () => {
    const seeded = await seedContactAction({ storedType: 'person', status: 'pending', executionError: null })
    const observed = new Date('2026-03-16T08:30:00.123Z')
    await fork().execute(
      "update inbox_proposal_actions set updated_at = ?::timestamptz + interval '987 microseconds' where id = ?",
      [observed, seeded.actionId],
    )
    grantFeatures(PEOPLE_FEATURE)
    const entityId = randomUUID()
    commandBusExecute.mockResolvedValue({ result: { entityId } })
    seeded.staleAction.updatedAt = new Date(observed.getTime() - 1)
    await expect(executeAction(seeded.staleAction, makeContext(seeded))).resolves.toMatchObject({
      success: false, statusCode: 409,
    })
    expect(commandBusExecute).not.toHaveBeenCalled()
    expect((await readStoredAction(seeded.actionId)).status).toBe('pending')

    seeded.staleAction.updatedAt = observed
    await expect(executeAction(seeded.staleAction, makeContext(seeded))).resolves.toMatchObject({
      success: true, statusCode: 200, createdEntityId: entityId,
    })
    expect(commandBusExecute).toHaveBeenCalledTimes(1)
    expect((await readStoredAction(seeded.actionId)).status).toBe('executed')
  })

  it('records a failed claim without returning or storing the provider error', async () => {
    const seeded = await seedContactAction({ storedType: 'person', status: 'pending', executionError: null })
    grantFeatures(PEOPLE_FEATURE)
    commandBusExecute.mockRejectedValue(new Error('Person service rejected the contact'))

    const result = await executeAction(seeded.staleAction, makeContext(seeded))

    expect(commandBusExecute).toHaveBeenCalledWith('customers.people.create', expect.anything())
    expect(result).toEqual({ success: false, error: 'Action execution failed', statusCode: 500 })
    await expect(readStoredAction(seeded.actionId)).resolves.toEqual({
      status: 'failed',
      execution_error: 'Action execution failed',
      created_entity_id: null,
    })
  })

  it('checks the payload an edit committed while the claim waited for the row lock', async () => {
    const seeded = await seedContactAction({ storedType: 'person', status: 'pending', executionError: null })
    grantFeatures(PEOPLE_FEATURE)

    let finishEdit!: () => void
    const editMayCommit = new Promise<void>((resolve) => { finishEdit = resolve })
    let markRowLocked!: () => void
    const rowLocked = new Promise<void>((resolve) => { markRowLocked = resolve })

    const edit = fork().transactional(async (transaction) => {
      await transaction.execute('select id from inbox_proposal_actions where id = ? for update', [seeded.actionId])
      await transaction.execute(
        'update inbox_proposal_actions set payload = ?::jsonb where id = ?',
        [JSON.stringify({ type: 'company', name: 'Acme Wholesale', source: 'inbox_ops' }), seeded.actionId],
      )
      markRowLocked()
      await editMayCommit
    })
    await rowLocked

    const execution = executeAction(seeded.staleAction, makeContext(seeded))
    await waitForLockWaiter()
    finishEdit()
    await edit

    await expect(execution).resolves.toEqual({
      success: false,
      error: `Insufficient permissions: ${COMPANIES_FEATURE} required`,
      statusCode: 403,
    })
    await expect(readStoredAction(seeded.actionId)).resolves.toEqual({
      status: 'pending',
      execution_error: null,
      created_entity_id: null,
    })
    expect(commandBusExecute).not.toHaveBeenCalled()
  })

  it('leaves the action pending when the permission check of the claimed action fails to run', async () => {
    const seeded = await seedContactAction({ storedType: 'Company', status: 'pending', executionError: null })
    userHasAllFeatures
      .mockResolvedValueOnce(true)
      .mockRejectedValueOnce(new Error('[internal] rbac unavailable'))

    const result = await executeAction(seeded.staleAction, makeContext(seeded))

    expect(result).toEqual({ success: false, error: 'Unable to verify permissions', statusCode: 503 })
    await expect(readStoredAction(seeded.actionId)).resolves.toEqual({
      status: 'pending',
      execution_error: null,
      created_entity_id: null,
    })
    expect(commandBusExecute).not.toHaveBeenCalled()
  })
})
