/** @jest-environment jsdom */

import * as React from 'react'
import { renderHook, waitFor } from '@testing-library/react'
import { I18nProvider } from '@open-mercato/shared/lib/i18n/context'
const mockReportTelemetryError = jest.fn()
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { EmbeddedForm } from '../ui/public/EmbeddedForm'
import type { FormRunnerProps } from '../ui/public/FormRunner'
import { PublicFormRunnerPage } from '../ui/public/PublicFormRunnerPage'
import { resolveRunnerLocale, type PublicFormContext, type RuntimeClient } from '../ui/public/state/runtime-client'
import { useFormRunner } from '../ui/public/state/useFormRunner'
import invitationPageMeta from '../frontend/i/[token]/page.meta'
import openLinkPageMeta from '../frontend/f/[slug]/page.meta'
import enDict from '../i18n/en.json'
import plDict from '../i18n/pl.json'

const refresh = jest.fn()
const formRunnerProps: FormRunnerProps[] = []

jest.mock('next/navigation', () => ({ useRouter: () => ({ refresh, push: jest.fn(), replace: jest.fn() }) }))
jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({ apiCall: jest.fn() }))
jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({ getTelemetryRuntime: () => ({ reportError: mockReportTelemetryError }) }))
jest.mock('@open-mercato/ui/portal/hooks/usePortalAppEvent', () => ({ usePortalAppEvent: jest.fn() }))
jest.mock('../ui/public/state/useAutosave', () => ({ useAutosave: jest.fn(), mergeOnConflict: jest.fn() }))
jest.mock('../ui/public/FormRunner', () => ({
  FormRunner: (props: FormRunnerProps) => {
    formRunnerProps.push(props)
    return <div data-testid="form-runner" />
  },
}))

const mockedApiCall = jest.mocked(apiCall)

function invitationContext(invitationLocale: string | null): PublicFormContext {
  return {
    distribution_id: 'distribution',
    form: { key: 'survey', name: 'Ankieta satysfakcji', defaultLocale: 'en', supportedLocales: ['en', 'pl'] },
    schema: { properties: {} },
    ui_schema: {},
    fieldIndex: {},
    requires_customer_auth: false,
    default_locale: 'en',
    invitation: { id: 'invitation', status: 'opened', locale: invitationLocale },
  }
}

const startedResponse = {
  submission: { id: 'submission', subjectId: 'invitation' },
  revision: { id: 'revision' },
  decoded_data: {},
  access_token: 'access',
  expires_at: '2099-01-01T00:00:00.000Z',
}

function mockPublicApi(context: PublicFormContext) {
  mockedApiCall.mockImplementation(async (input) => {
    const url = String(input)
    if (url.startsWith('/api/forms/public/invitations/') || url.startsWith('/api/forms/public/distributions/')) {
      return { ok: true, status: 200, result: context, response: new Response() } as never
    }
    if (url === '/api/forms/public/start') {
      return { ok: true, status: 200, result: startedResponse, response: new Response() } as never
    }
    if (url === '/api/auth/locale') {
      return { ok: true, status: 200, result: { ok: true }, response: new Response() } as never
    }
    return { ok: false, status: 404, result: null, response: new Response() } as never
  })
}

function startCallBody(): Record<string, unknown> {
  const call = mockedApiCall.mock.calls.find(([url]) => url === '/api/forms/public/start')
  expect(call).toBeDefined()
  return JSON.parse(String(call![1]!.body)) as Record<string, unknown>
}

function localeCalls() {
  return mockedApiCall.mock.calls.filter(([url]) => url === '/api/auth/locale')
}

function clearLocaleCookie() {
  document.cookie = 'locale=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/'
}

beforeEach(() => {
  mockedApiCall.mockReset()
  jest.mocked(mockReportTelemetryError).mockReset()
  refresh.mockReset()
  formRunnerProps.length = 0
  clearLocaleCookie()
  document.title = 'Form'
})

