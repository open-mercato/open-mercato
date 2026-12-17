/** @jest-environment jsdom */
import * as React from 'react'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { UserConsentsPanel } from '../UserConsentsPanel'

const mockApiCall = jest.fn()

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (...args: unknown[]) => mockApiCall(...args),
}))

const mockT = (_key: string, fallback?: string, params?: Record<string, string | number>) => {
  let text = fallback ?? _key
  if (params) {
    for (const [k, v] of Object.entries(params)) {
      text = text.replace(`{${k}}`, String(v))
    }
  }
  return text
}

jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useT: () => mockT,
  useOptionalT: () => mockT,
}))

describe('UserConsentsPanel', () => {
  const userId = '11111111-1111-4111-8111-111111111111'

  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('renders registry-labeled consents with document version badge and lazily loads history on expand', async () => {
    mockApiCall.mockImplementation(async (url: string) => {
      if (url.includes('/api/auth/users/consents/events')) {
        return {
          ok: true,
          result: {
            ok: true,
            total: 1,
            items: [
              {
                id: 'ev-1',
                consentType: 'terms',
                action: 'granted',
                occurredAt: '2026-12-12T10:00:00.000Z',
                source: 'onboarding',
                documentId: 'doc-1',
                documentKind: 'terms',
                documentVersion: 2,
                documentContentHash: 'sha256:abcd',
                integrityValid: true,
                anonymizedAt: null,
              },
            ],
          },
        }
      }
      return {
        ok: true,
        result: {
          ok: true,
          items: [
            {
              id: 'c-1',
              consentType: 'terms',
              isGranted: true,
              grantedAt: '2026-12-12T10:00:00.000Z',
              withdrawnAt: null,
              source: 'onboarding',
              ipAddress: '203.0.113.7',
              documentId: 'doc-1',
              documentKind: 'terms',
              documentVersion: 2,
              documentContentHash: 'sha256:abcd',
              integrityValid: true,
              createdAt: '2026-12-12T10:00:00.000Z',
              updatedAt: null,
            },
          ],
        },
      }
    })

    render(<UserConsentsPanel userId={userId} />)

    expect(await screen.findByText('Terms of Service')).toBeTruthy()
    expect(screen.getAllByText('terms v2').length).toBeGreaterThan(0)
    // Events route MUST NOT be called while History is collapsed
    expect(mockApiCall).toHaveBeenCalledTimes(1)
    expect(mockApiCall).not.toHaveBeenCalledWith(expect.stringContaining('/events'), expect.anything())

    // Expand Consent history section
    const toggle = screen.getByRole('button', { name: /consent history/i })
    fireEvent.click(toggle)

    await waitFor(() =>
      expect(mockApiCall).toHaveBeenCalledWith(
        expect.stringContaining(`/api/auth/users/consents/events?userId=${userId}`),
        expect.any(Object),
      ),
    )
    expect(await screen.findAllByText('terms v2')).toHaveLength(3)
  })
})
