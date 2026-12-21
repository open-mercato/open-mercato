/** @jest-environment jsdom */

import * as React from 'react'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { createTranslator } from '@open-mercato/shared/lib/i18n/translate'
import polishForms from '../i18n/pl.json'
import { FormRunner } from '../ui/public/FormRunner'
import type { RuntimeClient } from '../ui/public/state/runtime-client'

const translatePl = createTranslator(polishForms)

jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useT: () => (key: string, params?: Record<string, unknown>) => {
    const fallback = typeof params?.fallback === 'string' ? params.fallback : key
    return translatePl(key, fallback)
  },
}))

const mockUseFormRunner = jest.fn()
jest.mock('../ui/public/state/useFormRunner', () => ({
  useFormRunner: (...args: unknown[]) => mockUseFormRunner(...args),
}))

jest.mock('@open-mercato/ui/primitives/button', () => ({
  Button: ({ children, ...props }: React.ButtonHTMLAttributes<HTMLButtonElement>) => (
    <button {...props}>{children}</button>
  ),
}))
jest.mock('@open-mercato/ui/primitives/alert', () => ({
  Alert: ({ children }: { children?: React.ReactNode }) => <div role="alert">{children}</div>,
  AlertTitle: ({ children }: { children?: React.ReactNode }) => <strong>{children}</strong>,
  AlertDescription: ({ children }: { children?: React.ReactNode }) => <span>{children}</span>,
}))
jest.mock('@open-mercato/ui/primitives/spinner', () => ({ Spinner: () => null }))
jest.mock('../ui/public/style/LogoHeader', () => ({ LogoHeader: () => null }))
jest.mock('../ui/public/components/LocaleSwitch', () => ({ LocaleSwitch: () => null }))
jest.mock('../ui/public/components/ResumeGate', () => ({ ResumeGate: () => null }))
jest.mock('../ui/public/components/ReviewStep', () => ({ ReviewStep: () => null }))
jest.mock('../ui/public/components/SaveIndicator', () => ({ SaveIndicator: () => null }))
jest.mock('../ui/public/components/SectionStepper', () => ({ SectionStepper: () => null }))
jest.mock('../ui/public/renderers', () => ({ CORE_RENDERER_MAP: {}, registerCoreRenderers: () => {} }))
jest.mock('../ui/public/components/CompletionScreen', () => ({
  CompletionScreen: ({
    onDownloadPdf,
    pdfError,
  }: {
    onDownloadPdf: () => void
    pdfError: string | null
  }) => (
    <div>
      <button type="button" onClick={onDownloadPdf}>Download PDF copy</button>
      {pdfError ? <div role="alert">{pdfError}</div> : null}
    </div>
  ),
}))

function buildClient(downloadPdf: jest.Mock): RuntimeClient {
  return {
    loadActiveSchema: jest.fn(),
    loadResumeCandidates: jest.fn(),
    loadSubmissionDetail: jest.fn(),
    startSubmission: jest.fn(),
    save: jest.fn(),
    submit: jest.fn(),
    uploadAttachment: jest.fn(),
    attachmentDownloadUrl: jest.fn(),
    downloadPdf,
  }
}

describe('FormRunner PDF download error translation (#7564)', () => {
  beforeEach(() => {
    mockUseFormRunner.mockReturnValue({
      stage: 'completed',
      schemaResponse: {
        form: { id: 'form-1', key: 'intake', name: 'Intake', defaultLocale: 'pl', supportedLocales: ['pl'] },
        formVersion: { id: 'ver-1', versionNumber: 1, schemaHash: 'h', registryVersion: '1', roles: [] },
        schema: {},
        uiSchema: {},
        fieldIndex: {},
        callerRoles: [],
      },
      submission: { id: 'sub-1', status: 'submitted' },
      answers: {},
      visibleFieldKeys: new Set<string>(),
      sections: [],
      currentSectionIndex: 0,
      setCurrentSectionIndex: jest.fn(),
      setAnswer: jest.fn(),
      saveState: 'idle',
      lastSavedAt: null,
      validationErrors: {},
      loadError: null,
      resumeCandidates: [],
      resumeExistingSubmission: jest.fn(),
      startNewSubmission: jest.fn(),
      handleNext: jest.fn(),
      handleBack: jest.fn(),
      handleSubmit: jest.fn(),
      submitError: null,
      isSubmitting: false,
      activeLocale: 'pl',
      setActiveLocale: jest.fn(),
      logicState: { visibleFields: new Set(), hiddenFields: new Set(), requiredFields: new Set() },
      reviewMode: false,
      setReviewMode: jest.fn(),
    })
  })

  it.each([
    [
      { code: 'UNAUTHORIZED', message: 'Your session for this form has expired.' },
      'Twoja sesja dla tego formularza wygasła.',
    ],
    [
      { code: 'NOT_FOUND', message: 'The PDF copy is not ready yet.' },
      'Kopia PDF nie jest jeszcze gotowa.',
    ],
    [
      { code: 'UNKNOWN', message: 'Could not download the PDF (status 500).' },
      'Nie udało się pobrać kopii PDF. Spróbuj ponownie.',
    ],
  ])('translates %j without showing raw English message', async (error, expected) => {
    const downloadPdf = jest.fn().mockRejectedValueOnce(error)
    render(
      <FormRunner
        formKey="intake"
        subjectType="customer"
        subjectId="cust-1"
        client={buildClient(downloadPdf)}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: 'Download PDF copy' }))
    await waitFor(() => {
      expect(screen.getByRole('alert').textContent).toBe(expected)
    })
    expect(screen.getByRole('alert').textContent).not.toBe(error.message)
  })
})
