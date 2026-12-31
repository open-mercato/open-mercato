/** @jest-environment jsdom */
import * as React from 'react'
import { fireEvent, screen, waitFor } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import {
  alertMeasureVariables,
  localizeReportNotificationBody,
  localizeReportNotificationVariables,
} from '../lib/notification-copy'
import { resolvePrimaryTarget } from '../widgets/notifications/ReportNotificationCard'
import { ReportExecutionReadyRenderer } from '../widgets/notifications/ReportExecutionReadyRenderer'
import { ReportScheduleFailedRenderer } from '../widgets/notifications/ReportScheduleFailedRenderer'
import { ReportAlertTriggeredRenderer } from '../widgets/notifications/ReportAlertTriggeredRenderer'

const push = jest.fn()
jest.mock('next/navigation', () => ({ useRouter: () => ({ push }) }))

const en: Record<string, string> = {
  'reports.detail.result.measureLabel': '{aggregation} · {field}',
  'reports.detail.aggregation.sum': 'SUM',
  'customers.deals.fields.value': 'Value',
  'reports.notifications.schedule_failed.body': '{scheduleName} failed 3 times in a row and was disabled ({reason}).',
  'reports.notifications.schedule_failed.reasons.report_access_denied': 'the owner can no longer run the report',
  'reports.notifications.alert_triggered.body': '{scheduleName}: {measure} is {value} ({reportName}).',
}
const pl: Record<string, string> = {
  'reports.detail.result.measureLabel': '{aggregation} · {field}',
  'reports.detail.aggregation.sum': 'SUMA',
  'customers.deals.fields.value': 'Wartość',
  'reports.notifications.schedule_failed.body': '{scheduleName} zakończył się błędem 3 razy z rzędu i został wyłączony ({reason}).',
  'reports.notifications.schedule_failed.reasons.report_access_denied': 'właściciel nie może już uruchomić raportu',
  'reports.notifications.alert_triggered.body': '{scheduleName}: {measure} wynosi {value} ({reportName}).',
}
const translator = (dict: Record<string, string>) => (key: string, fallback: string, params?: Record<string, string>) =>
  (dict[key] ?? fallback).replace(/\{(\w+)\}/g, (match, name: string) => params?.[name] ?? match)

const failed = {
  id: 'n1',
  type: 'reports.schedule_failed',
  title: 'Harmonogram wyłączony',
  bodyKey: 'reports.notifications.schedule_failed.body',
  body: 'Daily zakończył się błędem 3 razy z rzędu i został wyłączony (the owner can no longer run the report).',
  bodyVariables: { scheduleName: 'Daily', reason: 'the owner can no longer run the report', reasonCode: 'report_access_denied' },
  severity: 'warning',
  status: 'unread',
  linkHref: '/backend/reports/schedules',
  createdAt: new Date().toISOString(),
}

describe('alert measure variables (worker)', () => {
  it('names an unnamed measure like the report page and keeps the codes to rebuild it', () => {
    const vars = alertMeasureVariables({ alias: 'sum_value_amount', aggregation: 'sum', field: 'value_amount' }, 'customers.deals.fields.value', translator(en))
    expect(vars).toEqual({ measure: 'SUM · Value', measureAggregation: 'sum', measureField: 'value_amount', measureLabelKey: 'customers.deals.fields.value' })
  })

  it('keeps an author alias or a formula alias as is, without codes', () => {
    expect(alertMeasureVariables({ alias: 'pipeline', aggregation: 'sum', field: 'value_amount', customAlias: true }, 'x', translator(en))).toEqual({ measure: 'pipeline' })
    expect(alertMeasureVariables({ alias: 'margin' }, null, translator(en))).toEqual({ measure: 'margin' })
  })
})

