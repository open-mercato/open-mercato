import { z } from 'zod'
import { commandRegistry, registerCommand, registerCommandLoaders } from '@open-mercato/shared/lib/commands'
import { createLogger } from '@open-mercato/shared/lib/logger'

jest.mock('@open-mercato/shared/lib/logger', () => {
  const mocked = {
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    child: jest.fn(),
  }
  mocked.child.mockImplementation(() => mocked)
  return { createLogger: jest.fn(() => mocked) }
})
const loggerDebug = createLogger('shared').debug as jest.Mock
const loggerWarn = createLogger('shared').warn as jest.Mock


describe('command registry registration', () => {
  const originalNodeEnv = process.env.NODE_ENV

  afterEach(() => {
    commandRegistry.clear()
    process.env.NODE_ENV = originalNodeEnv
    jest.restoreAllMocks()
  })

  it('keeps the first handler and warns once on duplicate command ids outside development', () => {
    process.env.NODE_ENV = 'production'
    loggerWarn.mockClear()
    const firstExecute = jest.fn(async () => 'first')

    registerCommand({ id: 'test.command.duplicate', execute: firstExecute })

    expect(() => {
      registerCommand({ id: 'test.command.duplicate', execute: jest.fn(async () => 'second') })
      registerCommand({ id: 'test.command.duplicate', execute: jest.fn(async () => 'third') })
    }).not.toThrow()

    expect(commandRegistry.get('test.command.duplicate')?.execute).toBe(firstExecute)
    expect(loggerWarn).toHaveBeenCalledTimes(1)
    expect(loggerWarn).toHaveBeenCalledWith(
      expect.stringContaining('registered more than once'),
      expect.objectContaining({ commandId: 'test.command.duplicate' }),
    )
  })

  it('keeps the first loader and warns once on duplicate loader registration outside development', async () => {
    process.env.NODE_ENV = 'production'
    loggerWarn.mockClear()
    const firstLoad = jest.fn(async () => {
      registerCommand({ id: 'test.loader.duplicate', execute: jest.fn() })
    })
    const secondLoad = jest.fn(async () => undefined)

    expect(() => {
      registerCommandLoaders([{ id: 'test.loader.duplicate', moduleId: 'test', key: 'test:commands:a', load: firstLoad }])
      registerCommandLoaders([{ id: 'test.loader.duplicate', moduleId: 'test', key: 'test:commands:a', load: secondLoad }])
      registerCommandLoaders([{ moduleId: 'test', key: 'test:commands:a', load: firstLoad }])
      registerCommandLoaders([{ moduleId: 'test', key: 'test:commands:a', load: secondLoad }])
    }).not.toThrow()

    await commandRegistry.load('test.loader.duplicate')
    expect(firstLoad).toHaveBeenCalled()
    expect(secondLoad).not.toHaveBeenCalled()
    expect(loggerWarn).toHaveBeenCalledTimes(2)
  })

  it('overwrites duplicate command ids in development to tolerate HMR re-evaluation', () => {
    process.env.NODE_ENV = 'development'
    loggerDebug.mockClear()
    const firstExecute = jest.fn(async () => 'first')
    const secondExecute = jest.fn(async () => 'second')

    registerCommand({
      id: 'test.command.hmr',
      execute: firstExecute,
    })

    registerCommand({
      id: 'test.command.hmr',
      execute: secondExecute,
    })

    expect(commandRegistry.get('test.command.hmr')?.execute).toBe(secondExecute)
    expect(loggerDebug).toHaveBeenCalledWith('Commands re-registered (this may occur during HMR)')
  })

  it('loads a command handler on demand from a registered loader', async () => {
    const execute = jest.fn(async () => ({ ok: true }))
    registerCommandLoaders([
      {
        moduleId: 'test',
        id: 'test.command.lazy',
        key: 'test:commands:lazy',
        load: async () => {
          registerCommand({
            id: 'test.command.lazy',
            execute,
          })
        },
      },
    ])

    expect(commandRegistry.get('test.command.lazy')).toBeNull()

    const handler = await commandRegistry.load('test.command.lazy')

    expect(handler?.execute).toBe(execute)
    expect(commandRegistry.get('test.command.lazy')?.execute).toBe(execute)
  })

  it('exposes exact lazy command IDs through list and has before loading', () => {
    registerCommandLoaders([
      {
        moduleId: 'test',
        id: 'test.command.lazy',
        key: 'test:commands:lazy',
        load: async () => {},
      },
      {
        moduleId: 'test',
        key: 'test:commands:fallback',
        load: async () => {},
      },
    ])

    expect(commandRegistry.has('test.command.lazy')).toBe(true)
    expect(commandRegistry.list()).toContain('test.command.lazy')
    expect(commandRegistry.list()).not.toContain('test:commands:fallback')
  })

  it('returns the outputSchema for a registered handler that declares one and null otherwise', () => {
    const outputSchema = z.object({ dealId: z.string().uuid() })

    registerCommand({
      id: 'test.command.with-output',
      execute: jest.fn(),
      outputSchema,
    })
    registerCommand({
      id: 'test.command.without-output',
      execute: jest.fn(),
    })

    expect(commandRegistry.outputSchemaOf('test.command.with-output')).toBe(outputSchema)
    expect(commandRegistry.outputSchemaOf('test.command.without-output')).toBeNull()
    expect(commandRegistry.outputSchemaOf('test.command.never-registered')).toBeNull()
  })

  it('does not trigger lazy loaders when resolving output schemas', () => {
    const load = jest.fn(async () => {})

    registerCommandLoaders([
      {
        moduleId: 'test',
        id: 'test.command.lazy-output',
        key: 'test:commands:lazy-output',
        load,
      },
    ])

    expect(commandRegistry.outputSchemaOf('test.command.lazy-output')).toBeNull()
    expect(load).not.toHaveBeenCalled()
  })

  it('loads sibling module command files with an exact lazy command', async () => {
    registerCommandLoaders([
      {
        moduleId: 'test',
        id: 'test.command.primary',
        key: 'test:commands:primary',
        load: async () => {
          registerCommand({
            id: 'test.command.primary',
            execute: async () => ({ ok: true }),
          })
        },
      },
      {
        moduleId: 'test',
        key: 'test:commands:sibling',
        load: async () => {
          registerCommand({
            id: 'test.command.sibling',
            execute: async () => ({ ok: true }),
          })
        },
      },
    ])

    await commandRegistry.load('test.command.primary')

    expect(commandRegistry.get('test.command.primary')).not.toBeNull()
    expect(commandRegistry.get('test.command.sibling')).not.toBeNull()
  })

  describe('development loader re-registration (#12447)', () => {
    const exactLoader = (load: () => Promise<unknown>) => ({
      moduleId: 'test',
      id: 'test.command.edited',
      key: 'test:commands:edited',
      load,
    })

    it('re-runs a re-registered exact loader so the edited module replaces the cached handler', async () => {
      process.env.NODE_ENV = 'development'
      const firstExecute = jest.fn(async () => ({ version: 1 }))
      const secondExecute = jest.fn(async () => ({ version: 2 }))
      registerCommandLoaders([exactLoader(async () => registerCommand({ id: 'test.command.edited', execute: firstExecute }))])
      expect((await commandRegistry.load('test.command.edited'))?.execute).toBe(firstExecute)

      registerCommandLoaders([exactLoader(async () => registerCommand({ id: 'test.command.edited', execute: secondExecute }))])

      expect((await commandRegistry.load('test.command.edited'))?.execute).toBe(secondExecute)
      expect(commandRegistry.get('test.command.edited')?.execute).toBe(secondExecute)
    })

    it('keeps the previous handler when the re-registered loader resolves a cached module', async () => {
      process.env.NODE_ENV = 'development'
      const execute = jest.fn(async () => ({ version: 1 }))
      registerCommandLoaders([exactLoader(async () => registerCommand({ id: 'test.command.edited', execute }))])
      await commandRegistry.load('test.command.edited')

      const cachedModuleLoad = jest.fn(async () => undefined)
      registerCommandLoaders([exactLoader(cachedModuleLoad)])

      expect((await commandRegistry.load('test.command.edited'))?.execute).toBe(execute)
      expect(cachedModuleLoad).toHaveBeenCalledTimes(1)
      await commandRegistry.load('test.command.edited')
      expect(cachedModuleLoad).toHaveBeenCalledTimes(1)
    })

    it('re-runs a re-registered fallback loader before returning a handler it registered', async () => {
      process.env.NODE_ENV = 'development'
      const registerFallback = (version: number) => registerCommandLoaders([
        {
          moduleId: 'test',
          key: 'test:commands:shared',
          load: async () => {
            registerCommand({ id: 'test.shared.a', execute: async () => ({ version }) })
            registerCommand({ id: 'test.shared.b', execute: async () => ({ version }) })
          },
        },
      ])
      registerFallback(1)
      await commandRegistry.load('test.shared.a')

      registerFallback(2)

      const handlerA = await commandRegistry.load('test.shared.a')
      const handlerB = await commandRegistry.load('test.shared.b')
      expect(await handlerA?.execute({}, {} as never)).toEqual({ version: 2 })
      expect(await handlerB?.execute({}, {} as never)).toEqual({ version: 2 })
    })

    it('does not re-run loaders that were never re-registered', async () => {
      process.env.NODE_ENV = 'development'
      const load = jest.fn(async () => registerCommand({ id: 'test.command.edited', execute: jest.fn() }))
      registerCommandLoaders([exactLoader(load)])

      await commandRegistry.load('test.command.edited')
      await commandRegistry.load('test.command.edited')

      expect(load).toHaveBeenCalledTimes(1)
    })

    it('keeps serving the first loaded handler outside development', async () => {
      process.env.NODE_ENV = 'production'
      const firstExecute = jest.fn(async () => ({ version: 1 }))
      const secondLoad = jest.fn(async () => registerCommand({ id: 'test.command.edited', execute: jest.fn() }))
      registerCommandLoaders([exactLoader(async () => registerCommand({ id: 'test.command.edited', execute: firstExecute }))])
      await commandRegistry.load('test.command.edited')

      registerCommandLoaders([exactLoader(secondLoad)])

      expect((await commandRegistry.load('test.command.edited'))?.execute).toBe(firstExecute)
      expect(secondLoad).not.toHaveBeenCalled()
    })
  })
})

