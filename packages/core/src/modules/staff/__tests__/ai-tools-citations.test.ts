/** @jest-environment node */

const mockRun = jest.fn()

jest.mock('@open-mercato/shared/lib/ai/api-operation-runner', () => ({
  createAiApiOperationRunner: () => ({ run: (...args: unknown[]) => mockRun(...args) }),
}))

import type { AwilixContainer } from 'awilix'
import timeTrackingAiTools from '../ai-tools/time-tracking-pack'
import aiAgents from '../ai-agents'
import searchConfig from '../search'
import { buildStaffTimeProjectCitationLabel, buildStaffTimeProjectHref } from '../lib/recordLinks'

const PROJECT_ID = '11111111-1111-4111-8111-111111111111'
const OTHER_PROJECT_ID = '22222222-2222-4222-8222-222222222222'

function tool(name: string) {
  const found = timeTrackingAiTools.find((candidate) => candidate.name === name)
  if (!found) throw new Error(`missing tool ${name}`)
  return found
}

function buildContext() {
  const register = jest.fn()
  const declare = jest.fn()
  return {
    register,
    ctx: {
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      userId: 'user-1',
      container: { resolve: jest.fn() } as unknown as AwilixContainer,
      userFeatures: ['staff.timesheets.reports.view'],
      isSuperAdmin: false,
      citationCandidates: { register, declare },
    },
  }
}

describe('staff record links', () => {
  it('builds the time project href and label used by search', async () => {
    expect(buildStaffTimeProjectHref(PROJECT_ID)).toBe(`/backend/staff/time-tracking/projects/${PROJECT_ID}`)
    expect(buildStaffTimeProjectCitationLabel({ name: 'Website relaunch' })).toBe('Website relaunch')
    expect(buildStaffTimeProjectCitationLabel({})).toBeNull()
    const entity = searchConfig.entities.find((candidate) => candidate.entityId === 'staff:staff_time_project')
    await expect(entity?.resolveUrl?.({ record: { id: 'a b' } } as never)).resolves.toBe(
      '/backend/staff/time-tracking/projects/a%20b',
    )
  })
})

describe('staff.draft_client_report citation candidates', () => {
  beforeEach(() => {
    mockRun.mockReset()
  })

  it('registers every time project in the preview and skips rows without an id', async () => {
    mockRun.mockResolvedValue({
      success: true,
      statusCode: 200,
      data: {
        grouping: 'project_task',
        projects: [
          { id: PROJECT_ID, name: 'Website relaunch', billableMinutes: 120, nonbillableMinutes: 0, entryCount: 2 },
          { id: OTHER_PROJECT_ID, name: 'Support retainer', billableMinutes: 30, nonbillableMinutes: 15, entryCount: 1 },
          { name: 'Orphan', billableMinutes: 0, nonbillableMinutes: 0, entryCount: 0 },
        ],
      },
    })
    const { ctx, register } = buildContext()
    const result = (await tool('staff.draft_client_report').handler(
      { timeProjectIds: [PROJECT_ID, OTHER_PROJECT_ID], periodFrom: '2026-11-01', periodTo: '2026-11-30' },
      ctx,
    )) as { projects: unknown[] }
    expect(result.projects).toHaveLength(3)
    expect(register.mock.calls.flatMap((call) => call[0] as unknown[])).toEqual([
      {
        kind: 'record',
        ref: `staff:staff_time_project:${PROJECT_ID}`,
        label: 'Website relaunch',
        href: `/backend/staff/time-tracking/projects/${PROJECT_ID}`,
      },
      {
        kind: 'record',
        ref: `staff:staff_time_project:${OTHER_PROJECT_ID}`,
        label: 'Support retainer',
        href: `/backend/staff/time-tracking/projects/${OTHER_PROJECT_ID}`,
      },
    ])
  })

  it('emits no citations outside the chat collector', async () => {
    mockRun.mockResolvedValue({ success: true, statusCode: 200, data: { projects: [{ id: PROJECT_ID, name: 'Website relaunch' }] } })
    const { ctx } = buildContext()
    const enqueue = jest.fn()
    await tool('staff.draft_client_report').handler(
      { timeProjectIds: [PROJECT_ID], periodFrom: '2026-11-01', periodTo: '2026-11-30' },
      { ...ctx, citationCandidates: undefined, uiParts: { enqueue } },
    )
    expect(enqueue).not.toHaveBeenCalled()
  })

  it('tags only draft_client_report with citations and allows the agent to declare sources', () => {
    const citing = timeTrackingAiTools
      .filter((candidate) => candidate.tags?.includes('citations'))
      .map((candidate) => candidate.name)
    expect(citing).toEqual(['staff.draft_client_report'])
    expect(aiAgents[0].allowedTools).toContain('meta.cite_sources')
  })
})
