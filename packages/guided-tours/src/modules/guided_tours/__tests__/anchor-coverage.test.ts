import fs from 'node:fs'
import path from 'node:path'
import {
  anchorIdRule,
  anchorLiteralRule,
  collectBackendRoutes,
  collectModuleSourceTexts,
  flattenLocaleKeys,
  hasAnchorLiteral,
  parseClientBroadcastEvents,
  runCoverageRules,
  tourAnchorAndRouteRule,
  tourEventBroadcastRule,
  tourLocaleKeyRule,
  type CoverageAnchor,
  type CoverageInput,
  type CoverageModule,
  type CoverageTour,
} from '../lib/anchor-coverage'

const repoRoot = path.resolve(__dirname, '../../../../../..')

type ModuleRootEntry = { moduleId: string; moduleRoot: string }

function discoverModuleRoots(): ModuleRootEntry[] {
  const roots: ModuleRootEntry[] = []
  const collect = (modulesDir: string) => {
    if (!fs.existsSync(modulesDir)) return
    for (const entry of fs.readdirSync(modulesDir, { withFileTypes: true })) {
      if (entry.isDirectory()) roots.push({ moduleId: entry.name, moduleRoot: path.join(modulesDir, entry.name) })
    }
  }
  const packagesDir = path.join(repoRoot, 'packages')
  for (const pkg of fs.readdirSync(packagesDir, { withFileTypes: true })) {
    if (pkg.isDirectory()) collect(path.join(packagesDir, pkg.name, 'src', 'modules'))
  }
  collect(path.join(repoRoot, 'apps', 'mercato', 'src', 'modules'))
  return roots
}

function loadLocaleKeys(moduleRoot: string): Set<string> {
  const localeFile = path.join(moduleRoot, 'i18n', 'en.json')
  if (!fs.existsSync(localeFile)) return new Set()
  return flattenLocaleKeys(JSON.parse(fs.readFileSync(localeFile, 'utf8')))
}

function loadExport<T>(file: string, exportName: string): T[] {
  if (!fs.existsSync(file)) return []
  const loaded = require(file) as Record<string, unknown>
  const value = loaded[exportName]
  return Array.isArray(value) ? (value as T[]) : []
}

function loadRepoInput(): CoverageInput {
  const modules: CoverageModule[] = []
  const backendRoutes = new Set<string>()
  const clientBroadcastEvents = new Set<string>()
  for (const { moduleId, moduleRoot } of discoverModuleRoots()) {
    for (const route of collectBackendRoutes(moduleRoot, moduleId)) backendRoutes.add(route)
    const eventsFile = path.join(moduleRoot, 'events.ts')
    if (fs.existsSync(eventsFile)) {
      for (const id of parseClientBroadcastEvents(fs.readFileSync(eventsFile, 'utf8'))) clientBroadcastEvents.add(id)
    }
    const anchors = loadExport<CoverageAnchor>(path.join(moduleRoot, 'tour-anchors.ts'), 'tourAnchors')
    const tours = loadExport<CoverageTour>(path.join(moduleRoot, 'guided-tours.ts'), 'guidedTours')
    if (anchors.length === 0 && tours.length === 0) continue
    modules.push({
      moduleId,
      anchors,
      tours,
      sourceTexts: collectModuleSourceTexts(moduleRoot),
      localeKeys: loadLocaleKeys(moduleRoot),
    })
  }
  return { modules, backendRoutes, clientBroadcastEvents }
}

function syntheticInput(overrides: Partial<CoverageModule> = {}, routes: string[] = ['/backend/demo/items/:id']): CoverageInput {
  return {
    modules: [
      {
        moduleId: 'demo',
        anchors: [{ id: 'demo.items.row', routes: ['/backend/demo/items/:id'] }],
        tours: [
          {
            id: 'demo.first-run',
            titleKey: 'demo.tour.title',
            steps: [{ anchor: 'demo.items.row', route: '/backend/demo/items/:id', titleKey: 'demo.tour.step', bodyKey: 'demo.tour.body' }],
          },
        ],
        sourceTexts: ['<div data-tour="demo.items.row" />'],
        localeKeys: new Set(['demo.tour.title', 'demo.tour.step', 'demo.tour.body']),
        ...overrides,
      },
    ],
    backendRoutes: new Set(routes),
  }
}

function eventTours(event: string): CoverageTour[] {
  return [
    {
      id: 'demo.first-run',
      titleKey: 'demo.tour.title',
      steps: [{ anchor: 'demo.items.row', titleKey: 'demo.tour.step', advanceOn: { type: 'event', event } }],
    },
  ]
}

