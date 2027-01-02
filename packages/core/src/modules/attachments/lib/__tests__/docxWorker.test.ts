/** @jest-environment node */
import { Worker } from 'node:worker_threads'
import JSZip from 'jszip'
import {
  createDocxExtractionRunner,
  DOCX_WORKER_RESOURCE_LIMITS,
  DocxExtractionAbortedError,
  DocxExtractionFailedError,
  DocxExtractionOutputTooLargeError,
  DocxExtractionOverloadedError,
  DocxExtractionTimeoutError,
  type DocxExtractionWorker,
} from '../docxWorker'

class FakeDocxWorker implements DocxExtractionWorker {
  private readonly listeners = {
    message: [] as Array<(message: unknown) => void>,
    error: [] as Array<(error: Error) => void>,
    exit: [] as Array<(code: number) => void>,
  }

  readonly terminate = jest.fn(async () => 1)

  on(event: 'message', listener: (message: unknown) => void): this
  on(event: 'error', listener: (error: Error) => void): this
  on(event: 'exit', listener: (code: number) => void): this
  on(
    event: 'message' | 'error' | 'exit',
    listener: ((message: unknown) => void) | ((error: Error) => void) | ((code: number) => void),
  ): this {
    if (event === 'message') this.listeners.message.push(listener as (message: unknown) => void)
    if (event === 'error') this.listeners.error.push(listener as (error: Error) => void)
    if (event === 'exit') this.listeners.exit.push(listener as (code: number) => void)
    return this
  }

  emitMessage(message: unknown): void {
    for (const listener of this.listeners.message) listener(message)
  }

  emitError(error: Error): void {
    for (const listener of this.listeners.error) listener(error)
  }

  emitExit(code: number): void {
    for (const listener of this.listeners.exit) listener(code)
  }
}

const REAL_WORKER_TIMEOUT_MS = 10_000
const REAL_WORKER_TEST_TIMEOUT_MS = 20_000

async function buildMinimalDocx(text = 'Hello worker world'): Promise<Buffer> {
  const zip = new JSZip()
  zip.file(
    '[Content_Types].xml',
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
      '<Default Extension="xml" ContentType="application/xml"/>' +
      '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
      '</Types>',
  )
  zip.file(
    '_rels/.rels',
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>' +
      '</Relationships>',
  )
  zip.file(
    'word/document.xml',
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
      `<w:body><w:p><w:r><w:t>${text}</w:t></w:r></w:p></w:body>` +
      '</w:document>',
  )
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' })
}

