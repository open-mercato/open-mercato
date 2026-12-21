/** @jest-environment node */
import * as path from 'node:path'
import * as ts from 'typescript'
import {
  CUSTOMER_INTERACTION_TASK_TYPE as OWNER_TASK_TYPE,
  CUSTOMER_INTERACTION_TODO_ADAPTER_SOURCE as OWNER_TODO_ADAPTER_SOURCE,
  EXAMPLE_TODO_SOURCE as OWNER_EXAMPLE_TODO_SOURCE,
} from '@open-mercato/core/modules/customers/lib/interactionCompatibility'
import { customerInteractionReader } from '@open-mercato/core/modules/customers/services/customerInteractionReader'
import {
  CUSTOMER_INTERACTION_TASK_TYPE,
  CUSTOMER_INTERACTION_TODO_ADAPTER_SOURCE,
  EXAMPLE_TODO_LINK_SOURCE,
  resolveCustomerInteractionReader,
  type CustomerInteractionReader,
} from '../customerInteractions'

const ownerReaderAsBridgeContract: CustomerInteractionReader = customerInteractionReader

const FIXTURE = path.join(__dirname, '__fixtures__', 'customerInteractionReaderParity.ts')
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

describe('example customers sync contract with the customers module', () => {
  it('compiles the local reader shape against the customers-owned reader', () => {
    expect(fixtureDiagnostics()).toEqual([])
  }, 120000)

  it('names only methods the customers-owned reader provides', () => {
    expect(Object.keys(ownerReaderAsBridgeContract).sort()).toEqual([
      'findInteractionStatus',
      'findTodoLink',
      'listBusyIntervals',
      'listTodoLinks',
      'loadInteractionSnapshot',
      'loadInteractionSummaries',
    ])
  })

  it('keeps its local copies of the customers constants in step with the owner', () => {
    expect(CUSTOMER_INTERACTION_TASK_TYPE).toBe(OWNER_TASK_TYPE)
    expect(CUSTOMER_INTERACTION_TODO_ADAPTER_SOURCE).toBe(OWNER_TODO_ADAPTER_SOURCE)
    expect(EXAMPLE_TODO_LINK_SOURCE).toBe(OWNER_EXAMPLE_TODO_SOURCE)
  })

  it('resolves the reader softly from the container', () => {
    const resolve = jest.fn((name: string) => (name === 'customerInteractionReader' ? customerInteractionReader : undefined))

    expect(resolveCustomerInteractionReader({ resolve })).toBe(customerInteractionReader)
    expect(resolve).toHaveBeenCalledWith('customerInteractionReader', { allowUnregistered: true })
    expect(resolveCustomerInteractionReader({ resolve: () => undefined })).toBeUndefined()
  })
})
