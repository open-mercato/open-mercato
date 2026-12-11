import { EventEmitter } from 'node:events'
import {
  hasPoolQueryObserver,
  instrumentClientQueries,
  observePoolQueries,
  readPoolQueryObserverErrorCount,
  readStatementText,
  registerPoolQueryObserver,
  type PoolQueryObserver,
} from '../poolQueryObserver'
import { isApmStubEnabled, resetApmStubFlagWarning } from '../apmStubFlag'

const flagWarnings: Array<{ message: string; fields?: Record<string, unknown> }> = []

jest.mock('../../logger', () => {
  const actual = jest.requireActual<typeof import('../../logger')>('../../logger')
  const spyLogger = {
    debug: () => {},
    info: () => {},
    warn: (message: string, fields?: Record<string, unknown>) => { flagWarnings.push({ message, fields }) },
    error: () => {},
    child: () => spyLogger,
  }
  return { ...actual, createLogger: () => spyLogger }
})

type Finished = { token: unknown; text: string | null; duration: number; failed: boolean }

function createRecordingObserver() {
  const started: number[] = []
  const finished: Finished[] = []
  const observer: PoolQueryObserver<string> = {
    queryStarted(startedAt) {
      started.push(startedAt)
      return `token-${started.length}`
    },
    queryFinished(token, text, startedAt, finishedAt, failed) {
      finished.push({ token, text, duration: finishedAt - startedAt, failed })
    },
  }
  return { observer, started, finished }
}

type ObservedTestClient = { query: (...args: unknown[]) => unknown }

function createPool() {
  const pool = new EventEmitter()
  const connect = (client: object): ObservedTestClient => {
    pool.emit('connect', client)
    return client as ObservedTestClient
  }
  return { pool, connect }
}

type SubmittableProbe = {
  submit: jest.Mock
  handleError: jest.Mock
  handleReadyForQuery: jest.Mock
  text: string
}

function createSubmittable(): SubmittableProbe {
  return {
    text: 'select * from cursor_source',
    submit: jest.fn(),
    handleError: jest.fn(() => 'handled-error'),
    handleReadyForQuery: jest.fn(() => 'handled-ready'),
  }
}

describe('isApmStubEnabled', () => {
  it.each([
    [undefined, false],
    ['', false],
    ['off', false],
    ['false', false],
    ['nonsense', false],
    ['on', true],
    ['true', true],
    ['1', true],
  ])('PERF_APM_STUB=%p -> %p', (raw, expected) => {
    expect(isApmStubEnabled(raw === undefined ? {} : { PERF_APM_STUB: raw })).toBe(expected)
  })

  it('warns once per process for an unrecognised non-empty value and stays off', () => {
    resetApmStubFlagWarning()
    flagWarnings.length = 0
    for (const raw of [undefined, '', '  ', 'on', 'off']) {
      isApmStubEnabled(raw === undefined ? {} : { PERF_APM_STUB: raw })
    }
    expect(flagWarnings).toEqual([])
    expect(isApmStubEnabled({ PERF_APM_STUB: 'onn' })).toBe(false)
    expect(isApmStubEnabled({ PERF_APM_STUB: 'onn' })).toBe(false)
    expect(flagWarnings).toEqual([
      { message: 'Unknown PERF_APM_STUB; the APM stub stays off', fields: { value: 'onn', allowed: 'on|off (or another boolean token)' } },
    ])
    resetApmStubFlagWarning()
  })
})

describe('readStatementText', () => {
  it('reads string and config statements', () => {
    expect(readStatementText(['select 1'])).toBe('select 1')
    expect(readStatementText([{ text: 'select 2', values: [] }])).toBe('select 2')
    expect(readStatementText([{ submit: () => {} }])).toBeNull()
    expect(readStatementText([])).toBeNull()
  })
})

describe('observePoolQueries without a registrant', () => {
  it('installs nothing on the pool and leaves client.query untouched', () => {
    expect(hasPoolQueryObserver()).toBe(false)
    const { pool, connect } = createPool()
    expect(observePoolQueries(pool)).toBe(false)
    expect(pool.listenerCount('connect')).toBe(0)
    const query = jest.fn()
    const client = connect({ query })
    expect(client.query).toBe(query)
  })
})

