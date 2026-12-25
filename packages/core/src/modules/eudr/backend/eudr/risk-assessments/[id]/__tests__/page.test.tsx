/** @jest-environment jsdom */
import * as React from 'react'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { updateCrud } from '@open-mercato/ui/backend/utils/crud'
import EditEudrRiskAssessmentPage from '../page'

let mockGrantedFeatures: string[] = []
jest.mock('@open-mercato/ui/backend/BackendChromeProvider', () => ({
  useBackendChrome: () => ({ isReady: true, payload: { grantedFeatures: mockGrantedFeatures } }),
}))

jest.mock('next/navigation', () => ({ useRouter: () => ({ push: jest.fn() }) }))
jest.mock('@open-mercato/shared/lib/i18n/context', () => {
  const translate = (key: string) => key
  return { useT: () => translate, useLocale: () => 'en' }
})
jest.mock('@open-mercato/ui/backend/Page', () => ({ Page: React.Fragment, PageBody: React.Fragment }))
jest.mock('@open-mercato/ui/backend/detail', () => ({ LoadingMessage: () => null }))
jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({ flash: jest.fn() }))
jest.mock('@open-mercato/ui/backend/utils/crud', () => ({ updateCrud: jest.fn().mockResolvedValue({ ok: true }) }))
jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: async () => ({
    ok: true,
    result: {
      items: [{
        id: 'assessment',
        statementId: 'statement',
        statementTitle: 'Cocoa',
        countryRisks: [],
        conclusion: 'non_negligible',
        criteria: { mixing_risk: { answer: 'concern', note: 'Check' } },
        assessedAt: '2026-12-20T14:00:35.000Z',
        reviewDueAt: '2027-01-03T00:00:00.000Z',
        updatedAt: '2026-12-21T14:00:35.000Z',
      }],
    },
  }),
}))
jest.mock('../../../../../components/formConfig', () => ({}))
jest.mock('../../../../../components/MitigationActionsSection', () => ({ MitigationActionsSection: () => null }))
jest.mock('../../../../../components/StatementRiskSection', () => ({
  riskConclusionBadgeVariant: () => 'neutral',
  riskTierBadgeVariant: () => 'neutral',
}))
jest.mock('@open-mercato/ui/backend/CrudForm', () => ({
  CrudForm: ({ fields, initialValues, onSubmit }: {
    fields: { id: string; readOnly?: boolean; component?: React.FC<{ id: string }> }[]
    initialValues: Record<string, unknown>
    onSubmit: (values: Record<string, unknown>) => Promise<void>
  }) => (
    <>
      {fields.map(({ id, readOnly, component: Field }) => readOnly && Field ? <Field key={id} id={id} /> : null)}
      <button type="button" onClick={() => onSubmit({ ...initialValues, notes: 'Updated' })}>Save</button>
    </>
  ),
}))

it('keeps the statement title readable without linking to a restricted page', async () => {
  mockGrantedFeatures = ['eudr.risk.manage', 'eudr.statements.view']
  render(<EditEudrRiskAssessmentPage params={{ id: 'assessment' }} />)
  expect((await screen.findByText('Cocoa')).closest('a')).toBeNull()
})

it('renders the statement and assessment time as read-only metadata and omits them from note edits', async () => {
  mockGrantedFeatures = ['eudr.*']
  const { container } = render(<EditEudrRiskAssessmentPage params={{ id: 'assessment' }} />)
  expect(await screen.findByRole('link', { name: 'Cocoa' })).toHaveAttribute('href', '/backend/eudr/statements/statement')
  expect(container.querySelector('time')).toHaveAttribute('datetime', '2026-12-20T14:00:35.000Z')
  fireEvent.click(screen.getByRole('button', { name: 'Save' }))
  await waitFor(() => expect(updateCrud).toHaveBeenCalledWith('eudr/risk-assessments', {
    id: 'assessment', conclusion: 'non_negligible', notes: 'Updated',
  }, expect.anything()))
})
