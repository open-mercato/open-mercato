import * as findMod from '@open-mercato/shared/lib/encryption/find'
import { validatePrivacyDeclaration } from '@open-mercato/shared/modules/privacy'
import { DashboardLayout, DashboardUserWidgets } from '../../data/entities'
import { privacy } from '../../privacy'
import userDeletedCleanup, { metadata as subscriberMetadata } from '../../subscribers/user-deleted-cleanup'
import { createDashboardsPrivacyHandler } from '../privacy'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: jest.fn(),
  findOneWithDecryption: jest.fn(),
}))

const findWithDecryptionMock = findMod.findWithDecryption as jest.Mock

describe('dashboardsPrivacyHandler', () => {
  const tenantId = '00000000-0000-4000-8000-000000000001'
  const orgId = '00000000-0000-4000-8000-000000000002'
  const userId = '00000000-0000-4000-8000-000000000010'

  beforeEach(() => {
    findWithDecryptionMock.mockReset()
  })

  it('declares a valid privacy module declaration with dashboard_role_widgets exempt', () => {
    const validated = validatePrivacyDeclaration('dashboards', privacy)
    expect(validated.dataClasses[0]?.id).toBe('dashboards.user_dashboards')
    expect(validated.dataClasses[0]?.tables).toEqual(['dashboard_layouts', 'dashboard_user_widgets'])
    expect(Object.keys(validated.exemptTables ?? {})).toEqual(['dashboard_role_widgets'])
  })

  it('counts and exports user layouts and widget overrides', async () => {
    findWithDecryptionMock.mockImplementation(async (_em, entity) => {
      if (entity === DashboardLayout) {
        return [
          {
            id: 'layout-1',
            userId,
            tenantId,
            organizationId: orgId,
            layoutJson: [{ id: 'w-1', widgetId: 'sales.kpi', order: 0 }],
            createdAt: new Date('2026-12-01T10:00:00.000Z'),
            updatedAt: null,
            deletedAt: null,
          },
        ]
      }
      if (entity === DashboardUserWidgets) {
        return [
          {
            id: 'uwidgets-1',
            userId,
            tenantId,
            organizationId: null,
            mode: 'override',
            widgetIdsJson: ['sales.kpi'],
            createdAt: new Date('2026-12-01T10:05:00.000Z'),
            updatedAt: null,
            deletedAt: null,
          },
        ]
      }
      return []
    })

    const handler = createDashboardsPrivacyHandler({} as any)
    const request = {
      scope: { tenantId, organizationId: orgId },
      subject: { kind: 'auth:user', id: userId },
      lookup: {},
    }

    const count = await handler.countSubject!(request)
    expect(count).toEqual({
      sections: [
        { key: 'dashboard_layouts', records: 1 },
        { key: 'dashboard_user_widgets', records: 1 },
      ],
      files: 0,
    })

    const exported = await handler.exportSubject(request)
    expect(exported.sections.map((s) => s.key)).toEqual(['dashboard_layouts', 'dashboard_user_widgets'])
    expect(exported.sections[0]?.records[0]).toMatchObject({ id: 'layout-1', organizationId: orgId })
    expect(exported.sections[1]?.records[0]).toMatchObject({ id: 'uwidgets-1', mode: 'override', organizationId: null })
  })

  it('supports dryRun and deletes user layouts and widget overrides on erase', async () => {
    findWithDecryptionMock.mockImplementation(async (_em, entity) => {
      if (entity === DashboardLayout) return [{ id: 'layout-1', organizationId: orgId }]
      if (entity === DashboardUserWidgets) return [{ id: 'uwidgets-1', organizationId: null }]
      return []
    })

    const nativeDelete = jest.fn().mockResolvedValue(1)
    const handler = createDashboardsPrivacyHandler({ nativeDelete } as any)
    const request = {
      scope: { tenantId, organizationId: orgId },
      subject: { kind: 'auth:user', id: userId },
      lookup: {},
    }

    const dry = await handler.eraseSubject!(request, { dryRun: true })
    expect(nativeDelete).not.toHaveBeenCalled()
    expect(dry.deleted).toBe(2)
    expect(dry.deletedRefs).toEqual([
      { entityType: 'dashboards:dashboard_layout', recordId: 'layout-1', organizationId: orgId },
      { entityType: 'dashboards:dashboard_user_widgets', recordId: 'uwidgets-1', organizationId: null },
    ])
    expect(dry.tableBreakdown).toEqual([
      { table: 'dashboard_layouts', action: 'delete', count: 1 },
      { table: 'dashboard_user_widgets', action: 'delete', count: 1 },
    ])

    const applied = await handler.eraseSubject!(request, { dryRun: false })
    expect(applied.deleted).toBe(2)
    expect(nativeDelete).toHaveBeenCalledWith(DashboardLayout, { id: { $in: ['layout-1'] }, tenantId })
    expect(nativeDelete).toHaveBeenCalledWith(DashboardUserWidgets, { id: { $in: ['uwidgets-1'] }, tenantId })
  })

  it('cleans up dashboards on auth.user.deleted and fails closed when invalid', async () => {
    expect(subscriberMetadata).toEqual({
      event: 'auth.user.deleted',
      persistent: true,
      id: 'dashboards:user-deleted-cleanup',
    })

    const nativeDelete = jest.fn().mockResolvedValue(1)
    const em = { fork: jest.fn(() => ({ nativeDelete })) }
    const ctx = { resolve: jest.fn(() => em) }

    await userDeletedCleanup({ id: '' }, ctx)
    expect(em.fork).not.toHaveBeenCalled()

    findWithDecryptionMock.mockImplementation(async (_em, entity) => {
      if (entity === DashboardLayout) return [{ id: 'layout-1', organizationId: orgId }]
      if (entity === DashboardUserWidgets) return []
      return []
    })
    await userDeletedCleanup({ id: userId, tenantId }, ctx)
    expect(nativeDelete).toHaveBeenCalledTimes(1)
    expect(nativeDelete).toHaveBeenCalledWith(DashboardLayout, { id: { $in: ['layout-1'] }, tenantId })
  })
})
