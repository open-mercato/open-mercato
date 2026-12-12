import 'reflect-metadata'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { ReflectMetadataProvider } from '@mikro-orm/decorators/legacy'
import { MikroORM } from '@mikro-orm/postgresql'
import { WorkflowDefinition } from '../../data/entities'
import type { workflowDefinitionDataSchema } from '../../data/validators'
import { Migration20261129225000_workflows, queryIndexReindexEntityTypes } from '../../migrations/Migration20261129225000_workflows'
import { acquireWorkflowsPgDatabase, runsAgainstPostgres } from './workflowsPgDatabase'

const describePostgres = runsAgainstPostgres ? describe : describe.skip

describePostgres('Sales Pipeline example event migration', () => {
  it('requests a refresh of the workflow definition projection', () => {
    expect(queryIndexReindexEntityTypes).toEqual(['workflows:workflow_definition'])
  })

  it('renames matching activities in the seeded definition and preserves other data', async () => {
    const seed: {
      workflowId: string
      workflowName: string
      metadata: Record<string, unknown>
      definition: ReturnType<typeof workflowDefinitionDataSchema.parse>
    } = JSON.parse(readFileSync(join(__dirname, '../../examples/sales-pipeline-definition.json'), 'utf8'))
    const { definition } = seed
    const legacyEvents = new Map([
      ['workflows.example.order_created', 'order.created'],
      ['workflows.example.order_approved', 'order.approved'],
      ['workflows.example.fulfillment_ready', 'fulfillment.ready'],
      ['workflows.example.sales_pipeline_completed', 'sales.pipeline.completed'],
    ])
    const legacyDefinition = structuredClone(definition)
    const emittersOf = (value: typeof definition) => value.transitions.flatMap((transition) => transition.activities ?? [])
      .filter((activity) => activity.activityType === 'EMIT_EVENT')
    const emitters = emittersOf(legacyDefinition)
    expect(emitters).toHaveLength(4)
    for (const activity of emitters) {
      const legacyId = legacyEvents.get(activity.config.eventName)
      expect(legacyId).toBeDefined()
      activity.config.eventName = legacyId
    }
    const historicalDefinition = structuredClone(legacyDefinition)
    for (const activity of emittersOf(historicalDefinition)) {
      activity.config.eventType = activity.config.eventName
      delete activity.config.eventName
    }
    const customDefinition = structuredClone(legacyDefinition)
    const expectedCustomDefinition = structuredClone(definition)
    for (const customized of [customDefinition, expectedCustomDefinition]) {
      const activity = emittersOf(customized).find((entry) => entry.activityId === 'emit_order_created')!
      activity.config.eventName = 'custom.order.created'
      activity.config.eventType = 'order.created'
    }

    const database = await acquireWorkflowsPgDatabase()
    let orm: MikroORM | undefined
    try {
      orm = await MikroORM.init({
        clientUrl: database.url,
        entities: [WorkflowDefinition],
        metadataProvider: ReflectMetadataProvider,
      })
      await orm.em.transactional(async (em) => {
        await em.execute(`
          create temporary table workflow_definitions (
            id integer primary key,
            tenant_id uuid not null default gen_random_uuid(),
            organization_id uuid not null default gen_random_uuid(),
            workflow_id text,
            workflow_name text,
            version integer,
            created_by text,
            code_workflow_id text,
            metadata jsonb,
            definition jsonb,
            updated_at timestamptz,
            deleted_at timestamptz
          ) on commit drop
        `)
        const fixtures = [
          { before: legacyDefinition, after: definition },
          { before: historicalDefinition, after: definition },
          { before: customDefinition, after: expectedCustomDefinition },
          { before: legacyDefinition, version: 2 },
          { before: legacyDefinition, workflowId: 'other_workflow' },
          { before: legacyDefinition, createdBy: 'importing-user' },
          { before: legacyDefinition, codeWorkflowId: seed.workflowId },
          { before: legacyDefinition, metadata: { ...seed.metadata, generatedBy: { module: 'test', ownerId: '1' } } },
          { before: legacyDefinition, metadata: { category: 'Custom' } },
          { before: legacyDefinition, deletedAt: '2026-01-01' },
          { before: { transitions: null } },
        ]
        for (const [index, fixture] of fixtures.entries()) {
          await em.execute(`
            insert into workflow_definitions
              (id, workflow_id, workflow_name, version, created_by, code_workflow_id, metadata, definition, deleted_at)
            values (?, ?, ?, ?, ?, ?, ?::jsonb, ?::jsonb, ?)
          `, [
            index + 1, fixture.workflowId ?? seed.workflowId, seed.workflowName, fixture.version ?? 1,
            fixture.createdBy ?? null, fixture.codeWorkflowId ?? null, JSON.stringify(fixture.metadata ?? seed.metadata),
            JSON.stringify(fixture.before), fixture.deletedAt ?? null,
          ])
        }

        const transaction = em.getTransactionContext()
        if (!transaction) throw new Error('[internal] Missing PostgreSQL test transaction')
        const runMigration = async (direction: 'up' | 'down') => {
          const migration = new Migration20261129225000_workflows(em.getDriver(), em.config)
          migration.setTransactionContext(transaction)
          migration[direction]()
          for (const query of migration.getQueries()) await migration.execute(query)
        }

        const readDefinitions = () => em.execute<{ definition: unknown }[]>(
          'select definition from workflow_definitions order by id',
        )
        await runMigration('up')
        const rows = await readDefinitions()
        expect(rows.map((row) => row.definition)).toEqual(fixtures.map((fixture) => fixture.after ?? fixture.before))
        expect(await em.execute('select id from workflow_definitions where updated_at is not null order by id'))
          .toEqual([{ id: 1 }, { id: 2 }, { id: 3 }])

        await em.execute('update workflow_definitions set updated_at = null')
        await runMigration('up')
        expect(await readDefinitions()).toEqual(rows)
        await runMigration('down')
        expect(await readDefinitions()).toEqual(rows)
        expect(await em.execute('select id from workflow_definitions where updated_at is not null')).toEqual([])
      })
    } finally {
      await orm?.close(true)
      await database.release()
    }
  }, 120_000)
})
