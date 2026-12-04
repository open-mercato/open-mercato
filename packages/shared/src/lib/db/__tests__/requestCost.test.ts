import { EventEmitter } from 'node:events'
import { runInOwnedRequestScope, runInRequestScope } from '../../di/request-scope'
import {
  REQUEST_COST_HEADER,
  REQUEST_COST_TABLES_HEADER,
  attachRequestCostHeaders,
  countPoolStatementsPerRequest,
  readRequestCost,
  recordRequestContainer,
  recordRequestStatement,
  resolveStatementTable,
} from '../requestCost'
import { formatRequestCostTables, parseRequestCost } from '../requestCostFormat'

const previousFlag = process.env.OM_INTEGRATION_TEST

afterEach(() => {
  if (previousFlag === undefined) delete process.env.OM_INTEGRATION_TEST
  else process.env.OM_INTEGRATION_TEST = previousFlag
})

function enableTracking() {
  process.env.OM_INTEGRATION_TEST = 'true'
}

function createPool() {
  const pool = new EventEmitter()
  const connectClient = () => {
    const executed: unknown[][] = []
    const client = { query: jest.fn((...args: unknown[]) => { executed.push(args); return Promise.resolve({ rows: [] }) }) }
    pool.emit('connect', client)
    return { client, executed }
  }
  return { pool, connectClient }
}

describe('resolveStatementTable', () => {
  it.each([
    ['select "c0".* from "customer_entities" as "c0" where "c0"."id" = $1', 'customer_entities'],
    ['select * from "public"."encryption_maps" where entity_id = $1', 'encryption_maps'],
    ['insert into "access_logs" ("id") values ($1)', 'access_logs'],
    ['update "customer_entities" set "updated_at" = $1', 'customer_entities'],
    ['delete from sessions where id = $1', 'sessions'],
    ['select count(*) from (select 1 from "custom_field_defs") as sub', 'custom_field_defs'],
    ['begin', '(begin)'],
    ['   COMMIT', '(commit)'],
  ])('%s → %s', (sql, table) => {
    expect(resolveStatementTable(sql)).toBe(table)
  })
})

describe('request cost tally', () => {
  it('counts statements, containers, schema probes and tables within one owned request scope', async () => {
    enableTracking()
    const cost = await runInOwnedRequestScope(async () => {
      recordRequestContainer()
      recordRequestStatement('select * from "customer_entities"')
      await Promise.resolve()
      recordRequestStatement('select * from "customer_entities" where id = $1')
      recordRequestStatement('select column_name from information_schema.columns where table_name = $1')
      return readRequestCost()
    })
    expect(cost).toEqual({
      statements: 3,
      containers: 1,
      schemaProbes: 1,
      byTable: { customer_entities: 2, columns: 1 },
    })
  })

  it('keeps concurrent requests apart', async () => {
    enableTracking()
    const runRequest = (statements: number) => runInOwnedRequestScope(async () => {
      for (let index = 0; index < statements; index += 1) {
        recordRequestStatement('select 1 from "users"')
        await new Promise((resolve) => setImmediate(resolve))
      }
      return readRequestCost()?.statements
    })
    await expect(Promise.all([runRequest(2), runRequest(5)])).resolves.toEqual([2, 5])
  })

  it('records nothing without OM_INTEGRATION_TEST, or outside an owned request scope', async () => {
    delete process.env.OM_INTEGRATION_TEST
    await expect(runInOwnedRequestScope(async () => {
      recordRequestStatement('select 1 from "users"')
      return readRequestCost()
    })).resolves.toBeNull()

    enableTracking()
    expect(runInRequestScope(() => {
      recordRequestStatement('select 1 from "users"')
      return readRequestCost()
    })).toBeNull()
  })
})

