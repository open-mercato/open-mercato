import { readdirSync, readFileSync, existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import {
  createModuleEvents,
  isOrganizationWidePortalEvent,
  isPortalBroadcastEvent,
} from '@open-mercato/shared/modules/events'

const packagesDir = resolve(__dirname, '../../..')
const ORGANIZATION_WIDE_EVENTS = ['example.todo_announcement.published']

function readEventDeclarations(): string[] {
  const moduleRoots = readdirSync(packagesDir)
    .map((packageName) => join(packagesDir, packageName, 'src', 'modules'))
    .concat(resolve(packagesDir, '../apps/mercato/src/modules'), join(packagesDir, 'create-app/template/src/modules'))
    .filter((root) => existsSync(root))
  return moduleRoots
    .flatMap((root) => readdirSync(root).map((moduleId) => join(root, moduleId, 'events.ts')))
    .filter((file) => existsSync(file))
    .map((file) => readFileSync(file, 'utf8'))
}

describe('portal event audience', () => {
  it('requires a recipient unless the definition opts into the whole organization', () => {
    createModuleEvents({
      moduleId: 'audience_test',
      events: [
        { id: 'audience_test.record.updated', label: 'Updated', portalBroadcast: true },
        { id: 'audience_test.record.announced', label: 'Announced', portalBroadcast: true, portalAudience: 'organization' },
        { id: 'audience_test.record.internal', label: 'Internal', portalAudience: 'organization' },
      ] as const,
    })

    expect(isPortalBroadcastEvent('audience_test.record.updated')).toBe(true)
    expect(isOrganizationWidePortalEvent('audience_test.record.updated')).toBe(false)
    expect(isOrganizationWidePortalEvent('audience_test.record.announced')).toBe(true)
    expect(isOrganizationWidePortalEvent('audience_test.record.internal')).toBe(false)
    expect(isOrganizationWidePortalEvent('audience_test.record.unknown')).toBe(false)
  })

  it('lists every shipped event that reaches all customers of an organization', () => {
    const declared = new Set<string>()
    for (const source of readEventDeclarations()) {
      for (const match of source.matchAll(/id:\s*'([^']+)'(?:(?!\bid:)[\s\S])*?portalAudience:\s*'organization'/g)) declared.add(match[1])
    }
    expect([...declared].sort()).toEqual(ORGANIZATION_WIDE_EVENTS)
  })
})
