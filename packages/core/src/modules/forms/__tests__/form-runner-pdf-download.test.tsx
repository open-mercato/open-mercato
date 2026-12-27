/** @jest-environment jsdom */

import * as React from 'react'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { createTranslator } from '@open-mercato/shared/lib/i18n/translate'
import polishForms from '../i18n/pl.json'
import { FormRunner } from '../ui/public/FormRunner'
import type { RuntimeClient } from '../ui/public/state/runtime-client'
import type { UseFormRunnerResult } from '../ui/public/state/useFormRunner'

const translatePl = createTranslator(polishForms)

jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useT: () => translatePl,
}))

const mockUseFormRunner = jest.fn<UseFormRunnerResult, [unknown]>()
jest.mock('../ui/public/state/useFormRunner', () => ({
  useFormRunner: (args: unknown) => mockUseFormRunner(args),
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

function buildRunnerResult(client: RuntimeClient): UseFormRunnerResult {
  return {
    stage: 'completed',
    loadError: null,
    saveState: { status: 'idle' },
    schemaResponse: {
      form: { id: 'form-1', key: 'intake', name: 'Intake', defaultLocale: 'pl', supportedLocales: ['pl'] },
      formVersion: { id: 'ver-1', versionNumber: 1, schemaHash: 'h', registryVersion: '1', roles: [] },
      schema: {},
      uiSchema: {},
      fieldIndex: {},
      callerRoles: [],
    },
    schema: {},
    sections: [],
    fieldOrder: [],
    visibleFieldIndex: {},
    logicState: null,
    submission: {
      id: 'sub-1',
      organizationId: 'org-1',
      tenantId: 'tenant-1',
      formVersionId: 'ver-1',
      subjectType: 'customer',
      subjectId: 'cust-1',
      status: 'submitted',
      currentRevisionId: null,
      startedBy: 'cust-1',
      submittedBy: 'cust-1',
      firstSavedAt: null,
      submittedAt: '2026-12-21T00:00:00.000Z',
      submitMetadata: null,
      pdfSnapshotAttachmentId: null,
      anonymizedAt: null,
      createdAt: null,
      updatedAt: null,
    },
    submissionRevision: null,
    submissionActors: [],
    decodedData: {},
    values: {},
    conflictKeys: [],
    resumeCandidates: [],
    currentSectionIndex: 0,
    setCurrentSectionIndex: jest.fn(),
    setFieldValue: jest.fn(),
    locale: 'pl',
    setLocale: jest.fn(),
    startNewSubmission: jest.fn(),
    resumeExistingSubmission: jest.fn(),
    enterReview: jest.fn(),
    exitReview: jest.fn(),
    submit: jest.fn(),
    validateSection: jest.fn(() => []),
    flushAutosave: jest.fn(),
    client,
  }
}

describe('FormRunner PDF download error translation (#7564)', () => {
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
    const client = buildClient(downloadPdf)
    mockUseFormRunner.mockReturnValue(buildRunnerResult(client))

    render(
      <FormRunner
        formKey="intake"
        subjectType="customer"
        subjectId="cust-1"
        client={client}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: 'Download PDF copy' }))
    await waitFor(() => {
      expect(screen.getByRole('alert').textContent).toBe(expected)
    })
    expect(screen.getByRole('alert').textContent).not.toBe(error.message)
    expect(downloadPdf).toHaveBeenCalledWith('sub-1')
  })
})
