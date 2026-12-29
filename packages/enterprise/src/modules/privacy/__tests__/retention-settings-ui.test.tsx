/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import type { CrudFormProps } from '@open-mercato/ui/backend/CrudForm'
import {
  PrivacyRetentionSettingsClient,
  toRetentionFieldId,
} from '../backend/components/PrivacyRetentionSettingsClient'

jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useT: () => (_key: string, fallback?: string, params?: Record<string, string | number>) => {
    let text = _key === 'archive.privacy.classes.case_files' ? 'Archived case files' : fallback ?? _key
    if (params) {
      for (const [k, v] of Object.entries(params)) {
        text = text.replaceAll(`{${k}}`, String(v))
      }
    }
    return text
  },
}))

const flashMock = jest.fn()
jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({
  flash: (...args: unknown[]) => flashMock(...args),
}))

const apiCallMock = jest.fn()
jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (...args: unknown[]) => apiCallMock(...args),
}))

let capturedCrudFormProps: CrudFormProps<Record<string, unknown>> | null = null
jest.mock('@open-mercato/ui/backend/CrudForm', () => ({
  CrudForm: (props: CrudFormProps<Record<string, unknown>>) => {
    capturedCrudFormProps = props
    return React.createElement(
      'div',
      { 'data-testid': 'mock-crud-form', 'data-lock': props.optimisticLockUpdatedAt ?? '' },
      props.fields.map((field) =>
        React.createElement('div', { key: field.id, 'data-field-id': field.id }, field.label),
      ),
    )
  },
}))

const sampleSnapshot = {
  classes: [
    {
      classId: 'archive.case_files',
      settingKey: 'archive.retention.caseFileDays',
      days: null,
      moduleId: 'archive',
      labelKey: 'archive.privacy.classes.case_files',
      minDays: 183,
      recommendedDays: 365,
      installationDefaultDays: null,
    },
    {
      classId: 'sales.documents',
      settingKey: 'sales.retention.commercialRecordsDays',
      days: 180,
      moduleId: 'sales',
      labelKey: null,
      minDays: 1,
      recommendedDays: null,
      installationDefaultDays: null,
    },
  ],
  updatedAt: null,
}

