/** @jest-environment jsdom */

import { render, screen } from '@testing-library/react'
import {
  loadInjectionWidgetsForSpot,
  registerCoreInjectionTables,
  registerCoreInjectionWidgets,
} from '@open-mercato/shared/modules/widgets/injection-loader'
import { MarketingConsentWithdrawal } from '../../../../components/MarketingConsentWithdrawal'
import { injectionTable } from '../../../injection-table'
import widget from '../widget'

jest.mock('../../../../components/MarketingConsentWithdrawal', () => ({
  MarketingConsentWithdrawal: jest.fn((_props: { userId?: string }) => <div>Marketing email consent</div>),
}))

test('registers one self-service consent control in the security profile sections', async () => {
  const entry = {
    key: 'auth:profile-marketing-consent:widget',
    moduleId: 'auth',
    source: 'package' as const,
    widgetId: widget.metadata.id,
    loader: async () => widget,
  }
  registerCoreInjectionWidgets([entry])
  registerCoreInjectionTables([{ moduleId: 'auth', table: injectionTable }], [entry])

  const loaded = await loadInjectionWidgetsForSpot('security.profile.sections')
  expect(loaded).toHaveLength(1)
  expect(loaded[0].metadata.features).toEqual(['security.profile.view'])

  const Widget = loaded[0].Widget
  render(<Widget context={{ section: 'profile-sections' }} />)
  expect(screen.getAllByText('Marketing email consent')).toHaveLength(1)
  expect(jest.mocked(MarketingConsentWithdrawal).mock.calls[0][0]).toEqual({})
})

test('does not inject the consent control into the OSS profile', () => {
  expect(Object.keys(injectionTable)).toEqual(['security.profile.sections'])
})