describe('observePoolQueries with a registrant', () => {
  let dispose: (() => void) | undefined

  afterEach(() => {
    dispose?.()
    dispose = undefined
  })

  function setup() {
    const recording = createRecordingObserver()
    dispose = registerPoolQueryObserver(recording.observer)
    const { pool, connect } = createPool()
    expect(observePoolQueries(pool)).toBe(true)
    return { ...recording, connect }
  }

  it('passes promise results through and records success', async () => {
    const { connect, finished } = setup()
    const rows = { rows: [{ id: 1 }] }
    const query = jest.fn(async () => rows)
    const client = connect({ query })
    expect(client.query).not.toBe(query)
    await expect(client.query('select 1', [1])).resolves.toBe(rows)
    expect(query).toHaveBeenCalledWith('select 1', [1])
    expect(finished).toEqual([{ token: 'token-1', text: 'select 1', duration: expect.any(Number), failed: false }])
  })

  it('passes promise rejections through unchanged and records failure', async () => {
    const { connect, finished } = setup()
    const failure = new Error('boom')
    const client = connect({ query: jest.fn(async () => { throw failure }) })
    await expect(client.query({ text: 'select broken' })).rejects.toBe(failure)
    expect(finished).toEqual([{ token: 'token-1', text: 'select broken', duration: expect.any(Number), failed: true }])
  })

  it('passes synchronous throws through and records failure', () => {
    const { connect, finished } = setup()
    const failure = new Error('sync')
    const client = connect({ query: jest.fn(() => { throw failure }) })
    expect(() => client.query('select 1')).toThrow(failure)
    expect(finished).toHaveLength(1)
    expect(finished[0].failed).toBe(true)
  })

  it('passes callback results and errors through unchanged', async () => {
    const { connect, finished } = setup()
    const rows = { rows: [] }
    const failure = new Error('callback failure')
    const query = jest.fn((text: string, values: unknown, callback: (error: Error | null, result?: unknown) => void) => {
      setImmediate(() => (text === 'fail' ? callback(failure) : callback(null, rows)))
      return undefined
    })
    const client = connect({ query })
    const success = await new Promise<unknown[]>((resolve) => {
      expect(client.query('select ok', [], (...args: unknown[]) => resolve(args))).toBeUndefined()
    })
    expect(success).toEqual([null, rows])
    const failed = await new Promise<unknown[]>((resolve) => client.query('fail', [], (...args: unknown[]) => resolve(args)))
    expect(failed).toEqual([failure])
    expect(finished.map((entry) => [entry.text, entry.failed])).toEqual([['select ok', false], ['fail', true]])
  })

  it('returns the same Submittable and records completion via its pg hooks', () => {
    const { connect, finished } = setup()
    const connection = { id: 'connection' }
    const query = jest.fn((submittable: SubmittableProbe) => {
      submittable.submit(connection)
      return submittable
    })
    const client = connect({ query })
    const submittable = createSubmittable()
    const originalReady = submittable.handleReadyForQuery
    expect(client.query(submittable)).toBe(submittable)
    expect(finished).toHaveLength(0)
    expect(submittable.handleReadyForQuery(connection)).toBe('handled-ready')
    expect(originalReady).toHaveBeenCalledWith(connection)
    expect(finished).toEqual([{ token: 'token-1', text: 'select * from cursor_source', duration: expect.any(Number), failed: false }])
  })

  it('records a failed Submittable once and keeps its error handling intact', () => {
    const { connect, finished } = setup()
    const client = connect({ query: jest.fn((submittable: SubmittableProbe) => submittable) })
    const submittable = createSubmittable()
    const originalError = submittable.handleError
    const originalReady = submittable.handleReadyForQuery
    client.query(submittable)
    const failure = new Error('cursor failed')
    expect(submittable.handleError(failure, 'connection')).toBe('handled-error')
    expect(submittable.handleReadyForQuery('connection')).toBe('handled-ready')
    expect(originalError).toHaveBeenCalledWith(failure, 'connection')
    expect(originalReady).toHaveBeenCalledWith('connection')
    expect(finished).toHaveLength(1)
    expect(finished[0].failed).toBe(true)
  })

  it('isolates observer exceptions and counts them', async () => {
    const before = readPoolQueryObserverErrorCount()
    dispose = registerPoolQueryObserver<null>({
      queryStarted() {
        throw new Error('observer start failed')
      },
      queryFinished() {},
    })
    const { pool, connect } = createPool()
    observePoolQueries(pool)
    const client = connect({ query: jest.fn(async () => 'started-fails') })
    await expect(client.query('select 1')).resolves.toBe('started-fails')
    dispose()

    dispose = registerPoolQueryObserver<null>({
      queryStarted: () => null,
      queryFinished() {
        throw new Error('observer finish failed')
      },
    })
    await expect(client.query('select 2')).resolves.toBe('started-fails')
    const failure = new Error('db failed')
    const failing = connect({ query: jest.fn(async () => { throw failure }) })
    await expect(failing.query('select 3')).rejects.toBe(failure)
    expect(readPoolQueryObserverErrorCount() - before).toBe(3)
  })

  it('wraps each client once and stops observing after unregistering', async () => {
    const { connect, finished } = setup()
    const query = jest.fn(async () => 'ok')
    const client = connect({ query })
    const wrapped = client.query
    instrumentClientQueries(client)
    expect(client.query).toBe(wrapped)
    dispose?.()
    dispose = undefined
    await client.query('select 1')
    expect(finished).toHaveLength(0)
    expect(query).toHaveBeenCalledTimes(1)
  })
})
