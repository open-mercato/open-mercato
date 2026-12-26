const createCrudMock = jest.fn(async () => ({ ok: true, result: {} }))
const updateCrudMock = jest.fn(async () => ({ ok: true, result: {} }))
const deleteCrudMock = jest.fn(async () => ({ ok: true, result: {} }))

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  readApiResultOrThrow: jest.fn(async () => ({ items: [] })),
}))

jest.mock('@open-mercato/ui/backend/utils/crud', () => ({
  createCrud: (...args: unknown[]) => createCrudMock(...(args as [])),
  updateCrud: (...args: unknown[]) => updateCrudMock(...(args as [])),
  deleteCrud: (...args: unknown[]) => deleteCrudMock(...(args as [])),
}))

import { createStaffActivitiesAdapter } from '../activitiesAdapter'

const translator = (key: string, fallback?: string) => fallback ?? key

beforeEach(() => {
  createCrudMock.mockClear()
  updateCrudMock.mockClear()
  deleteCrudMock.mockClear()
})

describe('createStaffActivitiesAdapter — guarded mutation runner (#11204)', () => {
  test('routes create, update, and delete through the required runMutation runner', async () => {
    const runMutation = jest.fn(async <T,>(runner: () => Promise<T>) => runner())
    const adapter = createStaffActivitiesAdapter(translator, { runMutation })

    await adapter.create({ entityId: 'staff-1', activityType: 'call', subject: 'Sync' })
    await adapter.update({ id: 'act-1', patch: { entityId: 'staff-1', activityType: 'call', subject: 'Updated' } })
    await adapter.delete({ id: 'act-1' })

    expect(runMutation).toHaveBeenCalledTimes(3)
    expect(runMutation).toHaveBeenNthCalledWith(1, expect.any(Function), {
      operation: 'createActivity',
      entityId: 'staff-1',
      activityType: 'call',
    })
    expect(runMutation).toHaveBeenNthCalledWith(2, expect.any(Function), {
      operation: 'updateActivity',
      id: 'act-1',
    })
    expect(runMutation).toHaveBeenNthCalledWith(3, expect.any(Function), {
      operation: 'deleteActivity',
      id: 'act-1',
    })
    expect(createCrudMock).toHaveBeenCalledTimes(1)
    expect(updateCrudMock).toHaveBeenCalledTimes(1)
    expect(deleteCrudMock).toHaveBeenCalledTimes(1)
  })
})
