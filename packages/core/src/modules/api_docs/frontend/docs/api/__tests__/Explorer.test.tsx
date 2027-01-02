/** @jest-environment jsdom */
import * as React from 'react'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import ApiDocsExplorer from '../Explorer'

const mockCall = jest.fn()
jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (...args: unknown[]) => mockCall(...args),
}))
jest.mock('next/image', () => () => null)

function renderExplorer(mediaType: string, entry: Record<string, unknown>) {
  mockCall.mockReset().mockResolvedValue({ response: { ok: true, status: 200, text: async () => '{}' } })
  render(<ApiDocsExplorer
    title="API"
    version="1"
    tagOrder={['Files']}
    servers={[{ url: 'http://localhost/api' }]}
    docsUrl="/docs"
    jsonSpecUrl="/spec"
    markdownSpecUrl="/md"
    operations={[{
      id: 'post', tag: 'Files', method: 'POST', path: '/example',
      operation: { requestBody: { content: { [mediaType]: entry } } },
    }]}
  />)
}

it('uses the selected attachment and literal text in multipart requests and all three snippets', async () => {
  renderExplorer('multipart/form-data', {
    schema: { properties: { file: { type: 'string' }, recordId: { type: 'string' } }, required: ['recordId', 'file'] },
  })
  const submit = screen.getByRole('button', { name: 'Send request' })
  expect(submit).toBeDisabled()
  const file = new File(['abc'], 'report.csv', { type: 'text/csv' })
  fireEvent.change(screen.getByLabelText(/file \*/), { target: { files: [file] } })
  fireEvent.change(screen.getByLabelText(/recordId \*/), { target: { value: '@literal' } })
  const curl = screen.getByText(/^curl -X/)
  expect(curl).toHaveTextContent(`-F 'file=@"report.csv"'`)
  expect(curl).toHaveTextContent(`--form-string 'recordId=@literal'`)
  expect(curl).not.toHaveTextContent('Content-Type')
  fireEvent.click(screen.getByRole('button', { name: 'TypeScript' }))
  expect(screen.getByText(/new FormData/)).toHaveTextContent('body.append("file", new File')
  fireEvent.click(screen.getByRole('button', { name: 'Python' }))
  expect(screen.getByText(/files=files/)).toHaveTextContent('Path("report.csv").read_bytes()')
  fireEvent.click(submit)
  await waitFor(() => expect(mockCall).toHaveBeenCalledTimes(1))
  const request = mockCall.mock.calls[0][1]
  expect(request.headers).not.toHaveProperty('Content-Type')
  expect(request.body.get('file')).toBe(file)
  expect(request.body.get('recordId')).toBe('@literal')
})

it('keeps JSON submissions as JSON', async () => {
  renderExplorer('application/json', { example: { name: 'Sample' } })
  fireEvent.click(screen.getByRole('button', { name: 'Send request' }))
  await waitFor(() => expect(mockCall).toHaveBeenCalledTimes(1))
  const request = mockCall.mock.calls[0][1]
  expect(request.headers['Content-Type']).toBe('application/json')
  expect(request.body).toBe('{"name":"Sample"}')
})
