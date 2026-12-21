/**
 * @jest-environment jsdom
 */

import '@testing-library/jest-dom'
import * as React from 'react'
import { cleanup, screen, within } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { formatDisplayDateTime } from '@open-mercato/ui/primitives/date-format'
import { ActionLogDetailsDialog } from '../ActionLogDetailsDialog'
import type { ActionLogItem } from '../AuditLogsActions'
import polish from '../../i18n/pl.json'

describe('ActionLogDetailsDialog localization (#11909)', () => {
  afterEach(() => cleanup())

  it('resolves key-valued actionLabel in the heading and action field and formats createdAt with the active locale', async () => {
    const createdAt = '2026-10-01T14:35:00.000Z'
    const item: ActionLogItem = {
      id: 'log-1',
      commandId: 'workflows.tasks.complete',
      actionLabel: 'workflows.tasks.complete',
      executionState: 'done',
      actorUserId: 'user-1',
      actorUserName: 'Admin',
      tenantId: 'tenant-1',
      tenantName: 'Tenant',
      organizationId: 'org-1',
      organizationName: 'Org',
      resourceKind: 'workflows.task',
      resourceId: 'task-1',
      undoToken: null,
      createdAt,
      updatedAt: createdAt,
    }

    renderWithProviders(
      <ActionLogDetailsDialog item={item} onClose={jest.fn()} />,
      {
        locale: 'pl',
        dict: {
          ...polish,
          'workflows.tasks.complete': 'Zakończ zadanie',
        },
      },
    )

    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByRole('heading', { name: 'Zakończ zadanie' })).toBeInTheDocument()
    expect(within(dialog).getAllByText('Zakończ zadanie')).toHaveLength(2)
    expect(within(dialog).getByText(formatDisplayDateTime(createdAt, 'pl')!)).toBeInTheDocument()
  })
})
