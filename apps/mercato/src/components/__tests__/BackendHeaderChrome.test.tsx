/**
 * @jest-environment jsdom
 */

import '@testing-library/jest-dom'
import { render, screen } from '@testing-library/react'
import { z } from 'zod'
import { registerComponentOverrides } from '@open-mercato/shared/modules/widgets/component-registry'
import { BackendHeaderChrome, ORGANIZATION_SWITCHER_HANDLE } from '../BackendHeaderChrome'

jest.mock('next/dynamic', () => (loader: () => Promise<unknown>) => {
  const source = loader.toString()
  const isOrganizationSwitcher = source.includes('OrganizationSwitcher')
  const Lazy = () =>
    isOrganizationSwitcher ? (
      <div data-testid="lazy-organization-switcher" />
    ) : (
      <div data-testid="lazy-other" />
    )
  return Lazy
})

jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useT: () => (_key: string, fallback?: string) => fallback ?? _key,
  useLocale: () => 'en',
}))

jest.mock('@open-mercato/ui/backend/BackendChromeProvider', () => ({
  useBackendChrome: () => ({ payload: { groups: [], grantedFeatures: [] }, isReady: true }),
}))

jest.mock('@open-mercato/ui/backend/IntegrationsButton', () => ({
  IntegrationsButton: () => <div data-testid="integrations-button" />,
}))

jest.mock('@open-mercato/ui/backend/ProfileDropdown', () => ({
  ProfileDropdown: () => <div data-testid="profile-dropdown" />,
}))

jest.mock('@open-mercato/ui/backend/SettingsButton', () => ({
  SettingsButton: () => <div data-testid="settings-button" />,
}))

jest.mock('@open-mercato/ui/backend/AuthSessionGuard', () => ({
  AuthSessionGuard: () => <div data-testid="auth-session-guard" />,
}))

jest.mock('@/components/AiAssistantShellIntegration', () => ({
  AiAssistantShellIntegration: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}))

describe('BackendHeaderChrome', () => {
  it('renders the organization switcher in the topbar without a viewport-gated wrapper', () => {
    const { container } = render(
      <BackendHeaderChrome
        email="demo@example.com"
        userId="user-1"
        embeddingConfigured={false}
        missingConfigMessage=""
        tenantId={null}
        organizationId={null}
      />,
    )

    const switcher = screen.getByTestId('lazy-organization-switcher')
    expect(switcher).toBeInTheDocument()

    // Regression for issue #1795: the topbar OrganizationSwitcher must not be
    // wrapped in a viewport-gated container that hides it at narrow widths.
    // Previously `<div className="hidden lg:contents">` removed it below 1024px,
    // which combined with `mobileSidebarSlot={<OrganizationSwitcher compact />}`
    // caused the dropdown to reappear inside the mobile sidebar drawer.
    const hiddenWrappers = container.querySelectorAll('.hidden')
    for (const wrapper of Array.from(hiddenWrappers)) {
      expect(wrapper.contains(switcher)).toBe(false)
    }
  })

  describe('organization switcher handle', () => {
    afterEach(() => {
      registerComponentOverrides([])
    })

    const renderChrome = () =>
      render(
        <BackendHeaderChrome
          email="demo@example.com"
          userId="user-1"
          embeddingConfigured={false}
          missingConfigMessage=""
          tenantId="tenant-1"
          organizationId={null}
        />,
      )

    it('exposes the section:backend.organization-switcher handle', () => {
      expect(ORGANIZATION_SWITCHER_HANDLE).toBe('section:backend.organization-switcher')
    })

    it('renders the default switcher when no override is registered', () => {
      renderChrome()
      expect(screen.getByTestId('lazy-organization-switcher')).toBeInTheDocument()
    })

    it('renders a registered replacement instead of the default switcher', () => {
      registerComponentOverrides([
        {
          target: { componentId: ORGANIZATION_SWITCHER_HANDLE },
          priority: 1,
          replacement: ({ initialTenantId }: { initialTenantId?: string | null }) => (
            <div data-testid="custom-organization-switcher">{initialTenantId}</div>
          ),
          propsSchema: z.object({
            initialOrganizationId: z.string().optional(),
            initialTenantId: z.string().nullable().optional(),
          }),
        },
      ])
      renderChrome()
      expect(screen.getByTestId('custom-organization-switcher')).toHaveTextContent('tenant-1')
      expect(screen.queryByTestId('lazy-organization-switcher')).not.toBeInTheDocument()
    })
  })
})
