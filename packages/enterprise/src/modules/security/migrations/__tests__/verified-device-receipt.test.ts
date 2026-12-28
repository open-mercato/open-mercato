import { randomUUID } from 'node:crypto'
import { Pool } from 'pg'
import { Migration20261217140000_security_verified_device as VerifiedDeviceMigration } from '../Migration20261217140000_security_verified_device'

const postgresUrl = process.env.OM_SECURITY_MIGRATION_PG_URL
const testPostgres = postgresUrl ? test : test.skip

testPostgres('verified-device migration preserves existing MFA receipts in both directions', async () => {
  const pool = new Pool({ connectionString: postgresUrl, connectionTimeoutMillis: 5000 })
  try {
    const client = await pool.connect()
    try {
      await client.query('begin')
      const schema = `mfa_device_${randomUUID().replaceAll('-', '')}`
      await client.query(`create schema "${schema}"`)
      await client.query(`set local search_path to "${schema}"`)
      await client.query('create table security_sign_in_mfa_receipts (id uuid primary key, status text not null)')
      const receiptId = randomUUID()
      await client.query("insert into security_sign_in_mfa_receipts (id, status) values ($1, 'pending')", [receiptId])

      const statements: string[] = []
      const migration = Object.create(VerifiedDeviceMigration.prototype) as VerifiedDeviceMigration
      Object.defineProperty(migration, 'addSql', { value: (statement: string) => statements.push(statement) })
      migration.up()
      for (const statement of statements.splice(0)) await client.query(statement)
      const upgraded = await client.query('select * from security_sign_in_mfa_receipts')
      expect(upgraded.rows).toEqual([{ id: receiptId, status: 'pending', verified_device: null }])

      await client.query('update security_sign_in_mfa_receipts set verified_device = $1 where id = $2', [
        { deviceId: 'test-device', isNewDevice: false },
        receiptId,
      ])
      migration.down()
      for (const statement of statements) await client.query(statement)
      const rolledBack = await client.query('select * from security_sign_in_mfa_receipts')
      expect(rolledBack.rows).toEqual([{ id: receiptId, status: 'pending' }])
    } finally {
      await client.query('rollback')
      client.release()
    }
  } finally {
    await pool.end()
  }
})
