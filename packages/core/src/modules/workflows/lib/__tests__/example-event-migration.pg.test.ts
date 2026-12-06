import 'reflect-metadata'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { ReflectMetadataProvider } from '@mikro-orm/decorators/legacy'
import { MikroORM } from '@mikro-orm/postgresql'
import { WorkflowDefinition } from '../../data/entities'
import { workflowDefinitionDataSchema } from '../../data/validators'
import { Migration20261129225000_workflows } from '../../migrations/Migration20261129225000_workflows'
import { acquireWorkflowsPgDatabase, runsAgainstPostgres } from './workflowsPgDatabase'

const describePostgres = runsAgainstPostgres ? describe : describe.skip

describePostgres('Sales Pipeline example event migration', () => {
  it('renames matching activities in the seeded definition and preserves other data', async () => {
    const seed = JSON.parse(readFileSync(join(__dirname, '../../examples/sales-pipeline-definition.json'), 'utf8'))
    const definition = workflowDefinitionDataSchema.parse(seed.definition)
    const legacyEvents = new Map([
      ['workflows.example.order_created', 'order.created'],
      ['workflows.example.order_approved', 'order.approved'],
      ['workflows.example.fulfillment_ready', 'fulfillment.ready'],
      ['workflows.example.sales_pipeline_completed', 'sales.pipeline.completed'],
    ])
    const legacyDefinition = structuredClone(definition)
    const emitters = legacyDefinition.transitions.flatMap((transition) => transition.activities ?? [])
      .filter((activity) => activity.activityType === 'EMIT_EVENT')
    expect(emitters).toHaveLength(4)
    for (const activity of emitters) {
      const legacyId = legacyEvents.get(activity.config.eventName)
      expect(legacyId).toBeDefined()
      activity.config.eventName = legacyId
    }
    const customDefinition = structuredClone(legacyDefinition)
    const customActivity = customDefinition.transitions.flatMap((transition) => transition.activities ?? [])
      .find((activity) => activity.activityId === 'emit_order_created')!
    customActivity.config.eventName = 'custom.order.created'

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
            workflow_id text,
            workflow_name text,
            version integer,
            definition jsonb,
            updated_at timestamptz,
            deleted_at timestamptz
          ) on commit drop
        `)
        const insert = `insert into workflow_definitions values (?, ?, ?, ?, ?::jsonb, null, null)`
        await em.execute(insert, [1, seed.workflowId, seed.workflowName, 1, JSON.stringify(legacyDefinition)])
        await em.execute(insert, [2, seed.workflowId, seed.workflowName, 2, JSON.stringify(legacyDefinition)])
        await em.execute(insert, [3, 'other_workflow', seed.workflowName, 1, JSON.stringify(legacyDefinition)])
        await em.execute(insert, [4, seed.workflowId, seed.workflowName, 1, JSON.stringify(customDefinition)])

        const migration = new Migration20261129225000_workflows(em.getDriver(), em.config)
        const transaction = em.getTransactionContext()
        if (!transaction) throw new Error('[internal] Missing PostgreSQL test transaction')
        migration.setTransactionContext(transaction)
        migration.up()
        for (const query of migration.getQueries()) await migration.execute(query)

        const readDefinitions = () => em.execute<{ definition: typeof definition }[]>(
          'select definition from workflow_definitions order by id',
        )
        const rows = await readDefinitions()
        const expectedCustomDefinition = structuredClone(definition)
        const expectedActivity = expectedCustomDefinition.transitions.flatMap((transition) => transition.activities ?? [])
          .find((activity) => activity.activityId === 'emit_order_created')!
        expectedActivity.config.eventName = 'custom.order.created'
        expect(rows.map((row) => row.definition)).toEqual([
          definition, legacyDefinition, legacyDefinition, expectedCustomDefinition,
        ])

        await em.execute('update workflow_definitions set updated_at = null')
        for (const query of migration.getQueries()) await migration.execute(query)
        expect(await readDefinitions()).toEqual(rows)
        expect(await em.execute('select id from workflow_definitions where updated_at is not null')).toEqual([])
      })
    } finally {
      await orm?.close(true)
      await database.release()
    }
  }, 120_000)
})
