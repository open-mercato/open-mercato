jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn().mockResolvedValue({ translate: (_key: string, fallback: string) => fallback }),
}))

import { deleteByIdAction } from '../lib/crud-delete'

const ID = '7d3c1f0e-4b7a-4c55-9d1f-2f7b0b7a1e11'
const ctx = { container: {}, auth: { tenantId: 't1', orgId: 'o1' }, organizationScope: null } as never

async function mapInput(action: ReturnType<typeof deleteByIdAction>, parsed: unknown) {
  return action.mapInput!({ parsed, raw: parsed, ctx })
}

describe('deleteByIdAction', () => {
  test('passes the id from the ?id= query to the command, not the raw envelope', async () => {
    const action = deleteByIdAction('reports.snapshot.delete')
    expect(action.commandId).toBe('reports.snapshot.delete')
    await expect(mapInput(action, { body: {}, query: { id: ID } })).resolves.toEqual({ id: ID })
  })

  test('passes the id from the JSON body', async () => {
    const action = deleteByIdAction('reports.report.delete')
    await expect(mapInput(action, { body: { id: ID }, query: {} })).resolves.toEqual({ id: ID })
  })

  test('rejects a request without an id with a 400', async () => {
    const action = deleteByIdAction('reports.report.delete')
    await expect(mapInput(action, { body: {}, query: {} })).rejects.toMatchObject({ status: 400 })
  })

  test('forwards declared boolean flags from body or query and drops unknown keys', async () => {
    const action = deleteByIdAction('reports.folder.delete', { booleanFlags: ['withSchedules'] })
    await expect(mapInput(action, { body: { id: ID, withSchedules: true, extra: 1 }, query: {} })).resolves.toEqual({
      id: ID,
      withSchedules: true,
    })
    await expect(mapInput(action, { body: {}, query: { id: ID, withSchedules: 'false' } })).resolves.toEqual({
      id: ID,
      withSchedules: false,
    })
    await expect(mapInput(action, { body: {}, query: { id: ID } })).resolves.toEqual({ id: ID })
  })

  test('answers ok: true', () => {
    expect(deleteByIdAction('reports.dashboard.delete').response!({ result: null, logEntry: null, ctx })).toEqual({ ok: true })
  })
})
