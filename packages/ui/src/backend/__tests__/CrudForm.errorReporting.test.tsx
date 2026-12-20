/** @jest-environment jsdom */
jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: () => {} }),
  usePathname: () => '/',
  useSearchParams: () => new URLSearchParams(),
}))
jest.mock('remark-gfm', () => ({ __esModule: true, default: {} }))
jest.mock('../injection/InjectionSpot', () => ({
  __esModule: true,
  InjectionSpot: () => null,
  useInjectionWidgets: () => ({ widgets: [], loading: false, error: null }),
  useInjectionSpotEvents: () => ({ triggerEvent: async () => ({ ok: true }) }),
}))
jest.mock('../injection/useInjectionDataWidgets', () => ({
  __esModule: true,
  useInjectionDataWidgets: () => ({ widgets: [], isLoading: false, error: null }),
}))

import * as React from 'react'
import { act, fireEvent, waitFor } from '@testing-library/react'
import {
  getTelemetryRuntime,
  registerTelemetryErrorReporter,
} from '@open-mercato/shared/lib/telemetry/runtime'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { CrudForm } from '../CrudForm'

describe('CrudForm error reporting in the browser', () => {
  it('reaches the browser error reporter when no telemetry runtime is registered', async () => {
    const reportError = jest.fn()
    const disposeErrorReporter = registerTelemetryErrorReporter(reportError)
    const failure = new Error('[internal] success handler failed')

    try {
      const { container } = renderWithProviders(
        <CrudForm
          fields={[{ id: 'name', label: 'Name', type: 'text' }]}
          initialValues={{ name: 'alpha' }}
          onSubmit={() => undefined}
          onSubmitSuccess={() => { throw failure }}
        />,
      )

      await act(async () => { fireEvent.submit(container.querySelector('form')!) })

      expect(getTelemetryRuntime()).toBeUndefined()
      await waitFor(() => expect(reportError).toHaveBeenCalledWith(failure, {
        module: 'ui',
        code: 'ui.form_submit_success_failed',
      }))
    } finally {
      disposeErrorReporter()
    }
  })
})