describe('command ids of renamed modules', () => {
  afterEach(() => {
    commandRegistry.clear()
  })

  it('resolves a legacy command id stored in the audit log to the renamed handler', async () => {
    const execute = jest.fn(async () => 'set')
    registerCommand({ id: 'ledger_dimensions.dimensions.set', execute })

    expect(commandRegistry.has('journal_entry_line_dimensions.dimensions.set')).toBe(true)
    expect(commandRegistry.get('journal_entry_line_dimensions.dimensions.set')?.id).toBe('ledger_dimensions.dimensions.set')
    expect((await commandRegistry.load('journal_entry_line_dimensions.dimensions.set'))?.id).toBe('ledger_dimensions.dimensions.set')
    expect(commandRegistry.get('journal_entry_line_dimensions_extra.dimensions.set')).toBeNull()
  })

  it('loads the renamed handler lazily through its exact loader', async () => {
    const load = jest.fn(async () => {
      registerCommand({ id: 'ledger_dimensions.dimensions.set', execute: jest.fn(async () => 'set') })
    })
    registerCommandLoaders([{ id: 'ledger_dimensions.dimensions.set', moduleId: 'ledger_dimensions', load }])

    expect(commandRegistry.has('journal_entry_line_dimensions.dimensions.set')).toBe(true)
    expect((await commandRegistry.load('journal_entry_line_dimensions.dimensions.set'))?.id).toBe('ledger_dimensions.dimensions.set')
    expect(load).toHaveBeenCalledTimes(1)
  })
})
