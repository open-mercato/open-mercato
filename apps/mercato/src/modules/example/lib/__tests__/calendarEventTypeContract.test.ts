/** @jest-environment node */
import * as path from 'node:path'
import * as ts from 'typescript'
import {
  calendarEventBaseKindSchema,
  calendarEventTypeBehaviorSchema,
  calendarEventTypeDefinitionSchema,
  calendarEventTypeFieldsSchema,
  calendarEventTypePatchSchema,
  calendarEventTypeProvenanceSchema,
  createCalendarEventTypeRegistry,
  resetCalendarEventTypeRegistryForTests,
} from '@open-mercato/core/modules/customers/calendar-event-types'
import type { CalendarEventTypeRegistry } from '../calendarEventTypeContract'
import calendarVisitWidget from '../../widgets/injection/calendar-visit/widget'
import {
  baseKinds,
  behaviorKeys,
  definitionKeys,
  fieldKeys,
  locationOptions,
  patchKeys,
  peopleOptions,
  provenanceKeys,
  provenancePhases,
} from './__fixtures__/calendarEventTypeParity'

const FIXTURE = path.join(__dirname, '__fixtures__', 'calendarEventTypeParity.ts')
const APP_ROOT = path.join(__dirname, '..', '..', '..', '..', '..')
const TSCONFIG = path.join(APP_ROOT, 'tsconfig.json')
const PACKAGES_ROOT = path.join(APP_ROOT, '..', '..', 'packages')

function fixtureDiagnostics(): string[] {
  const config = ts.readConfigFile(TSCONFIG, ts.sys.readFile)
  const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, path.dirname(TSCONFIG))
  const program = ts.createProgram([FIXTURE], {
    ...parsed.options,
    noEmit: true,
    paths: {
      ...parsed.options.paths,
      '@open-mercato/core/*': [path.join(PACKAGES_ROOT, 'core', 'src', '*')],
      '@open-mercato/shared/*': [path.join(PACKAGES_ROOT, 'shared', 'src', '*')],
    },
  })
  const source = program.getSourceFile(FIXTURE)
  if (!source) throw new Error('[internal] fixture not found')
  return [...program.getSyntacticDiagnostics(source), ...program.getSemanticDiagnostics(source)].map((diagnostic) =>
    ts.flattenDiagnosticMessageText(diagnostic.messageText, ' '),
  )
}

function sorted(values: readonly string[]): string[] {
  return [...values].sort()
}

describe('example calendar event type contract with the customers module', () => {
  beforeEach(resetCalendarEventTypeRegistryForTests)
  afterEach(resetCalendarEventTypeRegistryForTests)

  it('compiles the local types against the owner types without drift', () => {
    expect(fixtureDiagnostics()).toEqual([])
  }, 120000)

  it('names the same keys and options as the owner schemas', () => {
    expect(sorted(calendarEventBaseKindSchema.options)).toEqual(sorted(Object.keys(baseKinds)))
    expect(sorted(Object.keys(calendarEventTypeFieldsSchema.shape))).toEqual(sorted(Object.keys(fieldKeys)))
    expect(sorted(calendarEventTypeFieldsSchema.shape.location.options)).toEqual(sorted(Object.keys(locationOptions)))
    expect(sorted(calendarEventTypeFieldsSchema.shape.people.options)).toEqual(sorted(Object.keys(peopleOptions)))
    expect(sorted(Object.keys(calendarEventTypeBehaviorSchema.shape))).toEqual(sorted(Object.keys(behaviorKeys)))
    expect(sorted(Object.keys(calendarEventTypeDefinitionSchema.shape))).toEqual(sorted(Object.keys(definitionKeys)))
    expect(sorted(Object.keys(calendarEventTypePatchSchema.shape))).toEqual(sorted(Object.keys(patchKeys)))
    expect(sorted(Object.keys(calendarEventTypeProvenanceSchema.shape))).toEqual(sorted(Object.keys(provenanceKeys)))
    expect(sorted(calendarEventTypeProvenanceSchema.shape.phase.options)).toEqual(sorted(Object.keys(provenancePhases)))
  })

  it('contributes definitions and patches the owner schemas accept', () => {
    for (const definition of calendarVisitWidget.eventTypes) {
      expect(calendarEventTypeDefinitionSchema.safeParse(definition).success).toBe(true)
    }
    for (const definition of Object.values(calendarVisitWidget.eventTypeOverrides ?? {})) {
      if (definition) expect(calendarEventTypeDefinitionSchema.safeParse(definition).success).toBe(true)
    }
    for (const patch of calendarVisitWidget.eventTypePatches ?? []) {
      expect(calendarEventTypePatchSchema.safeParse(patch).success).toBe(true)
    }
  })

  it('calls only registry methods the owner registry provides', () => {
    const ownerRegistry: CalendarEventTypeRegistry = createCalendarEventTypeRegistry()

    expect(typeof ownerRegistry.upsert).toBe('function')
    expect(typeof ownerRegistry.replace).toBe('function')
    expect(typeof ownerRegistry.patch).toBe('function')
  })
})