describe('attachRequestCostHeaders', () => {
  it('reports the request cost in headers that parse back to the same numbers', async () => {
    enableTracking()
    const response = await runInOwnedRequestScope(async () => {
      recordRequestContainer()
      recordRequestStatement('select * from "encryption_maps"')
      recordRequestStatement('select * from "encryption_maps"')
      recordRequestStatement('select * from "users"')
      return attachRequestCostHeaders(new Response('{}', { status: 200 }))
    })
    expect(response.headers.get(REQUEST_COST_HEADER)).toBe('statements=3;containers=1;schemaProbes=0')
    expect(response.headers.get(REQUEST_COST_TABLES_HEADER)).toBe('encryption_maps=2,users=1')
    expect(parseRequestCost(response.headers.get(REQUEST_COST_HEADER), response.headers.get(REQUEST_COST_TABLES_HEADER))).toEqual({
      statements: 3,
      containers: 1,
      schemaProbes: 0,
      byTable: { encryption_maps: 2, users: 1 },
    })
  })

  it('copies a response whose headers are immutable', async () => {
    enableTracking()
    const immutable = Response.redirect('http://localhost/next', 302)
    const response = await runInOwnedRequestScope(async () => {
      recordRequestStatement('select 1 from "users"')
      return attachRequestCostHeaders(immutable)
    })
    expect(response.status).toBe(302)
    expect(response.headers.get('location')).toBe('http://localhost/next')
    expect(response.headers.get(REQUEST_COST_HEADER)).toBe('statements=1;containers=0;schemaProbes=0')
  })

  it('leaves the response untouched when tracking is off', async () => {
    delete process.env.OM_INTEGRATION_TEST
    const original = new Response('{}')
    const attached = await runInOwnedRequestScope(async () => {
      recordRequestStatement('select 1 from "users"')
      return { response: attachRequestCostHeaders(original) }
    })
    expect(attached.response).toBe(original)
    expect(original.headers.get(REQUEST_COST_HEADER)).toBeNull()
  })

  it('rejects a blank counter in the cost header', () => {
    expect(parseRequestCost('statements=;containers=1;schemaProbes=0')).toBeNull()
  })

  it('caps the tables header without cutting an entry', () => {
    const byTable = Object.fromEntries(Array.from({ length: 200 }, (_, index) => [`table_with_a_long_name_${index}`, 1]))
    const formatted = formatRequestCostTables(byTable)
    expect(formatted.length).toBeLessThanOrEqual(2048)
    expect(formatted.split(',').every((entry) => /^table_with_a_long_name_\d+=1$/.test(entry))).toBe(true)
  })
})

describe('countPoolStatementsPerRequest', () => {
  it('counts string and config-object statements of every client toward the running request', async () => {
    enableTracking()
    const { pool, connectClient } = createPool()
    countPoolStatementsPerRequest(pool)
    const { client, executed } = connectClient()

    const cost = await runInOwnedRequestScope(async () => {
      await client.query('select * from "users" where id = $1', ['user-1'])
      await client.query({ text: 'select * from "roles"', values: [] })
      return readRequestCost()
    })

    expect(cost?.statements).toBe(2)
    expect(cost?.byTable).toEqual({ users: 1, roles: 1 })
    expect(executed).toEqual([['select * from "users" where id = $1', ['user-1']], [{ text: 'select * from "roles"', values: [] }]])
  })

  it('wraps a client only once', async () => {
    enableTracking()
    const { pool, connectClient } = createPool()
    countPoolStatementsPerRequest(pool)
    countPoolStatementsPerRequest(pool)
    const { client } = connectClient()

    const cost = await runInOwnedRequestScope(async () => {
      await client.query('select 1 from "users"')
      return readRequestCost()
    })
    expect(cost?.statements).toBe(1)
  })

  it('installs nothing when tracking is off', () => {
    delete process.env.OM_INTEGRATION_TEST
    const { pool } = createPool()
    countPoolStatementsPerRequest(pool)
    const originalQuery = jest.fn()
    const client = { query: originalQuery }
    pool.emit('connect', client)
    expect(client.query).toBe(originalQuery)
    expect(pool.listenerCount('connect')).toBe(0)
  })
})
