/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import GdprSubjectExportPage from '../backend/config/data-exit/subject/page'
import DataExitRunPage from '../backend/config/data-exit/[id]/page'
import { ErasureCertificateView } from '../components/ErasureCertificateView'
import polishTranslations from '../i18n/pl.json'

const mockPush = jest.fn()
const mockTriggerEvent = jest.fn()

jest.mock('@open-mercato/ui/backend/injection/InjectionSpot', () => ({
  useInjectionSpotEvents: () => ({ triggerEvent: mockTriggerEvent }),
}))

jest.mock('@open-mercato/ui/backend/injection/useAppEvent', () => ({
  useAppEvent: jest.fn(),
}))

jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: mockPush }),
}))

jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({
  flash: jest.fn(),
}))

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: jest.fn(),
  apiCallOrThrow: jest.fn(),
}))

import { apiCall, apiCallOrThrow } from '@open-mercato/ui/backend/utils/apiCall'

if (typeof window !== 'undefined') {
  if (!Element.prototype.hasPointerCapture) Element.prototype.hasPointerCapture = () => false
  if (!Element.prototype.releasePointerCapture) Element.prototype.releasePointerCapture = () => undefined
  if (!Element.prototype.scrollIntoView) Element.prototype.scrollIntoView = () => undefined
}

const ERASURE_OPTIONS = {
  tenantId: '11111111-1111-4111-8111-111111111111',
  currentUserId: 'admin-2',
  isSuperAdmin: false,
  tenants: [{ id: '11111111-1111-4111-8111-111111111111', name: 'Acme' }],
  organizations: [{ id: '22222222-2222-4222-8222-222222222222', name: 'Acme EU' }],
  capabilities: {
    exportOrganization: false,
    exportTenant: false,
    exportPlain: false,
    download: true,
    subjectExport: true,
    subjectExportTenantWide: true,
    subjectAnonymize: true,
    subjectAnonymizeTenantWide: true,
    subjectDelete: true,
    subjectDeleteTenantWide: true,
    subjectErasureApprove: true,
  },
  requireTwoPersonErasureApproval: false,
  modules: ['customers', 'auth'],
  schedulerAvailable: true,
  retention: { days: 7, plainHours: 24 },
  partSize: { defaultBytes: 100 * 1024 * 1024, minBytes: 1024, maxBytes: 1024 * 1024 * 1024 },
}

const KINDS = {
  items: [{ kind: 'email', label: 'Email', normalize: 'email', modules: ['customers', 'auth'] }],
}

