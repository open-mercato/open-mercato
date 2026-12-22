/**
 * @jest-environment jsdom
 */

import * as React from 'react'
import { screen, waitFor } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { DetailReadOnly } from '../DetailReadOnly'
import { ActivitiesSection, type ActivitiesDataAdapter, type ActivitySummary } from '../ActivitiesSection'

jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({
  flash: jest.fn(),
}))

const sampleActivity: ActivitySummary = {
  id: 'act-1',
  activityType: 'call',
  subject: 'Discovery call',
  body: 'Discussed requirements',
  occurredAt: '2026-12-20T10:00:00.000Z',
  createdAt: '2026-12-20T10:00:00.000Z',
}

function createAdapter(): ActivitiesDataAdapter {
  return {
    list: jest.fn(async () => [sampleActivity]),
    create: jest.fn(async () => {}),
    update: jest.fn(async () => {}),
    delete: jest.fn(async () => {}),
  }
}

describe('Shared detail sections — DetailReadOnly rollout', () => {
  it('characterizes current unguarded ActivitiesSection behavior inside DetailReadOnly', async () => {
    const onActionChange = jest.fn()
    renderWithProviders(
      <DetailReadOnly readOnly>
        <ActivitiesSection
          entityId="ent-1"
          addActionLabel="Log activity"
          emptyState={{ title: 'No activities', actionLabel: 'Log activity' }}
          onActionChange={onActionChange}
          dataAdapter={createAdapter()}
          activityTypeLabels={{
            placeholder: 'Select type',
            addLabel: 'Add type',
            addPrompt: 'Add',
            dialogTitle: 'Add type',
            valueLabel: 'Value',
            valuePlaceholder: 'Value',
            labelLabel: 'Label',
            labelPlaceholder: 'Label',
            emptyError: 'Required',
            cancelLabel: 'Cancel',
            saveLabel: 'Save',
            errorLoad: 'Error',
            errorSave: 'Error',
            loadingLabel: 'Loading',
            manageTitle: 'Manage',
          }}
          loadActivityOptions={jest.fn(async () => [])}
        />
      </DetailReadOnly>,
      { dict: {} },
    )

    expect(await screen.findByText('Discovery call')).toBeInTheDocument()
    await waitFor(() => {
      expect(onActionChange).toHaveBeenCalledWith(expect.objectContaining({ onClick: expect.any(Function) }))
    })
  })
})
