import * as React from 'react'
import { render } from '@testing-library/react'
import { apiFetch } from '../../utils/api'
import { PageAccessProvider, usePageAccessContext, type PageAccessContextValue } from '../PageAccessContext'

const ORGANIZATION_ID = '00000000-0000-4000-8000-000000000002'

describe('PageAccessProvider', () => {
  const originalFetch = (globalThis as { fetch?: typeof fetch }).fetch
  let fetchMock: jest.Mock

  beforeEach(() => {
    fetchMock = jest.fn(async () => new Response('{}', { status: 200 }))
    ;(globalThis as { fetch?: jest.Mock }).fetch = fetchMock
  })

  afterEach(() => {
    ;(globalThis as { fetch?: typeof fetch }).fetch = originalFetch
  })

  function lastEffectiveOrganizationHeader(): string | null {
    const init = fetchMock.mock.calls[fetchMock.mock.calls.length - 1]?.[1] as RequestInit | undefined
    return new Headers(init?.headers).get('x-om-effective-organization')
  }

  test('sends the effective organization header while mounted', async () => {
    const value: PageAccessContextValue = { effectiveOrganizationId: ORGANIZATION_ID, requiredFeatures: ['example.view'] }
    let seen: PageAccessContextValue | null = null
    function Probe() {
      seen = usePageAccessContext()
      return null
    }
    const view = render(<PageAccessProvider value={value}><Probe /></PageAccessProvider>)

    expect(seen).toEqual(value)
    await apiFetch('/api/test')
    expect(lastEffectiveOrganizationHeader()).toBe(ORGANIZATION_ID)

    view.unmount()
    await apiFetch('/api/test')
    expect(lastEffectiveOrganizationHeader()).toBeNull()
  })

  test('sends nothing without an effective organization', async () => {
    render(<PageAccessProvider value={{ effectiveOrganizationId: null, requiredFeatures: [] }} />)
    await apiFetch('/api/test')
    expect(lastEffectiveOrganizationHeader()).toBeNull()
  })
})
