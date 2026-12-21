import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { resolvePageRouteMetadata } from '@open-mercato/shared/modules/registry'
import { buildAdminNav, buildProfileSections } from '@open-mercato/ui/backend/utils/nav'
import { metadata as securityProfileMetadata } from '@open-mercato/enterprise/modules/security/backend/profile/security/page.meta'
import { metadata as mfaMetadata } from '@open-mercato/enterprise/modules/security/backend/profile/security/mfa/page.meta'
import { injectionTable } from '@open-mercato/enterprise/modules/security/widgets/injection-table'

const securityModule = [
  {
    id: 'security',
    backendRoutes: [
      resolvePageRouteMetadata('/backend/profile/security', securityProfileMetadata),
      resolvePageRouteMetadata('/backend/profile/security/mfa', mfaMetadata),
    ],
  },
]

const LOCALES = ['de', 'en', 'es', 'ko', 'pl'] as const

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
  // Regression for GH #5594: route discovery owns the /backend/profile/security sidebar entry.
  it('reaches the profile sidebar under the shared account section', async () => {
    const sections = await resolveProfileSections(['security.profile.view'])

    expect(sections.map((section) => section.id)).toEqual(['profile.sections.account'])
    expect(sections[0].items.map((item) => item.href)).toEqual(['/backend/profile/security'])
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

describe('security profile menu cleanup (GH #5746)', () => {
  it('does not register duplicate profile menu injection widgets', () => {
    expect(injectionTable['menu:topbar:profile-dropdown']).toBeUndefined()
    expect(injectionTable['menu:sidebar:profile']).toBeUndefined()
  })

  it('removes all dead and duplicate profile menu widget files', () => {
    const injectionDir = path.resolve(__dirname, '../widgets/injection')
    expect(existsSync(path.join(injectionDir, 'profile-dropdown-security-item.ts'))).toBe(false)
    expect(existsSync(path.join(injectionDir, 'profile-dropdown-security-item/widget.ts'))).toBe(false)
    expect(existsSync(path.join(injectionDir, 'profile-sidebar-security-item/widget.ts'))).toBe(false)
    expect(existsSync(path.join(injectionDir, 'profile-sections.ts'))).toBe(false)
  })

  it('drops the unused security.menu.profile.securityMfa key and keeps built-in Security & MFA overrides in sync', () => {
    const i18nDir = path.resolve(__dirname, '../i18n')
    for (const locale of LOCALES) {
      const messages = JSON.parse(readFileSync(path.join(i18nDir, `${locale}.json`), 'utf8')) as Record<string, string>
      expect(messages['security.menu.profile.securityMfa']).toBeUndefined()
      expect(messages['ui.profileMenu.changePassword']).toBe(messages['security.profile.pageTitle'])
      expect(messages['auth.changePassword.title']).toBe(messages['security.profile.pageTitle'])
    }
  })
})
