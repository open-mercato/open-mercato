import { createRequire } from 'node:module'
import { isAbsolute } from 'node:path'
import { Worker } from 'node:worker_threads'

export const DEFAULT_DOCX_WORKER_MAX_CONCURRENCY = 2
export const DEFAULT_DOCX_WORKER_MAX_QUEUE = 4
export const DEFAULT_DOCX_WORKER_ACQUIRE_TIMEOUT_MS = 2_000
export const DEFAULT_DOCX_WORKER_TIMEOUT_MS = 10_000
export const DEFAULT_DOCX_WORKER_MAX_OUTPUT_CHARS = 4_000_000
export const DOCX_WORKER_RESOURCE_LIMITS = Object.freeze({
  maxOldGenerationSizeMb: 128,
  maxYoungGenerationSizeMb: 32,
  stackSizeMb: 4,
})

const DOCX_EXTRACTION_OVERLOADED_MARKER = Symbol.for('open-mercato.attachments.docxWorker.overloaded')
const DOCX_EXTRACTION_TIMEOUT_MARKER = Symbol.for('open-mercato.attachments.docxWorker.timeout')
const DOCX_EXTRACTION_OUTPUT_TOO_LARGE_MARKER = Symbol.for('open-mercato.attachments.docxWorker.outputTooLarge')
const DOCX_EXTRACTION_ABORTED_MARKER = Symbol.for('open-mercato.attachments.docxWorker.aborted')
const DOCX_EXTRACTION_FAILED_MARKER = Symbol.for('open-mercato.attachments.docxWorker.failed')

export class DocxExtractionOverloadedError extends Error {
  readonly [DOCX_EXTRACTION_OVERLOADED_MARKER] = true
  constructor() {
    super('DOCX extraction worker pool is at capacity')
    this.name = 'DocxExtractionOverloadedError'
  }
}

export class DocxExtractionTimeoutError extends Error {
  readonly [DOCX_EXTRACTION_TIMEOUT_MARKER] = true
  constructor(readonly timeoutMs: number) {
    super(`DOCX extraction timed out after ${timeoutMs}ms`)
    this.name = 'DocxExtractionTimeoutError'
  }
}

export class DocxExtractionOutputTooLargeError extends Error {
  readonly [DOCX_EXTRACTION_OUTPUT_TOO_LARGE_MARKER] = true
  constructor(readonly outputChars: number, readonly maxChars: number) {
    super(`DOCX extraction output exceeded ${maxChars} characters (${outputChars})`)
    this.name = 'DocxExtractionOutputTooLargeError'
  }
}

export class DocxExtractionAbortedError extends Error {
  readonly [DOCX_EXTRACTION_ABORTED_MARKER] = true
  constructor() {
    super('DOCX extraction was aborted')
    this.name = 'DocxExtractionAbortedError'
  }
}

export class DocxExtractionFailedError extends Error {
  readonly [DOCX_EXTRACTION_FAILED_MARKER] = true
  constructor(options: { cause?: unknown } = {}) {
    super('DOCX extraction failed', options)
    this.name = 'DocxExtractionFailedError'
  }
}

function hasErrorMarker(error: unknown, marker: symbol): boolean {
  return Boolean(error && typeof error === 'object' && (error as Record<symbol, unknown>)[marker] === true)
}

export const isDocxExtractionOverloadedError = (error: unknown): boolean => (
  error instanceof DocxExtractionOverloadedError || hasErrorMarker(error, DOCX_EXTRACTION_OVERLOADED_MARKER)
)
export const isDocxExtractionTimeoutError = (error: unknown): boolean => (
  error instanceof DocxExtractionTimeoutError || hasErrorMarker(error, DOCX_EXTRACTION_TIMEOUT_MARKER)
)
export const isDocxExtractionOutputTooLargeError = (error: unknown): boolean => (
  error instanceof DocxExtractionOutputTooLargeError || hasErrorMarker(error, DOCX_EXTRACTION_OUTPUT_TOO_LARGE_MARKER)
)
export const isDocxExtractionAbortedError = (error: unknown): boolean => (
  error instanceof DocxExtractionAbortedError || hasErrorMarker(error, DOCX_EXTRACTION_ABORTED_MARKER)
)
export const isDocxExtractionFailedError = (error: unknown): boolean => (
  error instanceof DocxExtractionFailedError || hasErrorMarker(error, DOCX_EXTRACTION_FAILED_MARKER)
)

