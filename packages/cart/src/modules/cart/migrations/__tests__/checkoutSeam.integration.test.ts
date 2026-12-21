import { MikroORM } from '@mikro-orm/postgresql'
import type { StartedTestContainer } from 'testcontainers'
import { Migration20261217095357_cart } from '../Migration20261217095357_cart'

const describeWithPostgres = process.env.OM_CART_PG_URL || process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

describeWithPostgres('checkout seam migration', () => {
  let container: StartedTestContainer | undefined
  let orm: MikroORM | undefined

  beforeAll(async () => {
    let clientUrl = process.env.OM_CART_PG_URL
    if (!clientUrl) {
      const { GenericContainer, Wait } = await import('testcontainers')
      container = await new GenericContainer('postgres:16-alpine')
        .withEnvironment({ POSTGRES_PASSWORD: 'test', POSTGRES_DB: 'checkout_migration' })
        .withExposedPorts(5432)
        .withWaitStrategy(Wait.forLogMessage('database system is ready to accept connections', 2))
        .start()
      clientUrl = `postgresql://postgres:test@${container.getHost()}:${container.getMappedPort(5432)}/checkout_migration`
    }
    orm = await MikroORM.init({
      clientUrl,
      entities: [],
      discovery: { warnWhenNoEntities: false },
    })
  }, 60_000)

  afterAll(async () => {
    try {
      await orm?.close(true)
    } finally {
      await container?.stop()
    }
  })

  it('applies and reverses the checkout migration and rejects incomplete document identities', async () => {
    const migration = new Migration20261217095357_cart(orm!.em.getDriver(), orm!.config)
    migration.up()
    const up = [...migration.getQueries()]
    migration.reset()
    migration.down()
    const down = [...migration.getQueries()]

    await orm!.em.fork().transactional(async (transaction) => {
      await transaction.execute('create temporary table carts (id uuid primary key) on commit drop')
      await transaction.execute('insert into carts (id) values (gen_random_uuid())')
      for (const statement of up) {
        if (typeof statement !== 'string') throw new Error('[internal] Expected SQL migration statement')
        await transaction.execute(statement)
      }
      await transaction.execute(`insert into carts (id) values (gen_random_uuid())`)
      await transaction.execute(`insert into carts (id, converted_document_id, converted_document_kind) values (gen_random_uuid(), gen_random_uuid(), 'order'), (gen_random_uuid(), gen_random_uuid(), 'quote')`)
      await transaction.execute(`do $$
        begin
          begin
            insert into carts (id, converted_document_id) values (gen_random_uuid(), gen_random_uuid());
            raise exception 'Incomplete document identity accepted';
          exception when check_violation then null;
          end;
          begin
            insert into carts (id, converted_document_kind) values (gen_random_uuid(), 'order');
            raise exception 'Incomplete document identity accepted';
          exception when check_violation then null;
          end;
          begin
            insert into carts (id, converted_document_id, converted_document_kind) values (gen_random_uuid(), gen_random_uuid(), 'invoice');
            raise exception 'Invalid document kind accepted';
          exception when check_violation then null;
          end;
        end $$`)
      for (const statement of down) {
        if (typeof statement !== 'string') throw new Error('[internal] Expected SQL migration statement')
        await transaction.execute(statement)
      }
      const columns = await transaction.execute<{ attname: string }[]>(`select attname from pg_attribute where attrelid = 'pg_temp.carts'::regclass and attnum > 0 and not attisdropped`)
      expect(columns).toEqual([{ attname: 'id' }])
      const records = await transaction.execute<{ count: number }[]>('select count(*)::int as count from carts')
      expect(records).toEqual([{ count: 4 }])
    })
  })

})
