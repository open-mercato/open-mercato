/**
 * @jest-environment jsdom
 */

import * as React from 'react'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'

const mockApiCall = jest.fn()

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (...args: unknown[]) => mockApiCall(...args),
}))

jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useT: () => (_key: string, params?: { fallback?: string } | string) => {
    if (typeof params === 'string') return params
    return params?.fallback ?? _key
  },
}))

import { FileRenderer } from '../ui/public/renderers'
import {
  createAnonymousRuntimeClient,
  createAuthRuntimeClient,
  type PublicFormContext,
} from '../ui/public/state/runtime-client'
import type { RunnerAttachmentUploader, RunnerFieldDescriptor, RunnerFieldNode } from '../ui/public/types'

const basePublicContext: PublicFormContext = {
  distribution_id: 'dist-1',
  form: {
    key: 'intake',
    name: 'Intake',
    defaultLocale: 'en',
    supportedLocales: ['en'],
  },
  schema: { type: 'object', properties: {} },
  ui_schema: {},
  fieldIndex: {},
  requires_customer_auth: false,
  default_locale: 'en',
}

describe('runtime-client attachment upload & delete', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  it.each([
    ['TOO_MANY_FILES', 'The maximum number of files has been reached.'],
    ['INVALID_STATUS', 'This form has already been submitted and files can no longer be changed.'],
    ['DISALLOWED_TYPE', 'The file type is not allowed.'],
    ['SCAN_REJECTED', 'The file was rejected by the security scan.'],
  ])('maps 422 %s distinctly instead of collapsing every 422 to disallowed type', async (serverCode, expectedMessage) => {
    mockApiCall.mockResolvedValue({
      ok: false,
      status: 422,
      result: { error: serverCode, message: 'raw server detail' },
    })
    const client = createAnonymousRuntimeClient({
      context: basePublicContext,
      accessToken: 'tok-1',
      mode: 'open',
      slug: 'open-slug',
    })
    const file = new File(['abc'], 'doc.png', { type: 'image/png' })

    await expect(client.uploadAttachment('sub-1', 'scan', file)).rejects.toEqual({
      code: 'VALIDATION',
      serverCode,
      message: expectedMessage,
    })
  })

  it('calls DELETE on the public attachment endpoint with the bearer token', async () => {
    mockApiCall.mockResolvedValue({ ok: true, status: 200, result: { id: 'att-1', removed: true } })
    const client = createAnonymousRuntimeClient({
      context: basePublicContext,
      accessToken: 'tok-abc',
      mode: 'open',
      slug: 'open-slug',
    })

    await client.deleteAttachment?.('sub-1', 'att-1')

    expect(mockApiCall).toHaveBeenCalledWith(
      '/api/forms/public/submissions/sub-1/attachments/att-1',
      { method: 'DELETE', headers: { authorization: 'Bearer tok-abc' } },
    )
  })

  it('calls DELETE on the authenticated portal endpoint and maps 422 INVALID_STATUS', async () => {
    mockApiCall.mockResolvedValueOnce({ ok: true, status: 200, result: { id: 'att-1', removed: true } })
    const client = createAuthRuntimeClient({
      formKey: 'intake',
      subjectType: 'customer',
      subjectId: 'cust-1',
    })

    await client.deleteAttachment?.('sub-1', 'att-1')
    expect(mockApiCall).toHaveBeenCalledWith(
      '/api/forms/form-submissions/sub-1/attachments/att-1',
      { method: 'DELETE' },
    )

    mockApiCall.mockResolvedValueOnce({
      ok: false,
      status: 422,
      result: { error: 'INVALID_STATUS', message: 'Submission is already submitted.' },
    })
    await expect(client.deleteAttachment?.('sub-1', 'att-1')).rejects.toEqual({
      code: 'VALIDATION',
      serverCode: 'INVALID_STATUS',
      message: 'This form has already been submitted and files can no longer be changed.',
    })
  })
})

