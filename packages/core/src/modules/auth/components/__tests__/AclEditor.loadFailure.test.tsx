/** @jest-environment jsdom */
import * as React from 'react'
import { waitFor } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'

const apiCallMock = jest.fn()

jest.mock('next/link', () => ({
  __esModule: true,
  default: ({ children, href }: { children: React.ReactNode; href: string }) => <a href={href}>{children}</a>,
}))

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (...args: unknown[]) => apiCallMock(...args),
}))

import { AclEditor } from '../AclEditor'

describe('AclEditor ACL load failure handling (#14996)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('does not call onVersionChange when GET /api/auth/users/acl fails with !ok', async () => {
    const onVersionChange = jest.fn()
    apiCallMock.mockImplementation(async (url: string) => {
      if (url === '/api/auth/features') {
        return { ok: false, status: 403, response: new Response(null, { status: 403 }), result: null }
      }
      if (url.startsWith('/api/auth/users/acl')) {
        return { ok: false, status: 403, response: new Response(null, { status: 403 }), result: null }
      }
      return { ok: true, status: 200, response: new Response(), result: {} }
    })

    renderWithProviders(
      <AclEditor
        kind="user"
        targetId="user-1"
        canEditOrganizations={false}
        onVersionChange={onVersionChange}
      />,
      { locale: 'en', dict: {} },
    )

    await waitFor(() => {
      expect(apiCallMock).toHaveBeenCalledWith(
        '/api/auth/users/acl?userId=user-1',
        undefined,
        expect.any(Object),
      )
    })

    expect(onVersionChange).not.toHaveBeenCalled()
  })
})