describe('resolveRunnerLocale', () => {
  it('matches the exact tag, then the base language, else nothing', () => {
    expect(resolveRunnerLocale('pl', ['en', 'pl'])).toBe('pl')
    expect(resolveRunnerLocale('pl-PL', ['en', 'pl'])).toBe('pl')
    expect(resolveRunnerLocale('PL_pl', ['en', 'pl'])).toBe('pl')
    expect(resolveRunnerLocale('  PL  ', ['en', 'pl'])).toBe('pl')
    expect(resolveRunnerLocale('de', ['en', 'pl'])).toBeNull()
    expect(resolveRunnerLocale(null, ['en', 'pl'])).toBeNull()
    expect(resolveRunnerLocale('pl', [])).toBeNull()
  })
})

describe('EmbeddedForm personal invitation locale (#12044)', () => {
  it('starts the submission and opens the runner in the invitation locale', async () => {
    mockPublicApi(invitationContext('pl'))
    renderWithProviders(<EmbeddedForm source={{ kind: 'invitation', token: 'token' }} />)

    await waitFor(() => expect(formRunnerProps.length).toBeGreaterThan(0))
    expect(startCallBody().locale).toBe('pl')
    expect(formRunnerProps.at(-1)?.initialLocale).toBe('pl')
  })

  it('falls back to the distribution default when the form does not support the invitation locale', async () => {
    mockPublicApi(invitationContext('de'))
    renderWithProviders(<EmbeddedForm source={{ kind: 'invitation', token: 'token' }} />)

    await waitFor(() => expect(formRunnerProps.length).toBeGreaterThan(0))
    expect(startCallBody().locale).toBe('en')
    expect(formRunnerProps.at(-1)?.initialLocale).toBeNull()
  })
})

describe('useFormRunner initial locale (#12044)', () => {
  function runtimeClient(): jest.Mocked<RuntimeClient> {
    return {
      loadActiveSchema: jest.fn().mockResolvedValue({
        form: { id: 'form', key: 'survey', name: 'Survey', defaultLocale: 'en', supportedLocales: ['en', 'pl'] },
        formVersion: { id: 'version', versionNumber: 1, schemaHash: 'hash', registryVersion: '1', roles: [] },
        schema: { properties: {} }, uiSchema: {}, fieldIndex: {}, callerRoles: [],
      }),
      loadResumeCandidates: jest.fn().mockResolvedValue([]),
      loadSubmissionDetail: jest.fn(),
      startSubmission: jest.fn().mockResolvedValue({
        submission: { id: 'submission' }, revision: { id: 'revision' }, decodedData: {}, actors: [],
      }),
      save: jest.fn(), submit: jest.fn(), uploadAttachment: jest.fn(),
      attachmentDownloadUrl: jest.fn(), downloadPdf: jest.fn(),
    } as unknown as jest.Mocked<RuntimeClient>
  }

  function renderRunner(initialLocale?: string | null, i18nLocale: 'en' | 'pl' = 'en') {
    const client = runtimeClient()
    const dict = i18nLocale === 'pl' ? plDict : enDict
    return renderHook(() => useFormRunner({
      formKey: 'survey', subjectType: 'forms_invitation', subjectId: 'invitation', client, initialLocale,
    }), {
      wrapper: ({ children }) => <I18nProvider locale={i18nLocale} dict={dict}>{children}</I18nProvider>,
    })
  }

  it('renders field content and synthetic default section title in a supported initial locale', async () => {
    const { result } = renderRunner('pl', 'pl')
    await waitFor(() => expect(result.current.stage).toBe('ready'))
    expect(result.current.locale).toBe('pl')
    expect(result.current.sections[0]?.title).toEqual({ pl: plDict['forms.runner.title'] })
  })

  it('keeps the form default locale without an initial locale', async () => {
    const { result } = renderRunner(undefined)
    await waitFor(() => expect(result.current.stage).toBe('ready'))
    expect(result.current.locale).toBe('en')
  })
})