describe('notification copy in the reader locale', () => {
  it('translates the failure reason from its code and keeps the stored text without one', () => {
    expect(localizeReportNotificationVariables('reports.schedule_failed', failed.bodyVariables, translator(pl)).reason).toBe('właściciel nie może już uruchomić raportu')
    expect(localizeReportNotificationVariables('reports.snapshot_failed', { reason: 'stored', reasonCode: 'unknown_code' }, translator(pl)).reason).toBe('stored')
    expect(localizeReportNotificationVariables('reports.schedule_failed', { reason: 'legacy text' }, translator(pl)).reason).toBe('legacy text')
  })

  it('rebuilds the alert measure label in the reader locale', () => {
    const body = localizeReportNotificationBody(
      {
        type: 'reports.alert_triggered',
        bodyKey: 'reports.notifications.alert_triggered.body',
        body: 'x',
        bodyVariables: { scheduleName: 'A', reportName: 'Deals', value: '1,274.5', measure: 'SUM · Value', measureAggregation: 'sum', measureField: 'value_amount', measureLabelKey: 'customers.deals.fields.value' },
      },
      translator(pl),
    )
    expect(body).toBe('A: SUMA · Wartość wynosi 1,274.5 (Deals).')
  })

  it('renders "Schedule disabled" fully in Polish', () => {
    renderWithProviders(
      <ReportScheduleFailedRenderer notification={failed} onAction={jest.fn()} onDismiss={jest.fn()} actions={[]} />,
      { locale: 'pl', dict: pl },
    )
    expect(screen.getByText('Daily zakończył się błędem 3 razy z rzędu i został wyłączony (właściciel nie może już uruchomić raportu).')).toBeTruthy()
  })
})

describe('primary click of a reports notification', () => {
  beforeEach(() => push.mockClear())

  it('targets the linkHref only when it differs from a navigating action', () => {
    expect(resolvePrimaryTarget('/backend/reports/r1?execution=e1', { id: 'view', href: '/backend/reports/r1' })).toBe('/backend/reports/r1?execution=e1')
    expect(resolvePrimaryTarget('/backend/reports/r1', { id: 'view', href: '/backend/reports/r1' })).toBeNull()
    expect(resolvePrimaryTarget('/api/reports/executions/e1/download', { id: 'download', href: '/api/x' })).toBeNull()
    expect(resolvePrimaryTarget('/backend/reports/{sourceEntityId}', { id: 'view', href: '/backend/reports/r1' })).toBeNull()
    expect(resolvePrimaryTarget(null, { id: 'view', href: '/backend/reports/r1' })).toBeNull()
  })

  it('"Report ready" marks the notification through its action and opens the run result', async () => {
    const onAction = jest.fn().mockResolvedValue(undefined)
    renderWithProviders(
      <ReportExecutionReadyRenderer
        notification={{ ...failed, type: 'reports.execution_ready', title: 'Report ready', body: 'Deals finished executing.', bodyKey: null, bodyVariables: {}, linkHref: '/backend/reports/r1?execution=e1' }}
        onAction={onAction}
        onDismiss={jest.fn()}
        actions={[{ id: 'view', labelKey: 'View report', href: '/backend/reports/r1' }]}
      />,
    )
    fireEvent.click(screen.getByText('Report ready'))
    await waitFor(() => expect(push).toHaveBeenCalledWith('/backend/reports/r1?execution=e1'))
    expect(onAction).toHaveBeenCalledWith('view')
  })

  it('an alert whose action already opens its link navigates once, through the action', async () => {
    const onAction = jest.fn().mockResolvedValue(undefined)
    renderWithProviders(
      <ReportAlertTriggeredRenderer
        notification={{ ...failed, type: 'reports.alert_triggered', title: 'Report alert', bodyKey: null, body: 'A: SUM · Value is 5 (Deals).', bodyVariables: {}, linkHref: '/backend/reports/r1' }}
        onAction={onAction}
        onDismiss={jest.fn()}
        actions={[{ id: 'view', labelKey: 'View report', href: '/backend/reports/r1' }]}
      />,
    )
    fireEvent.click(screen.getByText('View report').closest('button')!)
    await waitFor(() => expect(onAction).toHaveBeenCalledWith('view'))
    expect(push).not.toHaveBeenCalled()
  })
})

describe('notify: a specific link reaches the generic action', () => {
  const { withSpecificActionLink } = jest.requireActual('../lib/notify') as typeof import('../lib/notify')
  const { notificationTypes } = jest.requireActual('../notifications') as typeof import('../notifications')
  const type = (id: string) => notificationTypes.find((entry) => entry.type === id)!

  it('"Report ready" view action opens the run result', () => {
    const typeDef = withSpecificActionLink(type('reports.execution_ready'), '/backend/reports/r1?execution=e1')
    expect(typeDef.actions.find((action) => action.id === 'view')?.href).toBe('/backend/reports/r1?execution=e1')
  })

  it('leaves types without a specific link or with their own action targets alone', () => {
    expect(withSpecificActionLink(type('reports.alert_triggered'), undefined)).toBe(type('reports.alert_triggered'))
    const exportReady = withSpecificActionLink(type('reports.export_ready'), '/api/reports/executions/e1/download')
    expect(exportReady.actions[0].href).toBe('/api/reports/executions/{sourceEntityId}/download')
  })
})
