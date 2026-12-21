import { execFile } from 'node:child_process'
import { createInterface } from 'node:readline'
import type { Readable } from 'node:stream'

export function startRecipientProbe(options: { appRoot: string; probePath: string; signal?: AbortSignal }) {
  let resolveOutput!: (output: string) => void
  let rejectOutput!: (error: Error) => void
  let resolveClosed!: () => void
  let callbackFinished = false
  let childClosed = false
  let processError: Error | undefined
  let inputError: Error | undefined
  const result = new Promise<string>((resolve, reject) => {
    resolveOutput = resolve
    rejectOutput = reject
  })
  const closed = new Promise<void>((resolve) => { resolveClosed = resolve })
  const child = execFile(process.execPath, ['--import', 'tsx', options.probePath], {
    cwd: process.cwd(), timeout: 90_000, encoding: 'utf8', signal: options.signal,
    env: { ...process.env, AUTO_SPAWN_WORKERS: 'false', OM_AUTO_SPAWN_WORKERS: 'false',
      OM_ENABLE_TEST_RECORD_ACCESS_FIXTURE: '1', OM_LOCK_RECIPIENT_APP_ROOT: options.appRoot },
  }, (error, stdout, stderr) => {
    callbackFinished = true
    const failure = inputError ?? error
    if (failure) {
      processError = Object.assign(failure, { stdout, stderr,
        ...(inputError && error && inputError !== error ? { processError: error } : {}),
      })
      rejectOutput(processError)
    } else resolveOutput(stdout)
  })
  const stopOwnedChild = () => {
    if (!childClosed && child.pid && child.exitCode === null && child.signalCode === null && !child.killed) child.kill('SIGTERM')
  }
  child.once('close', () => { childClosed = true; resolveClosed() })
  child.stdin?.on('error', (error: Error) => {
    inputError ??= error
    if (processError && processError !== error) Object.assign(processError, { stdinError: error })
    stopOwnedChild()
  })
  result.catch(() => undefined)
  let inputSent = false
  return {
    result,
    send(input: unknown) {
      if (inputSent) throw new Error('[internal] Recipient probe input was already sent')
      if (callbackFinished || childClosed) throw processError ?? new Error('[internal] Recipient probe exited before target input')
      if (child.killed || options.signal?.aborted) throw new Error('[internal] Recipient probe was cancelled', { cause: options.signal?.reason })
      if (!child.stdin) throw new Error('[internal] Recipient probe input stream is unavailable')
      inputSent = true
      child.stdin.end(JSON.stringify(input) + '\n')
    },
    async stop() {
      stopOwnedChild()
      await closed
      await result.catch(() => undefined)
    },
  }
}

export async function readRecipientProbeInput(input: Readable = process.stdin): Promise<unknown> {
  const reader = createInterface({ input, crlfDelay: Infinity })
  try {
    for await (const line of reader) return JSON.parse(line)
    throw new Error('[internal] Recipient probe input was not provided')
  } finally {
    reader.close()
  }
}
