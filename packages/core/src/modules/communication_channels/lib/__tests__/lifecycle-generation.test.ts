import fs from 'node:fs'
import path from 'node:path'
import type { CommunicationChannel } from '../../data/entities'
import { bumpChannelLifecycleGeneration } from '../lifecycle-generation'

function makeChannel(overrides: Partial<CommunicationChannel> = {}): CommunicationChannel {
  return {
    id: '00000000-0000-4000-8000-000000000001',
    providerKey: 'google_calendar',
    channelType: 'calendar',
    displayName: 'Calendar',
    externalIdentifier: 'rep@example.com',
    credentialsRef: '00000000-0000-4000-8000-000000000099',
    isActive: true,
    status: 'connected',
    deletedAt: null,
    lifecycleGeneration: '0',
    tenantId: '00000000-0000-4000-8000-000000000010',
    organizationId: '00000000-0000-4000-8000-000000000020',
    ...overrides,
  } as CommunicationChannel
}

describe('bumpChannelLifecycleGeneration', () => {
  it('increments lifecycleGeneration when any tracked field changes', () => {
    const channel = makeChannel()
    expect(bumpChannelLifecycleGeneration(channel, { status: 'disconnected', isActive: false })).toBe(true)
    expect(channel.status).toBe('disconnected')
    expect(channel.isActive).toBe(false)
    expect(channel.lifecycleGeneration).toMatchObject({ sql: 'lifecycle_generation + 1' })

    expect(bumpChannelLifecycleGeneration(channel, { deletedAt: new Date('2026-12-15T00:00:00Z') })).toBe(true)
    expect(channel.lifecycleGeneration).toMatchObject({ sql: 'lifecycle_generation + 1' })

    expect(bumpChannelLifecycleGeneration(channel, { credentialsRef: null })).toBe(true)
    expect(channel.lifecycleGeneration).toMatchObject({ sql: 'lifecycle_generation + 1' })
  })

  it('does not increment when values are unchanged unless force: true', () => {
    const channel = makeChannel({ lifecycleGeneration: '4' })
    expect(bumpChannelLifecycleGeneration(channel, { status: 'connected', isActive: true })).toBe(false)
    expect(channel.lifecycleGeneration).toBe('4')

    expect(
      bumpChannelLifecycleGeneration(channel, { status: 'connected', isActive: true }, { force: true }),
    ).toBe(true)
    expect(channel.lifecycleGeneration).toMatchObject({ sql: 'lifecycle_generation + 1' })
  })
})

function collectTsFiles(dir: string): string[] {
  const results: string[] = []
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      if (entry.name === '__tests__' || entry.name === '__integration__' || entry.name === 'migrations') continue
      results.push(...collectTsFiles(full))
    } else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts')) {
      results.push(full)
    }
  }
  return results
}

describe('communication_channels lifecycle-write completeness scan', () => {
  const moduleRoot = path.resolve(__dirname, '../..')

  it('routes every CommunicationChannel lifecycle field mutation through bumpChannelLifecycleGeneration', () => {
    const files = collectTsFiles(moduleRoot)
    const exemptions = new Set([
      path.join(moduleRoot, 'lib', 'lifecycle-generation.ts'),
      path.join(moduleRoot, 'api', 'post', 'test-seed', 'route.ts'),
    ])
    const channelVarNames = '(?:channel|current|existing|locked|target|duplicate|ch|prev|restored)'
    const directAssignRe = new RegExp(
      `\\b${channelVarNames}\\.(status|isActive|deletedAt|credentialsRef)\\s*=[^=]`,
      'g',
    )

    const violations: string[] = []
    for (const file of files) {
      if (exemptions.has(file)) continue
      const content = fs.readFileSync(file, 'utf8')
      if (!content.includes('CommunicationChannel')) continue
      const lines = content.split('\n')
      lines.forEach((line, index) => {
        if (directAssignRe.test(line)) {
          violations.push(`${path.relative(moduleRoot, file)}:${index + 1}: ${line.trim()}`)
        }
        directAssignRe.lastIndex = 0
      })
    }

    expect(violations).toEqual([])
  })
})
