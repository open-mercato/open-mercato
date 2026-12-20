/**
 * @jest-environment jsdom
 */
import '@testing-library/jest-dom'
import * as React from 'react'
import { cleanup, fireEvent, screen } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { createTranslator } from '@open-mercato/shared/lib/i18n/translate'
import { formatDisplayDateTime } from '@open-mercato/ui/primitives/date-format'
import { VersionHistoryPanel } from '../VersionHistoryPanel'
import type { VersionHistoryEntry } from '../types'

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCallOrThrow: jest.fn(),
}))

describe('VersionHistoryPanel & VersionHistoryDetail locale formatting (#11909)', () => {
  afterEach(() => cleanup())

  it('formats timestamps with the active viewer locale in both list and detail views and resolves key-based action labels', () => {
    const createdAt = '2026-10-01T14:35:00.000Z'
    const entry: VersionHistoryEntry = {
      id: 'log-locale-1',
      commandId: 'workflows.tasks.complete',
      actionLabel: 'workflows.tasks.complete',
      executionState: 'done',
      actorUserId: 'user-1',
      actorUserName: 'admin@acme.com',
      resourceKind: 'workflows.task',
      resourceId: 'task-1',
      parentResourceKind: null,
      parentResourceId: null,
      undoToken: null,
      createdAt,
      updatedAt: createdAt,
      snapshotBefore: null,
      snapshotAfter: null,
      changes: null,
      context: null,
    }

    const dict = {
      'workflows.tasks.complete': 'Zakończ zadanie',
      'audit_logs.version_history.title': 'Historia wersji',
      'audit_logs.version_history.detail.title': 'Szczegóły zmiany',
      'audit_logs.version_history.detail.action': 'Akcja',
      'audit_logs.version_history.detail.date': 'Data',
      'audit_logs.version_history.detail.actor': 'Użytkownik',
      'audit_logs.version_history.detail.status': 'Status',
      'audit_logs.version_history.status.done': 'Wykonano',
      'audit_logs.actions.details.changed_fields': 'Zmienione pola',
      'audit_logs.actions.details.no_changes': 'Brak zmian',
      'audit_logs.common.none': '—',
    }
    const t = createTranslator(dict)

    renderWithProviders(
      <VersionHistoryPanel
        open
        onOpenChange={() => undefined}
        entries={[entry]}
        isLoading={false}
        error={null}
        hasMore={false}
        onLoadMore={() => undefined}
        t={t}
        canUndoRedo={false}
        autoCheckAcl={false}
      />,
      { locale: 'pl', dict },
    )

    const expectedPlDate = formatDisplayDateTime(createdAt, 'pl')!
    expect(screen.getByText('Zakończ zadanie')).toBeInTheDocument()
    expect(screen.getByText(expectedPlDate)).toBeInTheDocument()

    // Open detail view and verify both translated action label and locale-formatted date
    fireEvent.click(screen.getByText('Zakończ zadanie').closest('button')!)
    expect(screen.getByText('Zakończ zadanie')).toBeInTheDocument()
    expect(screen.getByText(expectedPlDate)).toBeInTheDocument()
  })
})
