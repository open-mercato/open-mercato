import { createTranslator } from '@open-mercato/shared/lib/i18n/translate'
import { getVersionHistoryActionLabel } from '../labels'
import type { VersionHistoryEntry } from '../types'

function makeEntry(overrides: Partial<VersionHistoryEntry> = {}): VersionHistoryEntry {
  return {
    id: 'log-1',
    commandId: 'catalog.products.update',
    actionLabel: 'Update product',
    executionState: 'done',
    actorUserId: 'user-1',
    actorUserName: 'Admin',
    resourceKind: 'catalog.product',
    resourceId: 'prod-1',
    parentResourceKind: null,
    parentResourceId: null,
    undoToken: null,
    createdAt: '2026-10-01T10:00:00.000Z',
    updatedAt: '2026-10-01T10:00:00.000Z',
    snapshotBefore: null,
    snapshotAfter: null,
    changes: null,
    context: null,
    ...overrides,
  }
}

describe('getVersionHistoryActionLabel', () => {
  const t = createTranslator({
    'workflows.tasks.complete': 'Zakończ zadanie',
    'catalog.audit.products.update': 'Zaktualizuj produkt',
    'catalog.audit.optionSchemas.create': 'Utwórz schemat opcji',
    'catalog.audit.optionSchemas---.create': 'Utwórz schemat z sufiksem',
    'audit_logs.version_history.action.undo': 'Cofnij {action}',
    'audit_logs.version_history.action.redo': 'Ponów {action}',
  })

  it('resolves key-valued actionLabel through the active translator', () => {
    const entry = makeEntry({
      commandId: 'workflows.tasks.complete',
      actionLabel: 'workflows.tasks.complete',
    })
    expect(getVersionHistoryActionLabel(entry, t)).toBe('Zakończ zadanie')
  })

  it('resolves key-valued actionLabel before wrapping with undo/redo prefix', () => {
    const undoEntry = makeEntry({
      commandId: 'workflows.tasks.complete',
      actionLabel: 'workflows.tasks.complete',
      context: { historyAction: 'undo' },
    })
    expect(getVersionHistoryActionLabel(undoEntry, t)).toBe('Cofnij zakończ zadanie')
  })

  it('derives audit translation key from commandId when actionLabel is null or equals commandId', () => {
    expect(getVersionHistoryActionLabel(makeEntry({ actionLabel: null }), t))
      .toBe('Zaktualizuj produkt')
    expect(getVersionHistoryActionLabel(makeEntry({ actionLabel: 'catalog.products.update' }), t))
      .toBe('Zaktualizuj produkt')
  })

  it('normalizes hyphen/underscore command segments and handles trailing separator runs linearly', () => {
    expect(getVersionHistoryActionLabel(makeEntry({ commandId: 'catalog.option-schemas.create', actionLabel: null }), t))
      .toBe('Utwórz schemat opcji')
    expect(getVersionHistoryActionLabel(makeEntry({ commandId: 'catalog.option__--schemas.create', actionLabel: null }), t))
      .toBe('Utwórz schemat opcji')
    expect(getVersionHistoryActionLabel(makeEntry({ commandId: 'catalog.option-schemas---.create', actionLabel: null }), t))
      .toBe('Utwórz schemat z sufiksem')
    const longTrailing = `catalog.unknown${'-'.repeat(20_000)}.create`
    expect(getVersionHistoryActionLabel(makeEntry({ commandId: longTrailing, actionLabel: null }), t))
      .toBe(longTrailing)
  })

  it('preserves already-localized actionLabel strings unchanged', () => {
    expect(getVersionHistoryActionLabel(makeEntry({ actionLabel: 'Zaktualizuj produkt' }), t))
      .toBe('Zaktualizuj produkt')
  })
})