describe('FileRenderer remove-and-replace and error handling', () => {
  const field: RunnerFieldDescriptor = {
    key: 'scan',
    type: 'file',
    sectionKey: 'main',
    sensitive: false,
    editableBy: ['participant'],
    visibleTo: ['participant'],
    required: false,
  }
  const singleFieldNode: RunnerFieldNode = {
    type: 'array',
    'x-om-type': 'file',
    'x-om-label': { en: 'Scan' },
    'x-om-multiple': false,
    'x-om-accept': ['image/png'],
  }

  function ControlledHarness({ uploader }: { uploader: RunnerAttachmentUploader }) {
    const [val, setVal] = React.useState<unknown>([])
    return (
      <FileRenderer
        field={field}
        fieldNode={singleFieldNode}
        value={val}
        onChange={setVal}
        locale="en"
        defaultLocale="en"
        submissionId="sub-1"
        inputId="field-scan"
        uploader={uploader}
      />
    )
  }

  it('calls uploader.remove on X click and allows uploading a replacement on a single-file field', async () => {
    const upload = jest
      .fn()
      .mockResolvedValueOnce({ id: 'att-1', filename: 'first.png', contentType: 'image/png', sizeBytes: 12 })
      .mockResolvedValueOnce({ id: 'att-2', filename: 'second.png', contentType: 'image/png', sizeBytes: 18 })
    const remove = jest.fn().mockResolvedValue(undefined)
    const uploader: RunnerAttachmentUploader = {
      upload,
      remove,
      downloadUrl: (subId, attId) => `/dl/${subId}/${attId}`,
    }

    const { container } = render(<ControlledHarness uploader={uploader} />)
    const input = container.querySelector('input[type="file"]') as HTMLInputElement

    // 1. Upload first file
    const firstFile = new File(['png-1'], 'first.png', { type: 'image/png' })
    fireEvent.change(input, { target: { files: [firstFile] } })
    await screen.findByText('first.png')
    expect(screen.queryByRole('button', { name: /Choose file/i })).toBeNull()

    // 2. Remove first file — calls server DELETE before clearing UI state
    fireEvent.click(screen.getByRole('button', { name: 'Remove file' }))
    await waitFor(() => {
      expect(remove).toHaveBeenCalledWith({ submissionId: 'sub-1', attachmentId: 'att-1' })
      expect(screen.queryByText('first.png')).toBeNull()
    })

    // 3. Upload replacement file
    const secondFile = new File(['png-2'], 'second.png', { type: 'image/png' })
    fireEvent.change(input, { target: { files: [secondFile] } })
    await screen.findByText('second.png')
    expect(upload).toHaveBeenCalledTimes(2)
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('keeps the file and surfaces a distinct message when remove fails with INVALID_STATUS', async () => {
    const remove = jest.fn().mockRejectedValue({
      code: 'VALIDATION',
      serverCode: 'INVALID_STATUS',
      message: 'This form has already been submitted and files can no longer be changed.',
    })
    const onChange = jest.fn()

    render(
      <FileRenderer
        field={field}
        fieldNode={singleFieldNode}
        value={[{ id: 'att-1', filename: 'locked.png', contentType: 'image/png', sizeBytes: 12 }]}
        onChange={onChange}
        locale="en"
        defaultLocale="en"
        submissionId="sub-1"
        inputId="field-scan"
        uploader={{
          upload: jest.fn(),
          remove,
          downloadUrl: () => '/dl',
        }}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: 'Remove file' }))
    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toBe('This form has already been submitted and files can no longer be changed.')
    expect(onChange).not.toHaveBeenCalled()
  })

  it('surfaces TOO_MANY_FILES from a plain RunnerLoadError object rather than falling back to Upload failed', async () => {
    const upload = jest.fn().mockRejectedValue({
      code: 'VALIDATION',
      serverCode: 'TOO_MANY_FILES',
      message: 'The maximum number of files has been reached.',
    })

    const { container } = render(
      <FileRenderer
        field={field}
        fieldNode={singleFieldNode}
        value={[]}
        onChange={jest.fn()}
        locale="en"
        defaultLocale="en"
        submissionId="sub-1"
        inputId="field-scan"
        uploader={{
          upload,
          remove: jest.fn(),
          downloadUrl: () => '/dl',
        }}
      />,
    )
    const input = container.querySelector('input[type="file"]') as HTMLInputElement
    fireEvent.change(input, { target: { files: [new File(['x'], 'extra.png', { type: 'image/png' })] } })

    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toBe('The maximum number of files has been reached.')
  })
})