async function waitForWorker(workers: FakeDocxWorker[]): Promise<FakeDocxWorker> {
  for (let attempt = 0; attempt < 20 && workers.length === 0; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
  const worker = workers[0]
  if (!worker) throw new Error('worker was not created')
  return worker
}

describe('docxWorker — isolated DOCX extraction runner', () => {
  it('configures explicit V8 heap resource limits for workers', () => {
    expect(DOCX_WORKER_RESOURCE_LIMITS).toEqual({
      maxOldGenerationSizeMb: 128,
      maxYoungGenerationSizeMb: 32,
      stackSizeMb: 4,
    })
  })

  it('bounds active workers and rejects excess requests with DocxExtractionOverloadedError', async () => {
    const workers: FakeDocxWorker[] = []
    const runner = createDocxExtractionRunner(
      { maxConcurrency: 1, maxQueue: 0, timeoutMs: 1_000 },
      {
        modulePath: '/mock/mammoth',
        workerFactory: () => {
          const worker = new FakeDocxWorker()
          workers.push(worker)
          return worker
        },
      },
    )

    const first = runner.extractRawText(Buffer.from('docx'))
    const worker = await waitForWorker(workers)
    await expect(runner.extractRawText(Buffer.from('second'))).rejects.toBeInstanceOf(
      DocxExtractionOverloadedError,
    )

    worker.emitMessage({ type: 'done', value: 'extracted' })
    await expect(first).resolves.toBe('extracted')
    expect(worker.terminate).toHaveBeenCalledTimes(1)
  })

  it('terminates a stalled worker on timeout and frees the slot for subsequent requests', async () => {
    const workers: FakeDocxWorker[] = []
    const runner = createDocxExtractionRunner(
      { maxConcurrency: 1, maxQueue: 0, timeoutMs: 25 },
      {
        modulePath: '/mock/mammoth',
        workerFactory: () => {
          const worker = new FakeDocxWorker()
          workers.push(worker)
          return worker
        },
      },
    )

    const first = runner.extractRawText(Buffer.from('stuck'))
    const worker = await waitForWorker(workers)
    await expect(first).rejects.toBeInstanceOf(DocxExtractionTimeoutError)
    expect(worker.terminate).toHaveBeenCalledTimes(1)

    const second = runner.extractRawText(Buffer.from('ok'))
    for (let attempt = 0; attempt < 20 && workers.length < 2; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 0))
    }
    workers[1].emitMessage({ type: 'done', value: 'recovered' })
    await expect(second).resolves.toBe('recovered')
  })

  it('propagates worker overflow, abort, error, and non-zero exit cleanly', async () => {
    const workers: FakeDocxWorker[] = []
    const runner = createDocxExtractionRunner(
      { maxConcurrency: 2, maxOutputChars: 10 },
      {
        modulePath: '/mock/mammoth',
        workerFactory: () => {
          const worker = new FakeDocxWorker()
          workers.push(worker)
          return worker
        },
      },
    )

    const overflowPromise = runner.convertToHtml(Buffer.from('big'))
    const overflowWorker = await waitForWorker(workers)
    overflowWorker.emitMessage({ type: 'overflow', length: 999 })
    await expect(overflowPromise).rejects.toBeInstanceOf(DocxExtractionOutputTooLargeError)

    const abortController = new AbortController()
    const abortPromise = runner.convertToHtml(Buffer.from('cancel'), { signal: abortController.signal })
    for (let attempt = 0; attempt < 20 && workers.length < 2; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 0))
    }
    abortController.abort()
    await expect(abortPromise).rejects.toBeInstanceOf(DocxExtractionAbortedError)
    expect(workers[1].terminate).toHaveBeenCalledTimes(1)

    const errPromise = runner.extractRawText(Buffer.from('err'))
    for (let attempt = 0; attempt < 20 && workers.length < 3; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 0))
    }
    workers[2].emitError(new Error('worker crashed'))
    await expect(errPromise).rejects.toBeInstanceOf(DocxExtractionFailedError)

    const exitPromise = runner.extractRawText(Buffer.from('exit'))
    for (let attempt = 0; attempt < 20 && workers.length < 4; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 0))
    }
    workers[3].emitExit(137)
    await expect(exitPromise).rejects.toBeInstanceOf(DocxExtractionFailedError)
  })

  it('extracts valid DOCX raw text and HTML inside a real worker thread (including bundled modulePath: null fallback)', async () => {
    const docx = await buildMinimalDocx('Quarterly Worker Report')
    const runner = createDocxExtractionRunner({ timeoutMs: REAL_WORKER_TIMEOUT_MS })

    const rawText = await runner.extractRawText(docx)
    expect(rawText.trim()).toBe('Quarterly Worker Report')

    const html = await runner.convertToHtml(docx)
    expect(html).toContain('Quarterly Worker Report')

    const bundledRunner = createDocxExtractionRunner(
      { timeoutMs: REAL_WORKER_TIMEOUT_MS },
      { modulePath: null },
    )
    expect((await bundledRunner.extractRawText(docx)).trim()).toBe('Quarterly Worker Report')
  }, REAL_WORKER_TEST_TIMEOUT_MS)

  it('extracts DOCX when the host process uses main-thread-only V8 flags', async () => {
    const previousExecArgv = process.execArgv
    process.execArgv = [...previousExecArgv, '--max-old-space-size=256']
    try {
      const runner = createDocxExtractionRunner({ timeoutMs: REAL_WORKER_TIMEOUT_MS })
      const docx = await buildMinimalDocx('Host memory flags preserve extraction')
      expect((await runner.extractRawText(docx)).trim()).toBe('Host memory flags preserve extraction')
      expect(await runner.convertToHtml(docx)).toContain('Host memory flags preserve extraction')
    } finally {
      process.execArgv = previousExecArgv
    }
  }, REAL_WORKER_TEST_TIMEOUT_MS)

  it('terminates a real CPU-bound worker after the timeout while main-thread timers keep firing', async () => {
    const runner = createDocxExtractionRunner(
      { timeoutMs: 150 },
      {
        workerFactory: () =>
          new Worker('while (true) {}', {
            eval: true,
            resourceLimits: DOCX_WORKER_RESOURCE_LIMITS,
            execArgv: process.execArgv.filter((arg) => !arg.startsWith('--input-type')),
          }),
      },
    )

    let ticks = 0
    const interval = setInterval(() => {
      ticks += 1
    }, 20)

    try {
      await expect(runner.extractRawText(Buffer.from('ignored'))).rejects.toBeInstanceOf(
        DocxExtractionTimeoutError,
      )
      // Proves the main-thread event loop kept ticking during the CPU spin in the worker.
      expect(ticks).toBeGreaterThanOrEqual(2)
    } finally {
      clearInterval(interval)
    }
  }, REAL_WORKER_TEST_TIMEOUT_MS)
})
