/** @jest-environment jsdom */

import * as React from 'react'
import { act, fireEvent, render, screen } from '@testing-library/react'
import { FormRunner } from '../ui/public/FormRunner'
import type { RuntimeClient, RuntimeStartedState } from '../ui/public/state/runtime-client'
import type { RunnerActiveFormResponse } from '../ui/public/types'

jest.mock('@open-mercato/ui/portal/hooks/usePortalAppEvent', () => ({ usePortalAppEvent: jest.fn() }))
jest.mock('@open-mercato/shared/lib/i18n/context', () => {
  const translate = (key: string) => key
  return { useT: () => translate, useLocale: () => 'en' }
})

const started: RuntimeStartedState = {
  submission: {
    id: 'submission', organizationId: 'organization', tenantId: 'tenant', formVersionId: 'version',
    subjectType: 'customer', subjectId: 'subject', status: 'draft', currentRevisionId: 'revision',
    startedBy: 'guest', submittedBy: null, firstSavedAt: null, submittedAt: null,
    submitMetadata: null, pdfSnapshotAttachmentId: null, anonymizedAt: null, createdAt: null, updatedAt: null,
  },
  revision: {
    id: 'revision', submissionId: 'submission', revisionNumber: 1, encryptionKeyVersion: null,
    savedAt: null, savedBy: 'guest', savedByRole: null, changeSource: 'user',
    changedFieldKeys: [], changeSummary: null, anonymizedAt: null,
  },
  decodedData: {}, actors: [],
}

function buildClient(fieldType: string): jest.Mocked<RuntimeClient> {
  const schema: RunnerActiveFormResponse = {
    form: { id: 'form', key: 'intake', name: 'Intake', defaultLocale: 'en', supportedLocales: ['en'] },
    formVersion: { id: 'version', versionNumber: 1, schemaHash: 'hash', registryVersion: '1', roles: [] },
    schema: {
      properties: { answer: { type: 'string', 'x-om-type': fieldType } },
      'x-om-sections': [{ key: 'main', title: 'Main', fieldKeys: ['answer'] }],
    } as RunnerActiveFormResponse['schema'],
    uiSchema: {},
    fieldIndex: {
      answer: {
        key: 'answer', type: fieldType, sectionKey: 'main', sensitive: false, editableBy: [], visibleTo: [], required: false,
      },
    },
    callerRoles: [],
  }
  return {
    loadActiveSchema: jest.fn().mockResolvedValue(schema),
    loadResumeCandidates: jest.fn().mockResolvedValue([]),
    loadSubmissionDetail: jest.fn().mockResolvedValue(started),
    startSubmission: jest.fn().mockResolvedValue(started),
    save: jest.fn(), submit: jest.fn(), uploadAttachment: jest.fn(),
    attachmentDownloadUrl: jest.fn(), downloadPdf: jest.fn(),
  }
}

function renderRunner(client: RuntimeClient) {
  return render(<FormRunner formKey="intake" subjectType="customer" subjectId="subject" client={client} />)
}

describe('FormRunner — refused requests', () => {
  it.each([
    [401, 'forms.runner.error.access_ended'],
    [410, 'forms.runner.error.closed'],
    [500, 'forms.runner.submit.error'],
  ])('shows in the review step why a submission was refused with %i', async (status, message) => {
    const client = buildClient('text')
    client.submit.mockResolvedValue({ status, result: null })
    renderRunner(client)
    fireEvent.click(await screen.findByText('forms.runner.section.actions.review'))
    expect(screen.queryByText(message)).toBeNull()

    fireEvent.click(await screen.findByText('forms.runner.review.actions.submit'))

    expect(await screen.findByText(message)).toBeTruthy()
    expect(screen.getByText('forms.runner.review.actions.submit')).toBeTruthy()
  })

  async function answerAndWaitForAutosave(client: RuntimeClient) {
    const { container } = renderRunner(client)
    await screen.findByText('forms.runner.section.actions.review')
    jest.useFakeTimers()
    try {
      fireEvent.change(container.querySelector('input')!, { target: { value: 'my answer' } })
      await act(() => jest.advanceTimersByTimeAsync(10_000))
    } finally {
      jest.useRealTimers()
    }
    return container
  }

  it('does not alarm guests when a save is refused because later answers are still missing', async () => {
    const client = buildClient('text')
    client.save.mockResolvedValue({ status: 422, result: null })

    await answerAndWaitForAutosave(client)

    expect(client.save).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('status').textContent).toBe('forms.runner.save.error')
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('repeats below the questions that access to the form has ended', async () => {
    const client = buildClient('text')
    client.save.mockResolvedValue({ status: 401, result: null })

    const container = await answerAndWaitForAutosave(client)

    expect(screen.getByRole('alert').textContent).toBe('forms.runner.error.access_ended')
    expect(screen.getByRole('status').textContent).toBe('forms.runner.error.access_ended')
    expect(container.querySelector('input')!.value).toBe('my answer')
  })

  it.each([
    [409, 'ALREADY_SUBMITTED', 'forms.runner.error.already_submitted'],
    [409, 'SUBMISSION_ERASED', 'forms.runner.error.closed'],
    [422, 'INVALID_STATUS', 'forms.runner.error.submission_closed'],
  ])('does not ask to submit again after %i %s', async (status, error, message) => {
    const client = buildClient('text')
    client.submit.mockResolvedValue({ status, result: null, error })
    renderRunner(client)
    fireEvent.click(await screen.findByText('forms.runner.section.actions.review'))

    fireEvent.click(await screen.findByText('forms.runner.review.actions.submit'))

    expect(await screen.findByText(message)).toBeTruthy()
    expect(screen.queryByText('forms.runner.review.changed_elsewhere')).toBeNull()
  })

  it('hides technical details when the connection drops', async () => {
    const client = buildClient('text')
    client.submit.mockRejectedValue(new TypeError('Failed to fetch'))
    renderRunner(client)
    fireEvent.click(await screen.findByText('forms.runner.section.actions.review'))

    fireEvent.click(await screen.findByText('forms.runner.review.actions.submit'))

    expect(await screen.findByText('forms.runner.submit.error')).toBeTruthy()
    expect(screen.queryByText('Failed to fetch')).toBeNull()
  })

  it('asks to submit again when the form was changed elsewhere', async () => {
    const client = buildClient('text')
    client.submit.mockResolvedValue({ status: 409, result: null, error: 'STALE_BASE' })
    renderRunner(client)
    fireEvent.click(await screen.findByText('forms.runner.section.actions.review'))

    fireEvent.click(await screen.findByText('forms.runner.review.actions.submit'))

    expect(await screen.findByText('forms.runner.review.changed_elsewhere')).toBeTruthy()
    expect(screen.queryByText('forms.runner.save_indicator.refreshed')).toBeNull()
  })

  it('shows at the file field that access to the form has ended', async () => {
    const client = buildClient('file')
    client.uploadAttachment.mockRejectedValue({ code: 'UNAUTHORIZED', message: 'internal wording' })
    const { container } = renderRunner(client)
    await screen.findByText('forms.runner.section.actions.review')

    fireEvent.change(container.querySelector('input[type="file"]')!, {
      target: { files: [new File(['content'], 'scan.pdf', { type: 'application/pdf' })] },
    })

    expect(await screen.findByText('forms.runner.error.access_ended')).toBeTruthy()
  })
})