describe('GDPR Subject Erasure UI workspace and detail views', () => {
  beforeEach(() => {
    jest.resetAllMocks()
    mockTriggerEvent.mockResolvedValue({ ok: true })
  })

  it('switches to Permanent Delete, renders blockers, switches to Fallback Policy, and submits via typed confirmation dialog', async () => {
    const blockedPreview = {
      previewId: '00000000-0000-4000-8000-000000000301',
      planHash: 'v1.blocked.sig',
      planDigest: 'abcdef1234567890abcdef1234567890',
      expiresAt: '2026-12-11T12:15:00.000Z',
      mode: 'hard_delete',
      hardDeletePolicy: 'strict',
      canApply: false,
      classes: [
        {
          classId: 'customers.people',
          moduleId: 'customers',
          erasePhase: 'root',
          tables: ['customer_entities'],
          supportedModes: ['anonymize', 'hard_delete'],
          deleted: 0,
          anonymized: 0,
          retained: [],
          filesToDelete: 0,
          blockers: [
            {
              reason: 'other_party',
              classId: 'customers.people',
              moduleId: 'customers',
              count: 1,
              canFallbackAnonymize: true,
            },
          ],
          tableBreakdown: [],
          status: 'blocked',
        },
        {
          classId: 'search.indexes',
          moduleId: 'search',
          erasePhase: 'post_erase',
          tables: [],
          supportedModes: ['anonymize', 'hard_delete'],
          deleted: 1,
          anonymized: 0,
          retained: [],
          filesToDelete: 0,
          blockers: [],
          tableBreakdown: [],
          status: 'ready',
        },
      ],
      totals: { deleted: 1, anonymized: 0, retained: 0, blockers: 1, filesToDelete: 0 },
      blockers: [
        {
          reason: 'other_party',
          classId: 'customers.people',
          moduleId: 'customers',
          count: 1,
          canFallbackAnonymize: true,
        },
      ],
      notCovered: [],
      subjectKeys: ['subject:customers:person:person-1'],
      confirmationPhrase: 'PERMANENTLY DELETE 1 SUBJECT',
    }

    const readyPreview = {
      ...blockedPreview,
      planHash: 'v1.ready.sig',
      hardDeletePolicy: 'fallback_anonymize',
      canApply: true,
      blockers: [],
      totals: { deleted: 1, anonymized: 1, retained: 0, blockers: 0, filesToDelete: 0 },
    }

    ;(apiCall as jest.Mock).mockImplementation((url: string, init?: { body?: string }) => {
      if (url === '/api/data_exit/options') return Promise.resolve({ ok: true, status: 200, result: ERASURE_OPTIONS })
      if (url === '/api/data_exit/subjects/identifier-kinds') {
        return Promise.resolve({ ok: true, status: 200, result: KINDS })
      }
      if (url === '/api/data_exit/subjects/resolve') {
        return Promise.resolve({
          ok: true,
          status: 200,
          result: {
            subjects: [
              {
                kind: 'customers:person',
                id: 'person-1',
                maskedLabel: 'A*** K***',
                matchedBy: [{ kind: 'email', moduleId: 'customers' }],
                defaultSelected: true,
              },
            ],
            unmatchedKinds: [],
            scanIncomplete: false,
          },
        })
      }
      if (url === '/api/data_exit/subjects/erasure/preview') {
        const parsed = JSON.parse(init?.body ?? '{}')
        return Promise.resolve({
          ok: true,
          status: 200,
          result: parsed.hardDeletePolicy === 'fallback_anonymize' ? readyPreview : blockedPreview,
        })
      }
      if (url === '/api/data_exit/subjects/erasure') {
        return Promise.resolve({
          ok: true,
          status: 202,
          result: { runId: 'run-erasure-99', status: 'queued' },
        })
      }
      return Promise.resolve({ ok: false, status: 404, result: null })
    })

    renderWithProviders(<GdprSubjectExportPage />)

    const deleteTab = await screen.findByTestId('subject-mode-hard_delete')
    fireEvent.click(deleteTab)

    fireEvent.change(screen.getByTestId('subject-identifier-value'), { target: { value: 'anna@example.com' } })
    fireEvent.click(screen.getByTestId('subject-dry-run-button'))

    expect(await screen.findByTestId('erasure-blockers-alert')).toBeTruthy()
    expect(screen.getByTestId('erasure-post-erase-strip')).toBeTruthy()
    expect((screen.getByTestId('subject-erasure-confirm-trigger') as HTMLButtonElement).disabled).toBe(true)

    // One-click fallback policy switch clears blocker and enables confirmation trigger
    fireEvent.click(screen.getByTestId('erasure-use-fallback'))
    await waitFor(() => {
      expect((screen.getByTestId('subject-erasure-confirm-trigger') as HTMLButtonElement).disabled).toBe(false)
    })

    fireEvent.click(screen.getByTestId('subject-erasure-confirm-trigger'))
    const confirmInput = await screen.findByTestId('erasure-confirm-input')
    const submitBtn = screen.getByTestId('erasure-confirm-submit') as HTMLButtonElement
    expect(submitBtn.disabled).toBe(true)

    fireEvent.change(confirmInput, { target: { value: 'PERMANENTLY DELETE 1 SUBJECT' } })
    expect(submitBtn.disabled).toBe(false)
    fireEvent.click(submitBtn)

    await waitFor(() => {
      expect(mockPush).toHaveBeenCalledWith('/backend/config/data-exit/run-erasure-99')
    })
  })

  it('guards erasure retries, exposes guard retry, and forwards guard headers', async () => {
    const runId = '00000000-0000-4000-8000-000000000201'
    const onRefresh = jest.fn()
    mockTriggerEvent.mockResolvedValueOnce({ ok: false, message: 'Guard blocked erasure retry' })
    mockTriggerEvent.mockResolvedValueOnce({ ok: true, requestHeaders: { 'x-mutation-guard': 'verified' } })

    renderWithProviders(
      <ErasureCertificateView
        options={ERASURE_OPTIONS}
        onRefresh={onRefresh}
        run={{
          id: runId,
          tenantId: ERASURE_OPTIONS.tenantId,
          organizationId: null,
          kind: 'subject_anonymize',
          mode: 'plain',
          includeFiles: false,
          partSizeBytes: 0,
          moduleIds: null,
          status: 'incomplete',
          abandoned: false,
          resumable: false,
          cancelRequested: false,
          scheduledFor: null,
          startedAt: null,
          finishedAt: null,
          retentionExpiresAt: null,
          requestedByUserId: 'admin-1',
          progressJobId: null,
          totals: { records: 0, files: 0, bytes: 0, parts: 0 },
          estimate: null,
          attempt: 1,
          lastHeartbeatAt: null,
          errorCode: null,
          createdAt: '2026-12-11T10:00:00.000Z',
          updatedAt: '2026-12-11T10:01:00.000Z',
        }}
      />,
    )

    fireEvent.click(screen.getByTestId('erasure-retry-button'))
    expect(await screen.findByText('Guard blocked erasure retry')).toBeTruthy()
    expect(apiCallOrThrow).not.toHaveBeenCalled()

    const [event, payload, context] = mockTriggerEvent.mock.calls[0]
    expect(event).toBe('onBeforeSave')
    expect(payload).toEqual({ id: runId, runId, kind: 'subject_anonymize', action: 'retry' })
    await act(async () => {
      expect(await context.retryLastMutation()).toBe(true)
    })
    expect(apiCallOrThrow).toHaveBeenCalledWith(
      `/api/data_exit/runs/${runId}/retry`,
      expect.objectContaining({ method: 'POST', headers: new Headers({ 'x-mutation-guard': 'verified' }) }),
      expect.objectContaining({ inheritScopedHeaders: false }),
    )
    expect(onRefresh).toHaveBeenCalledTimes(1)
    expect(screen.queryByText('Guard blocked erasure retry')).toBeNull()
  })

  it('renders completed Minimized Erasure Certificate with download button and hides download on incomplete runs', async () => {
    const runId = '00000000-0000-4000-8000-000000000201'
    ;(apiCall as jest.Mock).mockImplementation((url: string) => {
      if (url === '/api/data_exit/options') return Promise.resolve({ ok: true, status: 200, result: ERASURE_OPTIONS })
      if (url.startsWith('/api/data_exit/runs/')) {
        return Promise.resolve({
          ok: true,
          status: 200,
          result: {
            run: {
              id: runId,
              tenantId: ERASURE_OPTIONS.tenantId,
              organizationId: null,
              kind: 'subject_anonymize',
              erasurePolicy: 'strict',
              mode: 'plain',
              includeFiles: false,
              partSizeBytes: 0,
              moduleIds: null,
              status: 'completed',
              abandoned: false,
              resumable: false,
              cancelRequested: false,
              scheduledFor: null,
              startedAt: '2026-12-11T10:00:00.000Z',
              finishedAt: '2026-12-11T10:01:00.000Z',
              retentionExpiresAt: null,
              requestedByUserId: 'admin-1',
              progressJobId: null,
              totals: { records: 3, files: 0, bytes: 0, parts: 0 },
              estimate: null,
              hasCertificate: true,
              certificateExpired: false,
              attempt: 1,
              lastHeartbeatAt: null,
              errorCode: null,
              createdAt: '2026-12-11T10:00:00.000Z',
              updatedAt: '2026-12-11T10:01:00.000Z',
            },
            items: [],
            parts: [],
            failedFiles: 0,
            erasureReport: {
              schemaVersion: 1,
              runId,
              mode: 'anonymize',
              policy: 'strict',
              via: 'ui',
              reasonCode: 'dsr_art17_request',
              ticketRef: 'DSR-10',
              tenantId: ERASURE_OPTIONS.tenantId,
              organizationId: null,
              requestedByUserId: 'admin-1',
              approvedByUserId: null,
              startedAt: '2026-12-11T10:00:00.000Z',
              finishedAt: '2026-12-11T10:01:00.000Z',
              subjects: [{ kind: 'customers:person', id: 'person-1' }],
              identifierKinds: ['email'],
              classes: [
                {
                  classId: 'customers.people',
                  moduleId: 'customers',
                  erasePhase: 'root',
                  status: 'done',
                  deleted: 0,
                  anonymized: 1,
                  retained: [],
                  tableBreakdown: [],
                },
              ],
              notCovered: [],
              knownLimits: [],
              backupRestoreNotice: 'Keep outside backup.',
              certificateSha256: 'abc123cert',
            },
          },
        })
      }
      return Promise.resolve({ ok: false, status: 404, result: null })
    })

    renderWithProviders(<DataExitRunPage params={{ id: runId }} />, { locale: 'pl', dict: polishTranslations })

    expect(await screen.findByTestId('erasure-certificate-section')).toBeTruthy()
    expect(screen.getByTestId('erasure-download-certificate')).toBeTruthy()
    expect(screen.getByTestId('erasure-certificate-sha256').textContent).toContain('abc123cert')
    expect(screen.getByText(polishTranslations['data_exit.erasure.reasons.dsr_art17_request'])).toBeTruthy()
    expect(screen.getByText(polishTranslations['data_exit.erasure.policies.strict'])).toBeTruthy()
    expect(screen.queryByText('dsr_art17_request')).toBeNull()
    expect(screen.queryByTestId('data-exit-parts')).toBeNull()
  })
})
