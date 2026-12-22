import { descendantFolderIds, folderMoveTargets, orderFolderTree, reportMoveTargets, type FolderNode, folderDisplayName } from '../lib/folder-tree'

function folder(id: string, parentFolderId: string | null, extra: Partial<FolderNode> = {}): FolderNode {
  return { id, parentFolderId, kind: 'private', name: id, position: 0, permission: 'edit', ...extra }
}

describe('folder tree', () => {
  const folders: FolderNode[] = [
    folder('b', null, { position: 1 }),
    folder('a', null, { position: 1 }),
    folder('a1', 'a'),
    folder('a1x', 'a1'),
    folder('a2', 'a', { position: -1 }),
    folder('orphan', 'hidden-parent'),
    folder('pub', null, { kind: 'public' }),
    folder('ro', null, { permission: 'view' }),
  ]

  it('orders depth first, siblings by position then name, and lifts folders whose parent is not visible', () => {
    expect(orderFolderTree(folders).map(({ folder: f, depth }) => `${f.id}:${depth}`)).toEqual([
      'orphan:0', 'pub:0', 'ro:0', 'a:0', 'a2:1', 'a1:1', 'a1x:2', 'b:0',
    ])
  })

  it('survives a parent cycle without looping', () => {
    const cyclic = [folder('x', 'y'), folder('y', 'x')]
    expect(orderFolderTree(cyclic)).toEqual([])
    expect(descendantFolderIds(cyclic, 'x')).toEqual(new Set(['y', 'x']))
  })

  it('collects every descendant', () => {
    expect(descendantFolderIds(folders, 'a')).toEqual(new Set(['a1', 'a1x', 'a2']))
    expect(descendantFolderIds(folders, 'b')).toEqual(new Set())
  })

  it('never moves a folder into itself, a descendant, its parent, another visibility or a read-only folder', () => {
    const { top, folders: targets } = folderMoveTargets(folders, folders.find((f) => f.id === 'a1')!)
    expect(top).toBe(true)
    expect(targets.map(({ folder: f }) => f.id)).toEqual(['orphan', 'a2', 'b'])
  })

  it('offers no top level to a folder already there', () => {
    expect(folderMoveTargets(folders, folders.find((f) => f.id === 'b')!).top).toBe(false)
  })

  it('moves a report to any editable folder but its own', () => {
    expect(reportMoveTargets(folders, 'a').map(({ folder: f }) => f.id)).toEqual(['orphan', 'pub', 'a2', 'a1', 'a1x', 'b'])
  })
})

describe('folderDisplayName', () => {
  const root = { name: 'My Reports', kind: 'private' as const, parentFolderId: null }

  it("adds the owner to another user's private root", () => {
    expect(folderDisplayName({ ...root, ownedByViewer: false, ownerLabel: 'anna@acme.com' })).toBe('My Reports (anna@acme.com)')
  })

  it('keeps the plain name for own, public, nested or unlabelled folders', () => {
    expect(folderDisplayName({ ...root, ownedByViewer: true, ownerLabel: 'me@acme.com' })).toBe('My Reports')
    expect(folderDisplayName({ ...root, kind: 'public', ownedByViewer: false, ownerLabel: 'x' })).toBe('My Reports')
    expect(folderDisplayName({ ...root, parentFolderId: 'p1', ownedByViewer: false, ownerLabel: 'x' })).toBe('My Reports')
    expect(folderDisplayName({ ...root, ownedByViewer: false, ownerLabel: null })).toBe('My Reports')
  })
})
