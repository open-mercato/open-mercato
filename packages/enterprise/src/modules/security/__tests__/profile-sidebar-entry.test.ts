import { existsSync } from 'node:fs'
import path from 'node:path'
import { resolvePageRouteMetadata } from '@open-mercato/shared/modules/registry'
import {
  loadInjectionDataWidgetsForSpot,
  registerCoreInjectionTables,
  registerCoreInjectionWidgets,
} from '@open-mercato/shared/modules/widgets/injection-loader'
import { hasAllFeatures } from '@open-mercato/shared/security/features'
import { buildAdminNav, buildProfileSections } from '@open-mercato/ui/backend/utils/nav'
import { mergeMenuItems } from '@open-mercato/ui/backend/injection/mergeMenuItems'
import { metadata as securityProfileMetadata } from '@open-mercato/enterprise/modules/security/backend/profile/security/page.meta'
import { metadata as mfaMetadata } from '@open-mercato/enterprise/modules/security/backend/profile/security/mfa/page.meta'
import { injectionTable } from '@open-mercato/enterprise/modules/security/widgets/injection-table'
import securityDropdownWidget from '@open-mercato/enterprise/modules/security/widgets/injection/profile-dropdown-security-item/widget'

const securityModule = [
  {
    id: 'security',
    backendRoutes: [
      resolvePageRouteMetadata('/backend/profile/security', securityProfileMetadata),
      resolvePageRouteMetadata('/backend/profile/security/mfa', mfaMetadata),
    ],
  },
]

async function resolveProfileSections(grantedFeatures: string[]) {
  const entries = await buildAdminNav(
    securityModule,
    { auth: { roles: [] } },
    undefined,
    undefined,
    { checkFeatures: async (features) => features.filter((feature) => grantedFeatures.includes(feature)) },
  )
  return buildProfileSections(entries, { 'profile.sections.account': 1 })
}

describe('security profile sidebar entry', () => {
  // Regression for GH #5594: the profile dropdown offered "Security & MFA" while the profile
  // sidebar did not, because the page was navHidden and declared no profile page context.
  it('reaches the profile sidebar under the shared account section', async () => {
    const sections = await resolveProfileSections(['security.profile.view'])

    expect(sections.map((section) => section.id)).toEqual(['profile.sections.account'])
    expect(sections[0].items.map((item) => item.href)).toEqual(['/backend/profile/security'])
  })

  it('declares the same route and feature as the profile dropdown widget', async () => {
    const dropdownItem = securityDropdownWidget.menuItems?.[0]

    expect(dropdownItem?.href).toBe('/backend/profile/security')
    expect(dropdownItem?.features).toEqual(securityProfileMetadata.requireFeatures)
  })

  it('stays hidden from users without the security profile feature', async () => {
    const sections = await resolveProfileSections([])

    expect(sections).toEqual([])
  })

  it('keeps the MFA sub-pages out of the sidebar', async () => {
    const sections = await resolveProfileSections(['security.profile.view'])
    const hrefs = sections.flatMap((section) => section.items.map((item) => item.href))

    expect(hrefs).not.toContain('/backend/profile/security/mfa')
  })
})

describe('security profile dropdown widget registration (GH #5746)', () => {
  it('maps the profile dropdown widget to menu:topbar:profile-dropdown and loads it once', async () => {
    const widgetEntry = {
      key: 'security:profile-dropdown-security-item:widget',
      moduleId: 'security',
      source: 'package' as const,
      widgetId: securityDropdownWidget.metadata.id,
      loader: async () => securityDropdownWidget,
    }
    registerCoreInjectionWidgets([widgetEntry])
    registerCoreInjectionTables([{ moduleId: 'security', table: injectionTable }], [widgetEntry])

    expect(injectionTable['menu:topbar:profile-dropdown']).toEqual([
      { widgetId: 'security.injection.profile-dropdown-security-item', priority: 500 },
    ])
    expect(injectionTable['menu:sidebar:profile']).toBeUndefined()

    const loaded = await loadInjectionDataWidgetsForSpot('menu:topbar:profile-dropdown')
    const matching = loaded.filter((w) => w.metadata.id === securityDropdownWidget.metadata.id)
    expect(matching).toHaveLength(1)
  })

  it('merges the dropdown item before sign-out and deduplicates repeated entries', () => {
    const dropdownItem = securityDropdownWidget.menuItems[0]
    const builtIn = [
      { id: 'change-password' },
      { id: 'theme-toggle', separator: true },
      { id: 'language' },
      { id: 'sign-out', separator: true },
    ]
    const merged = mergeMenuItems(builtIn, [dropdownItem, dropdownItem])
    const securityEntries = merged.filter((entry) => entry.href === '/backend/profile/security')

    expect(securityEntries).toHaveLength(1)
    expect(securityEntries[0].id).toBe('security-profile-security-mfa')
    expect(securityEntries[0].labelKey).toBe('security.menu.profile.securityMfa')
    const securityIdx = merged.findIndex((entry) => entry.id === 'security-profile-security-mfa')
    const signOutIdx = merged.findIndex((entry) => entry.id === 'sign-out')
    expect(securityIdx).toBe(signOutIdx - 1)
  })

  it('gates visibility on security.profile.view including wildcards', () => {
    const requiredFeatures = securityDropdownWidget.menuItems[0].features ?? []

    expect(hasAllFeatures([], requiredFeatures)).toBe(false)
    expect(hasAllFeatures(['auth.users.list'], requiredFeatures)).toBe(false)
    expect(hasAllFeatures(['security.profile.view'], requiredFeatures)).toBe(true)
    expect(hasAllFeatures(['security.*'], requiredFeatures)).toBe(true)
    expect(hasAllFeatures(['*'], requiredFeatures)).toBe(true)
  })

  it('removes dead and duplicate profile menu widget files', () => {
    const injectionDir = path.resolve(__dirname, '../widgets/injection')
    expect(existsSync(path.join(injectionDir, 'profile-dropdown-security-item.ts'))).toBe(false)
    expect(existsSync(path.join(injectionDir, 'profile-sidebar-security-item/widget.ts'))).toBe(false)
    expect(existsSync(path.join(injectionDir, 'profile-sections.ts'))).toBe(false)
    expect(existsSync(path.join(injectionDir, 'profile-dropdown-security-item/widget.ts'))).toBe(true)
  })
})