describe('anchor coverage gate (repository)', () => {
  const input = loadRepoInput()

  it('discovers the anchored modules', () => {
    const ids = input.modules.map((mod) => mod.moduleId)
    expect(ids).toEqual(expect.arrayContaining(['planner', 'workflows', 'customers']))
  })

  it('declares the workflows first-run tour with a broadcast event step', () => {
    const workflows = input.modules.find((mod) => mod.moduleId === 'workflows')
    expect(workflows?.tours.map((tour) => tour.id)).toContain('workflows.first-run')
    expect(input.clientBroadcastEvents?.has('workflows.instance.started')).toBe(true)
  })

  it('satisfies every coverage rule', () => {
    expect(runCoverageRules(input)).toEqual([])
  })
})

describe('anchor coverage gate (helper)', () => {
  it('passes a consistent synthetic fixture', () => {
    expect(runCoverageRules(syntheticInput())).toEqual([])
  })

  it('accepts all three literal forms with either quote style', () => {
    expect(hasAnchorLiteral('demo.items.row', ['data-tour="demo.items.row"'])).toBe(true)
    expect(hasAnchorLiteral('demo.items.row', ["tourAnchorProps('demo.items.row', { id }"])).toBe(true)
    expect(hasAnchorLiteral('demo.items.row', ['tourAnchorProps("demo.items.row")'])).toBe(true)
    expect(hasAnchorLiteral('demo.items.row', ["tourAnchor={{ anchor: 'demo.items.row' }}"])).toBe(true)
    expect(hasAnchorLiteral('demo.items.row', ['const id = "demo.items.row"'])).toBe(false)
  })

  it('fails when an anchor has no literal in the source tree', () => {
    const violations = anchorLiteralRule(syntheticInput({ sourceTexts: ['<div />'] }))
    expect(violations).toEqual([expect.stringContaining('demo.items.row')])
  })

  it('fails on a malformed anchor id', () => {
    const violations = anchorIdRule(syntheticInput({ anchors: [{ id: 'Demo.row', routes: ['/backend/demo/items/:id'] }] }))
    expect(violations.length).toBeGreaterThan(0)
  })

  it('fails when the first segment is not the declaring module id', () => {
    const violations = anchorIdRule(syntheticInput({ anchors: [{ id: 'other.items.row', routes: ['/backend/demo/items/:id'] }] }))
    expect(violations).toEqual([expect.stringContaining('declaring module id')])
  })

  it('fails on duplicate ids across modules', () => {
    const base = syntheticInput()
    const duplicate: CoverageModule = { ...base.modules[0], moduleId: 'other' }
    const violations = anchorIdRule({ ...base, modules: [...base.modules, duplicate] })
    expect(violations.some((message) => message.includes('already declared'))).toBe(true)
  })

  it('fails when a tour step references an unknown anchor', () => {
    const tours: CoverageTour[] = [
      { id: 'demo.first-run', titleKey: 'demo.tour.title', steps: [{ anchor: 'demo.items.missing', titleKey: 'demo.tour.step' }] },
    ]
    const violations = tourAnchorAndRouteRule(syntheticInput({ tours }))
    expect(violations).toEqual([expect.stringContaining('demo.items.missing')])
  })

  it('fails when an anchor route or step route is not in the manifest', () => {
    const violations = tourAnchorAndRouteRule(syntheticInput({}, ['/backend/demo/other']))
    expect(violations).toHaveLength(2)
  })

  it('matches routes regardless of parameter names', () => {
    expect(tourAnchorAndRouteRule(syntheticInput({}, ['/backend/demo/items/:itemId']))).toEqual([])
  })

  it('fails when a tour key is missing from the en locale', () => {
    const violations = tourLocaleKeyRule(syntheticInput({ localeKeys: new Set(['demo.tour.title']) }))
    expect(violations).toHaveLength(2)
  })

  it('accepts an event step bound to a clientBroadcast event', () => {
    const tours = eventTours('demo.thing.created')
    const input = { ...syntheticInput({ tours }), clientBroadcastEvents: new Set(['demo.thing.created']) }
    expect(tourEventBroadcastRule(input)).toEqual([])
  })

  it('fails when the event step references an unknown event', () => {
    const input = { ...syntheticInput({ tours: eventTours('demo.thing.created') }), clientBroadcastEvents: new Set<string>() }
    expect(tourEventBroadcastRule(input)).toEqual([expect.stringContaining('demo.thing.created')])
  })

  it('fails when the event is declared without clientBroadcast', () => {
    const declared = parseClientBroadcastEvents(
      "export const events = [{ id: 'demo.thing.created', label: 'Created' }, { id: 'demo.thing.seen', label: 'Seen', clientBroadcast: true }]",
    )
    expect(declared).toEqual(['demo.thing.seen'])
    const input = { ...syntheticInput({ tours: eventTours('demo.thing.created') }), clientBroadcastEvents: new Set(declared) }
    expect(tourEventBroadcastRule(input)).toHaveLength(1)
  })

  it('flattens nested locale files', () => {
    const keys = flattenLocaleKeys({ demo: { tour: { title: 'x' } }, 'flat.key': 'y' })
    expect(keys.has('demo.tour.title')).toBe(true)
    expect(keys.has('flat.key')).toBe(true)
  })
})