describe('PrivacyRetentionSettingsClient', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    capturedCrudFormProps = null
  })

  it('passes version zero to CrudForm before first save, validates 183-day floor, and updates lock token after save', async () => {
    render(
      <PrivacyRetentionSettingsClient
        initialSettings={sampleSnapshot}
        initialAuthorized
        tenantId="00000000-0000-4000-8000-000000000001"
      />,
    )

    expect(screen.getByTestId('mock-crud-form').getAttribute('data-lock')).toBe(
      OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION,
    )
    expect(capturedCrudFormProps?.requestLocalMutations).toBe(true)

    const archiveFieldId = toRetentionFieldId('archive.retention.caseFileDays')
    const salesFieldId = toRetentionFieldId('sales.retention.commercialRecordsDays')

    expect(screen.getByText('Archived case files (days)')).toBeTruthy()
    expect(screen.getByText('Documents (days)')).toBeTruthy()
    expect(capturedCrudFormProps?.fields.find((field) => field.id === archiveFieldId)?.description)
      .toContain('Minimum 183 days when enabled. Leave empty to keep records. Recommended: 365 days.')

    // Client-side 183-day floor validation
    const writeMock = jest.fn()
    await expect(
      capturedCrudFormProps!.onSubmit!(
        { [archiveFieldId]: 182, [salesFieldId]: 180 },
        {
          mutation: { write: writeMock, request: jest.fn() },
        },
      ),
    ).rejects.toMatchObject({
      fieldErrors: {
        [archiveFieldId]: expect.stringContaining('183'),
      },
    })
    expect(writeMock).not.toHaveBeenCalled()

    // Valid save updates optimisticLockUpdatedAt for subsequent saves
    writeMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      result: {
        classes: [
          { ...sampleSnapshot.classes[0], days: 365 },
          { ...sampleSnapshot.classes[1], days: null },
        ],
        updatedAt: '2026-12-14T16:10:00.000Z',
      },
    })

    await act(async () => {
      await capturedCrudFormProps!.onSubmit!(
        { [archiveFieldId]: '365', [salesFieldId]: '' },
        {
          mutation: { write: writeMock, request: jest.fn() },
        },
      )
    })

    expect(writeMock).toHaveBeenCalledWith(
      '/api/privacy/settings',
      {
        days: {
          'archive.retention.caseFileDays': 365,
          'sales.retention.commercialRecordsDays': null,
        },
      },
      { method: 'PUT' },
      expect.anything(),
    )
    expect(flashMock).toHaveBeenCalledWith('Retention settings saved.', 'success')
    await waitFor(() =>
      expect(screen.getByTestId('mock-crud-form').getAttribute('data-lock')).toBe('2026-12-14T16:10:00.000Z'),
    )
  })

  it('renders scope warning when not authorized and empty state when no classes are registered', () => {
    const first = render(
      <PrivacyRetentionSettingsClient
        initialSettings={null}
        initialAuthorized={false}
        initialErrorCode="scope_forbidden"
      />,
    )
    expect(screen.getByTestId('privacy-retention-unauthorized')).toBeTruthy()
    expect(screen.queryByTestId('mock-crud-form')).toBeNull()
    first.unmount()

    render(
      <PrivacyRetentionSettingsClient
        initialSettings={{ classes: [], updatedAt: null }}
        initialAuthorized
        tenantId="00000000-0000-4000-8000-000000000001"
      />,
    )
    expect(screen.getByText('No retention classes registered')).toBeTruthy()
    expect(screen.queryByTestId('mock-crud-form')).toBeNull()
  })

  it('reloads settings when Refresh is clicked', async () => {
    apiCallMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      result: {
        ...sampleSnapshot,
        updatedAt: '2026-12-14T16:20:00.000Z',
      },
    })
    render(
      <PrivacyRetentionSettingsClient
        initialSettings={sampleSnapshot}
        initialAuthorized
        tenantId="00000000-0000-4000-8000-000000000001"
      />,
    )

    fireEvent.click(screen.getByTestId('privacy-retention-refresh-btn'))
    await waitFor(() =>
      expect(screen.getByTestId('mock-crud-form').getAttribute('data-lock')).toBe('2026-12-14T16:20:00.000Z'),
    )
  })

  it('renders inherited placeholder/hint when installationDefaultDays > 0, allows 0 opt-off, rejects 1..minDays-1, and keeps legacy copy when null', async () => {
    const inheritedSnapshot = {
      classes: [
        {
          classId: 'audit_logs.action_logs',
          settingKey: 'audit_logs.retention.actionLogDays',
          days: null,
          moduleId: 'audit_logs',
          labelKey: 'audit_logs.privacy.classes.action_logs',
          minDays: 90,
          recommendedDays: 365,
          installationDefaultDays: 365,
        },
        {
          classId: 'sales.documents',
          settingKey: 'sales.retention.commercialRecordsDays',
          days: null,
          moduleId: 'sales',
          labelKey: null,
          minDays: 1,
          recommendedDays: null,
          installationDefaultDays: null,
        },
      ],
      updatedAt: null,
    }

    render(
      <PrivacyRetentionSettingsClient
        initialSettings={inheritedSnapshot}
        initialAuthorized
        tenantId="00000000-0000-4000-8000-000000000001"
      />,
    )

    const actionFieldId = toRetentionFieldId('audit_logs.retention.actionLogDays')
    const salesFieldId = toRetentionFieldId('sales.retention.commercialRecordsDays')
    const actionField = capturedCrudFormProps?.fields.find((field) => field.id === actionFieldId)
    const salesField = capturedCrudFormProps?.fields.find((field) => field.id === salesFieldId)

    expect(actionField?.placeholder).toBe('Inherited from installation default (365 days)')
    expect(actionField?.description).toContain(
      'Leave empty to inherit installation default (365 days), enter 0 to keep records indefinitely for this tenant, or enter at least 90 days.',
    )
    expect(salesField?.placeholder).toBe('Unset (keep records)')
    expect(salesField?.description).toContain('Leave empty to keep records indefinitely.')
    expect(
      screen.getByText('Classes left unset keep records unless an installation default applies. Enter 0 to opt out a tenant from an installation default.'),
    ).toBeTruthy()

    const writeMock = jest.fn()

    // 1..89 still rejected client-side
    await expect(
      capturedCrudFormProps!.onSubmit!(
        { [actionFieldId]: '89', [salesFieldId]: '' },
        { mutation: { write: writeMock, request: jest.fn() } },
      ),
    ).rejects.toMatchObject({
      fieldErrors: {
        [actionFieldId]: expect.stringContaining('90'),
      },
    })
    expect(writeMock).not.toHaveBeenCalled()

    // 0 (explicit per-tenant opt-off) is accepted and submitted as 0
    writeMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      result: {
        classes: [
          { ...inheritedSnapshot.classes[0], days: 0 },
          { ...inheritedSnapshot.classes[1], days: null },
        ],
        updatedAt: '2026-12-25T10:00:00.000Z',
      },
    })

    await act(async () => {
      await capturedCrudFormProps!.onSubmit!(
        { [actionFieldId]: '0', [salesFieldId]: '' },
        { mutation: { write: writeMock, request: jest.fn() } },
      )
    })

    expect(writeMock).toHaveBeenCalledWith(
      '/api/privacy/settings',
      {
        days: {
          'audit_logs.retention.actionLogDays': 0,
          'sales.retention.commercialRecordsDays': null,
        },
      },
      { method: 'PUT' },
      expect.anything(),
    )
    expect(capturedCrudFormProps?.initialValues?.[actionFieldId]).toBe(0)
  })
})
