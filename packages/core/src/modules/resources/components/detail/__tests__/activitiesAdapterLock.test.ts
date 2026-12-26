import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { withScopedApiRequestHeaders } from '@open-mercato/ui/backend/utils/apiCall'
import { createResourceActivitiesAdapter } from '../activitiesAdapter'

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  withScopedApiRequestHeaders: jest.fn((_headers, run) => run()),
}))
jest.mock('@open-mercato/ui/backend/utils/crud', () => ({
  updateCrud: jest.fn(),
  deleteCrud: jest.fn(),
}))

it('uses the captured activity version for edit and delete', async () => {
  const adapter = createResourceActivitiesAdapter((key) => key)
  const updatedAt = '2026-06-01T00:00:00.000Z'
  await adapter.update({ id: 'activity', patch: { body: 'Edited' }, updatedAt })
  await adapter.delete({ id: 'activity', updatedAt })
  for (const call of [1, 2]) {
    expect(withScopedApiRequestHeaders).toHaveBeenNthCalledWith(call, {
      [OPTIMISTIC_LOCK_HEADER_NAME]: updatedAt,
    }, expect.any(Function))
  }
})