describe('PublicFormRunnerPage (#12044)', () => {
  const supportedLocales = ['en', 'pl', 'de', 'es', 'ko']

  it('names the tab after the form and switches the app language to the invitation locale', async () => {
    mockPublicApi(invitationContext('pl'))
    renderWithProviders(<PublicFormRunnerPage mode="personal" token="token" />, { supportedLocales })

    await waitFor(() => expect(document.title).toBe('Ankieta satysfakcji'))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(localeCalls()).toHaveLength(1)
    expect(JSON.parse(String(localeCalls()[0][1]!.body))).toEqual({ locale: 'pl' })
  })

  it('keeps a language the visitor already chose', async () => {
    document.cookie = 'locale=en; path=/'
    mockPublicApi(invitationContext('pl'))
    renderWithProviders(<PublicFormRunnerPage mode="personal" token="token" />, { supportedLocales })

    await waitFor(() => expect(formRunnerProps.length).toBeGreaterThan(0))
    expect(localeCalls()).toHaveLength(0)
    expect(refresh).not.toHaveBeenCalled()
  })

  it('does nothing when the app already renders the invitation locale', async () => {
    mockPublicApi(invitationContext('pl'))
    renderWithProviders(<PublicFormRunnerPage mode="personal" token="token" />, { locale: 'pl', supportedLocales })

    await waitFor(() => expect(formRunnerProps.length).toBeGreaterThan(0))
    expect(localeCalls()).toHaveLength(0)
  })

  it('never changes the app language for an open link', async () => {
    mockPublicApi(invitationContext('pl'))
    renderWithProviders(<PublicFormRunnerPage mode="open" slug="open-link" />, { supportedLocales })

    await waitFor(() => expect(document.title).toBe('Ankieta satysfakcji'))
    expect(localeCalls()).toHaveLength(0)
  })

  it('does not switch app language when the form does not support the invitation locale', async () => {
    mockPublicApi(invitationContext('de'))
    renderWithProviders(<PublicFormRunnerPage mode="personal" token="token" />, { supportedLocales })

    await waitFor(() => expect(formRunnerProps.length).toBeGreaterThan(0))
    expect(document.title).toBe('Ankieta satysfakcji')
    expect(localeCalls()).toHaveLength(0)
    expect(refresh).not.toHaveBeenCalled()
  })

  it('reports telemetry if persisting the invitation locale fails', async () => {
    const networkError = new Error('locale request failed')
    mockedApiCall.mockImplementation(async (input) => {
    const url = String(input)
      if (url.startsWith('/api/forms/public/invitations/')) {
        return { ok: true, status: 200, result: invitationContext('pl'), response: new Response() } as never
      }
      if (url === '/api/forms/public/start') {
        return { ok: true, status: 200, result: startedResponse, response: new Response() } as never
      }
      if (url === '/api/auth/locale') {
        throw networkError
      }
      return { ok: false, status: 404, result: null, response: new Response() } as never
    })
    renderWithProviders(<PublicFormRunnerPage mode="personal" token="token" />, { supportedLocales })

    await waitFor(() => expect(mockReportTelemetryError).toHaveBeenCalledWith(networkError, {
      module: 'forms',
      code: 'forms.runner_locale_adopt_failed',
    }))
    expect(refresh).not.toHaveBeenCalled()
  })
})

describe('public runner route titles (#12044)', () => {
  it.each([
    ['/i/[token]', invitationPageMeta],
    ['/f/[slug]', openLinkPageMeta],
  ])('%s uses a neutral title instead of the loading message', (_route, meta) => {
    expect(meta.titleKey).toBe('forms.runner.title')
    expect((enDict as Record<string, string>)[meta.titleKey!]).toBe('Form')
  })
})
