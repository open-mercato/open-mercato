import { Client } from 'pg'
import { Migration20261217140000_attachments_sync_excel_protection } from '../Migration20261217140000_attachments_sync_excel_protection'

const postgresUrl = process.env.OM_ATTACHMENTS_MIGRATION_PG_URL
const describePostgres = postgresUrl ? describe : describe.skip
const uploadRequirement = { resolverId: 'sync_excel.upload-attachments', targetEntity: 'sync_excel:upload' }
const documentRequirement = { resolverId: 'documents.document-attachments', targetEntity: 'documents:document' }

describePostgres('Sync Excel upload attachment protection backfill', () => {
  let client: Client

  beforeEach(async () => {
    client = new Client({ connectionString: postgresUrl })
    await client.connect()
    await client.query(`
      create temporary table attachment_partitions (
        id text primary key, code text not null, tenant_id text, organization_id text,
        access_resolver_requirements jsonb, updated_at timestamptz
      );
      create temporary table attachments (
        partition_code text not null, entity_id text not null, tenant_id text, organization_id text,
        storage_metadata jsonb
      );
    `)
  })

  afterEach(async () => {
    await client.end()
  })

  async function migrate() {
    const migration = Object.create(Migration20261217140000_attachments_sync_excel_protection.prototype) as Migration20261217140000_attachments_sync_excel_protection
    const statements: string[] = []
    Object.defineProperty(migration, 'addSql', { value: (statement: string) => statements.push(statement) })
    migration.up()
    await client.query(statements.join('\n'))
  }

  async function partitions() {
    const { rows } = await client.query<{ id: string; access_resolver_requirements: unknown; updated_at: Date | null }>(
      'select id, access_resolver_requirements, updated_at from attachment_partitions order by id',
    )
    return rows
  }

  it('protects historical primary and assigned upload owners only in the partitions serving their scope', async () => {
    await client.query(`
      insert into attachment_partitions (id, code, tenant_id, organization_id, access_resolver_requirements) values
        ('global', 'legacy', null, null, null),
        ('tenant', 'legacy', 'tenant', null, null),
        ('org', 'legacy', 'tenant', 'org', $1::jsonb),
        ('other-org', 'legacy', 'tenant', 'other', null),
        ('other-tenant', 'legacy', 'foreign', null, null),
        ('assignment', 'custom', 'tenant', 'org', null),
        ('array', 'array', 'tenant', 'org', null),
        ('documents', 'documents', 'tenant', 'org', $1::jsonb)
    `, [JSON.stringify([documentRequirement])])
    await client.query(`
      insert into attachments (partition_code, entity_id, tenant_id, organization_id, storage_metadata) values
        ('legacy', ' sync_excel:upload ', 'tenant', 'org', null),
        ('custom', 'attachments:library', 'tenant', 'org', '{"assignments":{"type":" sync_excel:upload "}}'),
        ('array', 'attachments:library', 'tenant', 'org', '{"assignments":[null,{"type":"sync_excel:upload"}]}'),
        ('documents', 'documents:document', 'tenant', 'org', '{"assignments":"legacy"}')
    `)

    await migrate()
    const afterFirst = await partitions()
    expect(Object.fromEntries(afterFirst.map((row) => [row.id, row.access_resolver_requirements]))).toEqual({
      array: [uploadRequirement],
      assignment: [uploadRequirement],
      documents: [documentRequirement],
      global: [uploadRequirement],
      org: [documentRequirement, uploadRequirement],
      'other-org': null,
      'other-tenant': null,
      tenant: [uploadRequirement],
    })
    expect(afterFirst.filter((row) => row.updated_at === null).map((row) => row.id)).toEqual([
      'documents', 'other-org', 'other-tenant',
    ])

    await migrate()
    expect(await partitions()).toEqual(afterFirst)
  })

  it('preserves invalid configuration for the existing fail-closed partition policy', async () => {
    await client.query(`
      insert into attachment_partitions values ('invalid', 'legacy', null, null, '{"resolverId":"x"}', null);
      insert into attachments values ('legacy', 'sync_excel:upload', 'tenant', 'org', null);
    `)
    await migrate()
    expect(await partitions()).toEqual([{ id: 'invalid', access_resolver_requirements: { resolverId: 'x' }, updated_at: null }])
  })
})
