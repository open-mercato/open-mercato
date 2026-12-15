import { Client } from 'pg'
import { Migration20261119120000_attachments } from '../Migration20261119120000_attachments'

const postgresUrl = process.env.OM_ATTACHMENTS_MIGRATION_PG_URL
const describePostgres = postgresUrl ? describe : describe.skip

const syncExcelRequirement = { resolverId: 'sync_excel.upload-attachments', targetEntity: 'sync_excel:upload' }
const documentsRequirement = { resolverId: 'documents.document-attachments', targetEntity: 'documents:document' }

describePostgres('sync_excel upload attachment protection backfill', () => {
  let client: Client

  beforeEach(async () => {
    client = new Client({ connectionString: postgresUrl })
    await client.connect()
    await client.query(`
      create temporary table attachment_partitions (
        code text not null,
        access_resolver_requirements jsonb,
        updated_at timestamptz
      );
      create temporary table attachments (
        partition_code text not null,
        entity_id text not null
      );
    `)
  })

  afterEach(async () => {
    await client.end()
  })

  async function migrate() {
    const migration = Object.create(Migration20261119120000_attachments.prototype) as Migration20261119120000_attachments
    const statements: string[] = []
    Object.defineProperty(migration, 'addSql', { value: (statement: string) => statements.push(statement) })
    migration.up()
    await client.query(statements.join('\n'))
  }

  async function requirements(): Promise<Record<string, unknown>> {
    const result = await client.query<{ code: string; access_resolver_requirements: unknown }>(
      'select code, access_resolver_requirements from attachment_partitions order by code',
    )
    return Object.fromEntries(result.rows.map((row) => [row.code, row.access_resolver_requirements]))
  }

  test('protects only partitions holding uploads, idempotently, and preserves unrelated requirements', async () => {
    await client.query(`
      insert into attachment_partitions (code, access_resolver_requirements) values
        ('withoutPolicy', null),
        ('sharedWithDocuments', $1::jsonb),
        ('alreadyProtected', $2::jsonb),
        ('noUploads', null),
        ('documentsOnly', $1::jsonb)
    `, [JSON.stringify([documentsRequirement]), JSON.stringify([syncExcelRequirement])])
    await client.query(`
      insert into attachments (partition_code, entity_id) values
        ('withoutPolicy', 'sync_excel:upload'),
        ('sharedWithDocuments', ' sync_excel:upload '),
        ('sharedWithDocuments', 'documents:document'),
        ('alreadyProtected', 'sync_excel:upload'),
        ('noUploads', 'sync_excel:import'),
        ('documentsOnly', 'documents:document')
    `)

    await migrate()
    const afterFirst = await requirements()
    expect(afterFirst).toEqual({
      alreadyProtected: [syncExcelRequirement],
      documentsOnly: [documentsRequirement],
      noUploads: null,
      sharedWithDocuments: [documentsRequirement, syncExcelRequirement],
      withoutPolicy: [syncExcelRequirement],
    })
    const untouched = await client.query<{ code: string }>(
      "select code from attachment_partitions where updated_at is null order by code",
    )
    expect(untouched.rows.map((row) => row.code)).toEqual(['alreadyProtected', 'documentsOnly', 'noUploads'])

    await migrate()
    expect(await requirements()).toEqual(afterFirst)
  })

  test('leaves malformed existing policy data untouched instead of overwriting it', async () => {
    await client.query(`
      insert into attachment_partitions (code, access_resolver_requirements) values ('malformed', '{"resolverId":"x"}'::jsonb)
    `)
    await client.query("insert into attachments (partition_code, entity_id) values ('malformed', 'sync_excel:upload')")

    await migrate()

    expect(await requirements()).toEqual({ malformed: { resolverId: 'x' } })
  })
})
