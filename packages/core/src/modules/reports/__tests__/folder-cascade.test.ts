import { Report, ReportDashboard, ReportFolder, ReportSchedule, ReportSnapshot } from '../data/entities'
import { applyFolderCascade, collectFolderSubtree, planFolderDelete, restoreFolderCascade } from '../lib/folder-cascade'

const scope = { tenantId: 't-1', organizationId: 'o-1' }

type Row = { id: string; parentFolderId?: string; folderId?: string; reportId?: string; enabled?: boolean }

/** em.find over fixed rows per entity, honouring `$in` on parentFolderId / folderId / reportId. */
function fakeEm(rows: Map<unknown, Row[]>) {
  const find = jest.fn(async (entity: unknown, where: Record<string, { $in?: string[] }>) => {
    const all = rows.get(entity) ?? []
    return all.filter((row) =>
      (['parentFolderId', 'folderId', 'reportId'] as const).every((key) => !where[key]?.$in || where[key].$in!.includes(row[key] as string)),
    )
  })
  const nativeUpdate = jest.fn(async (_entity: unknown, where: { id: { $in: string[] } }) => where.id.$in.length)
  return { find, nativeUpdate } as unknown as Parameters<typeof planFolderDelete>[0] & { find: jest.Mock; nativeUpdate: jest.Mock }
}

const tree = () =>
  new Map<unknown, Row[]>([
    [ReportFolder, [{ id: 'child', parentFolderId: 'root' }, { id: 'grandchild', parentFolderId: 'child' }, { id: 'other', parentFolderId: 'elsewhere' }]],
    [Report, [{ id: 'r-root', folderId: 'root' }, { id: 'r-deep', folderId: 'grandchild' }, { id: 'r-other', folderId: 'other' }]],
    [ReportDashboard, [{ id: 'd-child', folderId: 'child' }]],
    [ReportSchedule, [{ id: 's-on', reportId: 'r-deep', enabled: true }, { id: 's-off', reportId: 'r-root', enabled: false }, { id: 's-other', reportId: 'r-other', enabled: true }]],
    [ReportSnapshot, [{ id: 'snap', reportId: 'r-root', enabled: true }]],
  ])

describe('folder delete cascade', () => {
  it('collects the whole subtree, root first', async () => {
    expect(await collectFolderSubtree(fakeEm(tree()), scope, 'root')).toEqual(['root', 'child', 'grandchild'])
  })

  it('plans reports, dashboards, schedules and snapshots inside the subtree only', async () => {
    const plan = await planFolderDelete(fakeEm(tree()), scope, 'root')
    expect(plan).toEqual({
      folderIds: ['root', 'child', 'grandchild'],
      reportIds: ['r-root', 'r-deep'],
      dashboardIds: ['d-child'],
      scheduleIds: ['s-on', 's-off'],
      snapshotIds: ['snap'],
      activeScheduleCount: 1,
      activeSnapshotCount: 1,
    })
  })

  it('an empty folder plans no schedule lookups', async () => {
    const em = fakeEm(new Map())
    const plan = await planFolderDelete(em, scope, 'root')
    expect(plan.reportIds).toEqual([])
    expect(em.find.mock.calls.map(([entity]) => entity)).not.toContain(ReportSchedule)
  })

  it('soft-deletes every cascaded row with one timestamp, scoped and live only', async () => {
    const em = fakeEm(tree())
    const at = new Date('2026-12-08T10:00:00.000Z')
    const plan = await planFolderDelete(em, scope, 'root')
    const count = await applyFolderCascade(em, scope, plan, at)
    expect(count).toBe(3 + 2 + 1 + 2 + 1)
    for (const [, where, values] of em.nativeUpdate.mock.calls) {
      expect(where).toMatchObject({ ...scope, deletedAt: null })
      expect(values).toEqual({ deletedAt: at, updatedAt: at })
    }
  })

  it('undo restores only rows deleted at that timestamp', async () => {
    const em = fakeEm(tree())
    const at = new Date('2026-12-08T10:00:00.000Z')
    await restoreFolderCascade(em, scope, { folderIds: ['root'], reportIds: ['r-root'], dashboardIds: [], scheduleIds: [], snapshotIds: [] }, at)
    expect(em.nativeUpdate).toHaveBeenCalledTimes(2)
    const [, where, values] = em.nativeUpdate.mock.calls[0]
    expect(where).toEqual({ ...scope, id: { $in: ['root'] }, deletedAt: { $gte: at, $lt: new Date(at.getTime() + 1) } })
    expect(values).toMatchObject({ deletedAt: null })
  })
})
