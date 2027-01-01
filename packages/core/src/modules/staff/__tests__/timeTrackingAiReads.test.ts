/** @jest-environment node */
import type { McpToolContext } from '@open-mercato/shared/lib/ai/tool-types'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { createFallbackTranslator, createTranslator } from '@open-mercato/shared/lib/i18n/translate'
import pl from '../i18n/pl.json'
import { timeTrackingAiTools } from '../ai-tools/time-tracking-pack'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/i18n/server'),
  resolveTranslations: jest.fn(jest.requireActual('@open-mercato/shared/lib/i18n/server').resolveTranslations),
}))

const mockRun = jest.fn()
jest.mock('@open-mercato/shared/lib/ai/api-operation-runner', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/ai/api-operation-runner'),
  createAiApiOperationRunner: () => ({ run: mockRun }),
}))
jest.mock('../lib/staffMemberResolver', () => ({
  getStaffMemberByUserId: jest.fn(async () => ({ id: 'my-member' })),
}))

const context = {
  tenantId: 'tenant', organizationId: 'organization', userId: 'caller',
  container: { resolve: () => ({ fork: () => ({}) }) },
} as unknown as McpToolContext
const range = { from: '2025-01-06', to: '2025-01-07' }
const timeEntryId = 'c0d42da8-aa79-46fa-964b-d69581edd600'
const version = '2025-01-07T10:00:00.000Z'

function tool(name: string) {
  const match = timeTrackingAiTools.find((candidate) => candidate.name === name)
  if (!match) throw new Error(`Missing tool ${name}`)
  return match
}

beforeEach(() => { mockRun.mockReset() })

it.each([
  ['staff.summarize_week', { entryCount: 101, totalMinutes: 155 }],
  ['staff.find_missing_days', { checkedDayCount: 2, missingDates: [] }],
] as const)('includes the last page for %s and preserves scope', async (name, expected) => {
  mockRun.mockResolvedValueOnce({
    success: true,
    data: { items: Array.from({ length: 100 }, () => ({ date: range.from, durationMinutes: 1 })), total: 101 },
  }).mockResolvedValueOnce({
    success: true,
    data: { items: [{ date: range.to, durationMinutes: 55 }], total: 101 },
  })
  await expect(tool(name).handler(range, context)).resolves.toMatchObject(expected)
  expect(mockRun).toHaveBeenCalledTimes(2)
  expect(mockRun).toHaveBeenLastCalledWith({
    method: 'GET', path: '/staff/timesheets/time-entries',
    query: { ...range, page: 2, pageSize: 100, staffMemberId: 'my-member' },
  })
})

it('rejects a partial total when the follow-up page disappears', async () => {
  mockRun.mockResolvedValueOnce({ success: true, data: { items: [{}], total: 2 } })
    .mockResolvedValueOnce({ success: true, data: { items: [] } })
  await expect(tool('staff.summarize_week').handler(range, context)).rejects.toThrow('list changed')
})

it('reads the caller’s running timer before preview and again before stopping it', async () => {
  const stop = tool('staff.stop_timer')
  expect(stop.requiredFeatures).toEqual(expect.arrayContaining(['staff.timesheets.view', 'staff.timesheets.manage_own']))
  mockRun.mockResolvedValueOnce({ success: true, data: { items: [{ id: timeEntryId, updatedAt: version }] } })
    .mockResolvedValueOnce({ success: true, data: { items: [{ id: timeEntryId, updatedAt: '2025-01-07T10:01:00.000Z' }] } })
    .mockResolvedValueOnce({ success: true, data: { durationMinutes: 3 } })
  await expect(stop.loadBeforeRecord!({ timeEntryId }, context)).resolves.toMatchObject({ recordVersion: version })
  await stop.handler({ timeEntryId }, { ...context, expectedRecordVersions: { [timeEntryId]: version } })
  for (const call of [1, 2]) {
    expect(mockRun).toHaveBeenNthCalledWith(call, {
      method: 'GET', path: '/staff/timesheets/time-entries',
      query: { ids: timeEntryId, running: true, staffMemberId: 'my-member', pageSize: 1 },
    })
  }
  expect(mockRun).toHaveBeenNthCalledWith(3, expect.objectContaining({
    method: 'POST', path: `/staff/timesheets/time-entries/${timeEntryId}/timer-stop`, expectedUpdatedAt: version,
  }))
})

it('does not send a stop request for a different or unavailable timer', async () => {
  mockRun.mockResolvedValueOnce({ success: true, data: { items: [{ id: 'other' }] } })
  await expect(tool('staff.stop_timer').handler({ timeEntryId }, context)).rejects.toThrow('No matching running timer')
  expect(mockRun).toHaveBeenCalledTimes(1)
})

it('localizes a missing timer and an incomplete entry list without performing a write', async () => {
  const polish = { locale: 'pl' as const, dict: pl, t: createTranslator(pl), translate: createFallbackTranslator(pl) }
  jest.mocked(resolveTranslations).mockResolvedValueOnce(polish).mockResolvedValueOnce(polish)
  mockRun.mockResolvedValueOnce({ success: true, data: { items: [] } })
    .mockResolvedValueOnce({ success: true, data: { items: [{}], total: 2 } })
    .mockResolvedValueOnce({ success: true, data: { items: [] } })
  await expect(tool('staff.stop_timer').handler({ timeEntryId }, context))
    .rejects.toThrow(pl['staff.timesheets.errors.runningTimerNotFound'])
  await expect(tool('staff.summarize_week').handler(range, context))
    .rejects.toThrow(pl['staff.timesheets.errors.entryListChanged'])
  expect(mockRun.mock.calls.map(([request]) => request.method)).toEqual(['GET', 'GET', 'GET'])
})