export function resolveDocxExtractionTimeoutMs(): number {
  const raw = process.env.OM_ATTACHMENT_DOCX_EXTRACTION_TIMEOUT_MS
  if (raw === undefined || raw.trim() === '') return DEFAULT_DOCX_WORKER_TIMEOUT_MS
  const parsed = Number(raw)
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : DEFAULT_DOCX_WORKER_TIMEOUT_MS
}

export type DocxExtractionMode = 'rawText' | 'html'

export interface DocxExtractionWorker {
  on(event: 'message', listener: (message: unknown) => void): unknown
  on(event: 'error', listener: (error: Error) => void): unknown
  on(event: 'exit', listener: (code: number) => void): unknown
  terminate(): Promise<number>
}

export type DocxExtractionWorkerFactoryInput = {
  mode: DocxExtractionMode
  buffer: Uint8Array
  maxOutputChars: number
  modulePath: string | null
  moduleSpecifier: string
  requireFrom: string
}

export type DocxExtractionWorkerFactory = (
  input: DocxExtractionWorkerFactoryInput,
  transferList: Array<ArrayBuffer>,
) => DocxExtractionWorker

export type DocxExtractionRunnerOptions = {
  maxConcurrency?: number
  maxQueue?: number
  acquireTimeoutMs?: number
  timeoutMs?: number
  maxOutputChars?: number
}

export type DocxExtractionRunnerDeps = {
  workerFactory?: DocxExtractionWorkerFactory
  modulePath?: string | null
}

export type DocxExtractionCallOptions = {
  timeoutMs?: number
  maxOutputChars?: number
  signal?: AbortSignal
}

/**
 * Standalone CommonJS source evaluated inside a fresh `node:worker_threads`
 * Worker so DOCX XML parsing (`mammoth` / `@xmldom/xmldom`) runs off the main
 * event loop with bounded heap limits and a hard termination deadline.
 */
const DOCX_EXTRACTION_WORKER_SOURCE = String.raw`
const { parentPort, workerData } = require('node:worker_threads')

;(async () => {
  const imported = typeof workerData.modulePath === 'string'
    ? require(workerData.modulePath)
    : require('node:module').createRequire(workerData.requireFrom)(workerData.moduleSpecifier)
  const mammoth = imported && typeof imported.extractRawText === 'function'
    ? imported
    : imported && imported.default
  if (!mammoth || typeof mammoth.extractRawText !== 'function' || typeof mammoth.convertToHtml !== 'function') {
    throw new Error('[internal] mammoth export is not callable')
  }

  const bytes = workerData.buffer
  const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  let value
  if (workerData.mode === 'html') {
    const result = await mammoth.convertToHtml(
      { buffer },
      {
        externalFileAccess: false,
        convertImage: mammoth.images.imgElement(async () => ({ src: '' })),
      },
    )
    value = typeof result?.value === 'string' ? result.value : ''
    if (value.length > workerData.maxOutputChars) {
      parentPort.postMessage({ type: 'overflow', length: value.length })
      parentPort.close()
      return
    }
  } else {
    const result = await mammoth.extractRawText({ buffer })
    value = typeof result?.value === 'string' ? result.value : ''
    if (value.length > workerData.maxOutputChars) {
      value = value.slice(0, workerData.maxOutputChars)
    }
  }

  parentPort.postMessage({ type: 'done', value })
  parentPort.close()
})().catch((error) => {
  parentPort.postMessage({
    type: 'error',
    message: error && typeof error.message === 'string' ? error.message : 'DOCX extraction failed',
  })
  parentPort.close()
})
`

const requireFromHere = createRequire(import.meta.url)

