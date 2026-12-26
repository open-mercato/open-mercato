import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSchema, MikroORM } from '@mikro-orm/postgresql'
import { StepInstance } from '../entities'

type SnapshotPayload = {
  tables: Array<{
    name: string
    columns: Record<string, Record<string, unknown>>
    [key: string]: unknown
  }>
}

function loadWorkflowsSnapshot(): SnapshotPayload {
  const snapshotPath = path.resolve(__dirname, '../../migrations/.snapshot-open-mercato.json')
  return JSON.parse(fs.readFileSync(snapshotPath, 'utf8')) as SnapshotPayload
}

describe('StepInstance.executionTimeMs lazy deprecation mapping', () => {
  let orm: MikroORM

  beforeAll(async () => {
    orm = await MikroORM.init({
      entities: [StepInstance],
      dbName: 'workflows_step_instance_schema',
      connect: false,
    })
  })

  afterAll(async () => {
    await orm?.close()
  })

  it('keeps execution_time_ms mapped in metadata and matching the migration snapshot with lazy: true', () => {
    const metadata = orm.getMetadata().get(StepInstance)
    const prop = metadata.properties.executionTimeMs
    const snapshot = loadWorkflowsSnapshot()

    expect(prop).toBeDefined()
    expect(prop.fieldNames).toEqual(['execution_time_ms'])
    expect(prop.nullable).toBe(true)
    expect(prop.lazy).toBe(true)

    const snapshotTable = snapshot.tables.find(({ name }) => name === 'step_instances')
    expect(snapshotTable?.columns.execution_time_ms).toMatchObject({
      name: 'execution_time_ms',
      type: 'int',
      nullable: true,
      mappedType: 'integer',
    })
  })

  it('omits execution_time_ms from default em.find SELECT queries and hydrates rows cleanly without it', async () => {
    const executedQueries: string[] = []
    const connection = orm.em.getConnection()
    const now = new Date('2026-12-23T10:00:00.000Z')
    const executeSpy = jest
      .spyOn(connection, 'execute')
      .mockImplementation((async (query: string) => {
        executedQueries.push(query)
        return [
          {
            id: '22222222-2222-4222-8222-222222222222',
            workflow_instance_id: '11111111-1111-4111-8111-111111111111',
            branch_instance_id: null,
            step_id: 'validate',
            step_name: 'Validate',
            step_type: 'AUTOMATED',
            status: 'COMPLETED',
            input_data: { ok: true },
            output_data: { done: true },
            error_data: null,
            entered_at: now,
            exited_at: new Date(now.getTime() + 1500),
            retry_count: 0,
            tenant_id: '33333333-3333-4333-8333-333333333333',
            organization_id: '44444444-4444-4444-8444-444444444444',
            created_at: now,
            updated_at: now,
          },
        ]
      }) as typeof connection.execute)

    try {
      const rows = await orm.em.fork().find(StepInstance, {
        workflowInstanceId: '11111111-1111-4111-8111-111111111111',
      })
      expect(rows).toHaveLength(1)
      expect(rows[0].stepId).toBe('validate')
      expect(rows[0].enteredAt).toEqual(now)
      expect(rows[0].executionTimeMs).toBeUndefined()
    } finally {
      executeSpy.mockRestore()
    }

    expect(executedQueries).toHaveLength(1)
    const sql = executedQueries[0]
    expect(sql).toContain('"entered_at"')
    expect(sql).toContain('"exited_at"')
    expect(sql).not.toContain('execution_time_ms')
  })

  it('omits execution_time_ms from INSERT and UPDATE queries when never written', async () => {
    const executedQueries: string[] = []
    const connection = orm.em.getConnection()
    const now = new Date('2026-12-23T10:00:00.000Z')
    const transactionalSpy = jest
      .spyOn(connection, 'transactional')
      .mockImplementation((async (cb: (trx: unknown) => Promise<unknown>) => cb({})) as typeof connection.transactional)
    const executeSpy = jest
      .spyOn(connection, 'execute')
      .mockImplementation((async (query: string) => {
        executedQueries.push(query)
        if (/^insert\s+into/i.test(query)) {
          return [{ id: '22222222-2222-4222-8222-222222222222' }]
        }
        return []
      }) as typeof connection.execute)

    try {
      const em = orm.em.fork()
      const step = em.create(StepInstance, {
        id: '22222222-2222-4222-8222-222222222222',
        workflowInstanceId: '11111111-1111-4111-8111-111111111111',
        stepId: 'validate',
        stepName: 'Validate',
        stepType: 'AUTOMATED',
        status: 'ACTIVE',
        enteredAt: now,
        retryCount: 0,
        tenantId: '33333333-3333-4333-8333-333333333333',
        organizationId: '44444444-4444-4444-8444-444444444444',
        createdAt: now,
        updatedAt: now,
      })
      em.persist(step)
      await em.flush()

      step.status = 'COMPLETED'
      step.exitedAt = new Date(now.getTime() + 1500)
      step.updatedAt = new Date(now.getTime() + 1500)
      await em.flush()
    } finally {
      executeSpy.mockRestore()
      transactionalSpy.mockRestore()
    }

    const insertSql = executedQueries.find((q) => /^insert\s+into/i.test(q))
    const updateSql = executedQueries.find((q) => /^update\s+/i.test(q))
    expect(insertSql).toBeDefined()
    expect(updateSql).toBeDefined()
    expect(insertSql).not.toContain('execution_time_ms')
    expect(updateSql).not.toContain('execution_time_ms')
  })

  it('produces identical execution_time_ms schema metadata to the migration snapshot (no migration diff)', () => {
    const snapshot = loadWorkflowsSnapshot()
    const platform = orm.em.getPlatform()
    const fromMetadata = DatabaseSchema.fromMetadata(
      [orm.getMetadata().get(StepInstance)],
      platform,
      orm.config,
    )
    const metadataTable = fromMetadata.getTable('step_instances')
    const snapshotTable = snapshot.tables.find(({ name }) => name === 'step_instances')

    expect(metadataTable).toBeDefined()
    expect(snapshotTable).toBeDefined()
    const metadataCol = metadataTable!.getColumn('execution_time_ms')
    expect(metadataCol).toBeDefined()
    expect({
      name: metadataCol!.name,
      type: metadataCol!.type,
      nullable: metadataCol!.nullable,
      mappedType: metadataCol!.mappedType.constructor.name.toLowerCase().replace(/type$/, ''),
    }).toEqual({
      name: snapshotTable!.columns.execution_time_ms.name,
      type: snapshotTable!.columns.execution_time_ms.type,
      nullable: snapshotTable!.columns.execution_time_ms.nullable,
      mappedType: snapshotTable!.columns.execution_time_ms.mappedType,
    })
    expect(metadataTable!.getColumns().map((column) => column.name).sort()).toEqual(
      Object.keys(snapshotTable!.columns).sort(),
    )
  })
})
