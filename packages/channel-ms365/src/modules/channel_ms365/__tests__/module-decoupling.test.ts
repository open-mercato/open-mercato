/** @jest-environment node */

/**
 * Module decoupling for `channel_ms365` (spec § Migration & Backward
 * Compatibility → Module manifest). `customers` and `scheduler` are
 * `optionalRequires`: the module must load and answer with them disabled, so
 * no source file may import either statically, and both peers are reached only
 * through `tryResolve` (an unregistered service is "absent", a broken one is
 * an error).
 */

import { readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { asFunction, asValue, createContainer, InjectionMode } from 'awilix'

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: jest.fn(),
}))
jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(),
}))

import { metadata } from '../index'
import { resolveContactMatchService } from '../lib/contacts-route-support'
import { ensureContactsImportRetentionSchedule } from '../lib/contacts-import-retention-schedule'

const MODULE_ROOT = path.resolve(__dirname, '..')
const OPTIONAL_PEERS = ['customers', 'scheduler']

function listSourceFiles(dir: string): string[] {
  const files: string[] = []
  for (const entry of readdirSync(dir)) {
    if (entry === '__tests__' || entry === '__integration__' || entry === 'node_modules') continue
    const full = path.join(dir, entry)
    if (statSync(full).isDirectory()) files.push(...listSourceFiles(full))
    else if (/\.(ts|tsx)$/.test(entry)) files.push(full)
  }
  return files
}

const IMPORT_SPECIFIER = /(?:\bfrom\s+|\bimport\s*\(\s*|\brequire\s*\(\s*|^\s*import\s+)['"]([^'"]+)['"]/gm

function importSpecifiers(source: string): string[] {
  return Array.from(source.matchAll(IMPORT_SPECIFIER), (match) => match[1])
}

function targetsOptionalPeer(specifier: string): string | null {
  for (const peer of OPTIONAL_PEERS) {
    if (
      specifier.startsWith(`@open-mercato/core/modules/${peer}/`) ||
      specifier === `@open-mercato/core/modules/${peer}` ||
      specifier === `@open-mercato/${peer}` ||
      specifier.startsWith(`@open-mercato/${peer}/`)
    ) {
      return peer
    }
  }
  return null
}

describe('channel_ms365 module decoupling', () => {
  it('declares customers and scheduler as optional peers only', () => {
    expect(metadata.optionalRequires).toEqual(expect.arrayContaining(OPTIONAL_PEERS))
    for (const peer of OPTIONAL_PEERS) expect(metadata.requires).not.toContain(peer)
  })

  it('never imports an optional peer statically or dynamically', () => {
    const files = listSourceFiles(MODULE_ROOT)
    expect(files.length).toBeGreaterThan(0)
    const offenders: string[] = []
    for (const file of files) {
      for (const specifier of importSpecifiers(readFileSync(file, 'utf8'))) {
        const peer = targetsOptionalPeer(specifier)
        if (peer) offenders.push(`${path.relative(MODULE_ROOT, file)} → ${specifier}`)
      }
    }
    expect(offenders).toEqual([])
  })

  it('detects a peer import when one is present', () => {
    expect(
      importSpecifiers("import { x } from '@open-mercato/core/modules/customers/lib/contactMatch'\nconst y = await import('@open-mercato/scheduler')")
        .map(targetsOptionalPeer),
    ).toEqual(['customers', 'scheduler'])
  })

  it('treats an unregistered customerContactMatchService as absent (crm_unavailable)', () => {
    const container = createContainer({ injectionMode: InjectionMode.PROXY })
    expect(resolveContactMatchService(container)).toBeNull()
  })

  it('returns the registered match service', () => {
    const container = createContainer({ injectionMode: InjectionMode.PROXY })
    const service = { matchContacts: jest.fn(), filterLivePersonIds: jest.fn(), filterLiveCompanyIds: jest.fn() }
    container.register({ customerContactMatchService: asValue(service) })
    expect(resolveContactMatchService(container)).toBe(service)
  })

  it('does not mask a broken match service as an absent CRM', () => {
    const container = createContainer({ injectionMode: InjectionMode.PROXY })
    container.register({
      customerContactMatchService: asFunction(({ missingDependency }: { missingDependency: unknown }) => ({ missingDependency })),
    })
    expect(() => resolveContactMatchService(container)).toThrow()
  })

  it('skips the retention schedule when the scheduler is absent', async () => {
    const container = createContainer({ injectionMode: InjectionMode.PROXY })
    await expect(
      ensureContactsImportRetentionSchedule(container, {
        tenantId: '11111111-1111-4111-8111-111111111111',
        organizationId: '22222222-2222-4222-8222-222222222222',
      }),
    ).resolves.toBe('unavailable')
  })
})