function defaultWorkerFactory(
  input: DocxExtractionWorkerFactoryInput,
  transferList: Array<ArrayBuffer>,
): DocxExtractionWorker {
  return new Worker(DOCX_EXTRACTION_WORKER_SOURCE, {
    eval: true,
    workerData: input,
    transferList,
    resourceLimits: DOCX_WORKER_RESOURCE_LIMITS,
    execArgv: process.execArgv.filter((arg) => !arg.startsWith('--input-type')),
  })
}

function resolveMammothModuleReference(): Pick<
  DocxExtractionWorkerFactoryInput,
  'modulePath' | 'moduleSpecifier' | 'requireFrom'
> {
  // Keep static resolution for bundler dependency tracing while falling back to
  // runtime module resolution inside the worker when a bundler rewrites paths.
  let tracedPath: unknown = null
  try {
    tracedPath = requireFromHere.resolve('mammoth')
  } catch {
    tracedPath = null
  }
  return {
    modulePath: typeof tracedPath === 'string' && isAbsolute(tracedPath) ? tracedPath : null,
    moduleSpecifier: 'mammoth',
    requireFrom: import.meta.url,
  }
}

export function createDocxExtractionRunner(
  options: DocxExtractionRunnerOptions = {},
  deps: DocxExtractionRunnerDeps = {},
) {
  const maxConcurrency = options.maxConcurrency ?? DEFAULT_DOCX_WORKER_MAX_CONCURRENCY
  const maxQueue = options.maxQueue ?? DEFAULT_DOCX_WORKER_MAX_QUEUE
  const acquireTimeoutMs = options.acquireTimeoutMs ?? DEFAULT_DOCX_WORKER_ACQUIRE_TIMEOUT_MS
  const defaultMaxOutputChars = options.maxOutputChars ?? DEFAULT_DOCX_WORKER_MAX_OUTPUT_CHARS
  const workerFactory = deps.workerFactory ?? defaultWorkerFactory

  let active = 0
  const waiters: Array<{
    resolve: (release: () => void) => void
    reject: (error: Error) => void
    timer: ReturnType<typeof setTimeout>
    cleanupAbort: () => void
  }> = []

  const grant = (): (() => void) => {
    active += 1
    let released = false
    return () => {
      if (released) return
      released = true
      active -= 1
      const waiter = waiters.shift()
      if (!waiter) return
      clearTimeout(waiter.timer)
      waiter.cleanupAbort()
      waiter.resolve(grant())
    }
  }

  const acquire = async (signal?: AbortSignal): Promise<() => void> => {
    if (signal?.aborted) throw new DocxExtractionAbortedError()
    if (active < maxConcurrency) return grant()
    if (waiters.length >= maxQueue) throw new DocxExtractionOverloadedError()
    return await new Promise<() => void>((resolve, reject) => {
      const onAbort = () => {
        const index = waiters.indexOf(waiter)
        if (index >= 0) waiters.splice(index, 1)
        clearTimeout(waiter.timer)
        waiter.cleanupAbort()
        reject(new DocxExtractionAbortedError())
      }
      const cleanupAbort = () => {
        signal?.removeEventListener('abort', onAbort)
      }
      const waiter = {
        resolve,
        reject,
        cleanupAbort,
        timer: setTimeout(() => {
          const index = waiters.indexOf(waiter)
          if (index >= 0) waiters.splice(index, 1)
          cleanupAbort()
          reject(new DocxExtractionOverloadedError())
        }, acquireTimeoutMs),
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      waiters.push(waiter)
    })
  }

  const runWorker = (
    mode: DocxExtractionMode,
    inputBuffer: Buffer | Uint8Array,
    callOptions: DocxExtractionCallOptions = {},
  ): Promise<string> => new Promise((resolve, reject) => {
    const signal = callOptions.signal
    if (signal?.aborted) {
      reject(new DocxExtractionAbortedError())
      return
    }

    const timeoutMs = callOptions.timeoutMs ?? options.timeoutMs ?? resolveDocxExtractionTimeoutMs()
    const maxOutputChars = callOptions.maxOutputChars ?? defaultMaxOutputChars
    const copy = new Uint8Array(inputBuffer.byteLength)
    copy.set(inputBuffer)

    let worker: DocxExtractionWorker
    try {
      const moduleReference = deps.modulePath === undefined
        ? resolveMammothModuleReference()
        : { modulePath: deps.modulePath, moduleSpecifier: 'mammoth', requireFrom: import.meta.url }
      worker = workerFactory(
        {
          mode,
          buffer: copy,
          maxOutputChars,
          ...moduleReference,
        },
        [copy.buffer],
      )
    } catch (error) {
      reject(new DocxExtractionFailedError({ cause: error }))
      return
    }

    let settled = false
    const onAbort = () => {
      terminateAndReject(new DocxExtractionAbortedError())
    }
    const cleanup = () => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
    }
    const terminateAndReject = (error: Error) => {
      if (settled) return
      settled = true
      cleanup()
      void worker.terminate().catch(() => undefined).then(() => reject(error))
    }
    const terminateAndResolve = (value: string) => {
      if (settled) return
      settled = true
      cleanup()
      void worker.terminate().catch(() => undefined).then(() => resolve(value))
    }

    const timer = setTimeout(() => {
      terminateAndReject(new DocxExtractionTimeoutError(timeoutMs))
    }, timeoutMs)

    signal?.addEventListener('abort', onAbort, { once: true })

    worker.on('message', (message) => {
      if (settled || !message || typeof message !== 'object') return
      const record = message as Record<string, unknown>
      if (record.type === 'overflow') {
        const reportedLength = typeof record.length === 'number' && Number.isFinite(record.length)
          ? record.length
          : maxOutputChars + 1
        terminateAndReject(new DocxExtractionOutputTooLargeError(reportedLength, maxOutputChars))
        return
      }
      if (record.type === 'error') {
        const messageText = typeof record.message === 'string'
          ? record.message
          : 'DOCX worker reported an unknown extraction failure'
        terminateAndReject(new DocxExtractionFailedError({ cause: new Error(messageText) }))
        return
      }
      if (record.type === 'done' && typeof record.value === 'string') {
        if (mode === 'html' && record.value.length > maxOutputChars) {
          terminateAndReject(new DocxExtractionOutputTooLargeError(record.value.length, maxOutputChars))
          return
        }
        terminateAndResolve(record.value)
        return
      }
      terminateAndReject(new DocxExtractionFailedError({ cause: new Error('Invalid worker response') }))
    })

    worker.on('error', (error) => terminateAndReject(new DocxExtractionFailedError({ cause: error })))
    worker.on('exit', (code) => {
      if (!settled) {
        terminateAndReject(
          new DocxExtractionFailedError({ cause: new Error(`DOCX worker exited with code ${code}`) }),
        )
      }
    })
  })

  const execute = async (
    mode: DocxExtractionMode,
    buffer: Buffer | Uint8Array,
    callOptions?: DocxExtractionCallOptions,
  ): Promise<string> => {
    const release = await acquire(callOptions?.signal)
    try {
      return await runWorker(mode, buffer, callOptions)
    } finally {
      release()
    }
  }

  return {
    extractRawText: (buffer: Buffer | Uint8Array, callOptions?: DocxExtractionCallOptions) => (
      execute('rawText', buffer, callOptions)
    ),
    convertToHtml: (buffer: Buffer | Uint8Array, callOptions?: DocxExtractionCallOptions) => (
      execute('html', buffer, callOptions)
    ),
  }
}

const DOCX_EXTRACTION_RUNNER_KEY = Symbol.for('open-mercato.attachments.docxExtractionRunner')
const globalStore = globalThis as typeof globalThis & {
  [DOCX_EXTRACTION_RUNNER_KEY]?: ReturnType<typeof createDocxExtractionRunner>
}
const processDocxExtractionRunner = globalStore[DOCX_EXTRACTION_RUNNER_KEY]
  ?? (globalStore[DOCX_EXTRACTION_RUNNER_KEY] = createDocxExtractionRunner())

export const extractDocxRawTextInWorker = processDocxExtractionRunner.extractRawText
export const convertDocxToHtmlInWorker = processDocxExtractionRunner.convertToHtml
