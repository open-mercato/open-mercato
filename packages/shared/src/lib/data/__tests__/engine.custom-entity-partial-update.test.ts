jest.mock('../../db/advisoryLock', () => ({
  withAdvisoryXactLock: async <T>(em: unknown, _key: string, work: (txEm: unknown) => Promise<T>): Promise<T> => work(em),
}))

import type { RawBuilder, ValueNode } from 'kysely'
import { registerEntityIds } from '../../encryption/entityIds'
import { isCrudHttpError } from '../../crud/errors'

const setRecordCustomFieldsMock = jest.fn(async () => undefined)

jest.mock('@open-mercato/core/modules/entities/lib/helpers', () => ({
  ...jest.requireActual('@open-mercato/core/modules/entities/lib/helpers'),
  setRecordCustomFields: (...args: unknown[]) => setRecordCustomFieldsMock(...args),
}))

const { DefaultDataEngine, clearDataEngineTableExistsCache } = require('../engine')

const ENTITY_ID = 'example:project'
const RECORD_ID = '11111111-1111-4111-8111-111111111111'
const SCOPE = { entityId: ENTITY_ID, recordId: RECORD_ID, organizationId: 'org-1', tenantId: 'tenant-1' }

const fieldDefinitions = [
  {
    entityId: ENTITY_ID,
    key: 'name',
    kind: 'text',
    configJson: { validation: [{ rule: 'required', message: 'name required' }] },
    organizationId: null,
    tenantId: null,
    isActive: true,
  },
  {
    entityId: ENTITY_ID,
    key: 'progress',
    kind: 'integer',
    configJson: { validation: [{ rule: 'lte', param: 100, message: 'progress too high' }] },
    organizationId: null,
    tenantId: null,
    isActive: true,
  },
]

function buildEngine(storedDoc: Record<string, unknown> | undefined) {
  const writtenDocs: Record<string, unknown>[] = []
  const buildQuery = (operation: 'table-check' | 'select' | 'write') => {
    const capture = (values: { doc: RawBuilder<unknown> }) => {
      const [json] = values.doc.toOperationNode().parameters as ValueNode[]
      writtenDocs.push(JSON.parse(String(json.value)))
      return chain
    }
    const chain = {
      select: () => chain,
      where: () => chain,
      onConflict: () => chain,
      values: capture,
      set: capture,
      executeTakeFirst: async () => {
        if (operation === 'table-check') return { present: 1 }
        if (operation === 'select') return storedDoc ? { doc: storedDoc } : undefined
        return { numUpdatedRows: storedDoc ? 1n : 0n }
      },
      execute: async () => [],
    }
    return chain
  }
  const db = {
    selectFrom: (table: string) => buildQuery(table === 'information_schema.tables' ? 'table-check' : 'select'),
    insertInto: () => buildQuery('write'),
    updateTable: () => buildQuery('write'),
  }
  const em = {
    getKysely: () => db,
    getMetadata: () => ({ find: () => undefined, getAll: () => [] }),
    find: async () => fieldDefinitions,
    persist: () => undefined,
    flush: async () => undefined,
  }
  return { engine: new DefaultDataEngine(em as never, {} as never), writtenDocs }
}

async function rejectionOf(pending: Promise<unknown>) {
  const error = await pending.then(() => undefined, (err: unknown) => err)
  if (!isCrudHttpError(error)) throw new Error(`expected a CrudHttpError, got ${String(error)}`)
  return error
}

describe('updateCustomEntityRecord validates a partial update as a partial update (#12444)', () => {
  const previousFlag = process.env.ENTITIES_BACKCOMPAT_EAV_FOR_CUSTOM

  beforeEach(() => {
    registerEntityIds({ example: { project: ENTITY_ID } })
    clearDataEngineTableExistsCache()
    setRecordCustomFieldsMock.mockClear()
    delete process.env.ENTITIES_BACKCOMPAT_EAV_FOR_CUSTOM
  })

  afterEach(() => {
    registerEntityIds({})
    if (previousFlag === undefined) delete process.env.ENTITIES_BACKCOMPAT_EAV_FOR_CUSTOM
    else process.env.ENTITIES_BACKCOMPAT_EAV_FOR_CUSTOM = previousFlag
  })

  test('accepts a patch that omits a required field and keeps the stored value', async () => {
    const { engine, writtenDocs } = buildEngine({ id: RECORD_ID, name: 'Alpha', progress: 10 })

    await engine.updateCustomEntityRecord({ ...SCOPE, values: { progress: 50 } })

    expect(writtenDocs).toEqual([{ id: RECORD_ID, name: 'Alpha', progress: 50 }])
  })

  test('accepts the same patch when the EAV backcompat write is enabled', async () => {
    process.env.ENTITIES_BACKCOMPAT_EAV_FOR_CUSTOM = 'true'
    const { engine } = buildEngine({ id: RECORD_ID, name: 'Alpha', progress: 10 })

    await engine.updateCustomEntityRecord({ ...SCOPE, values: { progress: 50 } })

    expect(setRecordCustomFieldsMock).toHaveBeenCalledTimes(1)
  })

  test.each([
    ['an empty string', ''],
    ['null', null],
    ['undefined', undefined],
  ])('still rejects clearing a required field with %s', async (_label, name) => {
    const { engine, writtenDocs } = buildEngine({ id: RECORD_ID, name: 'Alpha', progress: 10 })

    const error = await rejectionOf(engine.updateCustomEntityRecord({ ...SCOPE, values: { name, progress: 50 } }))

    expect(error.status).toBe(400)
    expect(error.body).toMatchObject({ fields: { cf_name: 'name required' } })
    expect(writtenDocs).toEqual([])
  })

  test('still applies the other rules to the fields in the patch', async () => {
    const { engine, writtenDocs } = buildEngine({ id: RECORD_ID, name: 'Alpha', progress: 10 })

    const error = await rejectionOf(engine.updateCustomEntityRecord({ ...SCOPE, values: { progress: 101 } }))

    expect(error.body).toMatchObject({ fields: { cf_progress: 'progress too high' } })
    expect(writtenDocs).toEqual([])
  })

  test('still requires every required field when the update would create the record', async () => {
    const { engine, writtenDocs } = buildEngine(undefined)

    const error = await rejectionOf(engine.updateCustomEntityRecord({ ...SCOPE, values: { progress: 50 } }))

    expect(error.body).toMatchObject({ fields: { cf_name: 'name required' } })
    expect(writtenDocs).toEqual([])
  })
})
