import { execFile } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { PassThrough, Readable } from 'node:stream'
import { readRecipientProbeInput, startRecipientProbe } from '../__integration__/helpers/recipientProbeProcess'

jest.mock('node:child_process', () => ({ execFile: jest.fn() }))

type Completion = (error: Error | null, stdout: string, stderr: string) => void
const mockedExecFile = jest.mocked(execFile)

function processFixture() {
  let callback!: Completion
  const stdin = new PassThrough()
  const end = jest.spyOn(stdin, 'end')
  const close = (code: number | null, signal: string | null = null) => {
    child.exitCode = code
    child.signalCode = signal
    child.emit('close', code, signal)
  }
  const child = Object.assign(new EventEmitter(), {
    pid: 12345,
    exitCode: null as number | null,
    signalCode: null as string | null,
    killed: false,
    stdin,
    kill: jest.fn((signal: string) => {
      child.killed = true
      callback(new Error('owned probe terminated'), '', '')
      close(null, signal)
      return true
    }),
  })
  mockedExecFile.mockImplementation((...args: unknown[]) => { callback = args[3] as Completion; return child as never })
  return { child, end, close,
    callback(error: Error | null, stdout = '', stderr = '') { callback(error, stdout, stderr) },
    complete(error: Error | null, stdout = '', stderr = '') {
      callback(error, stdout, stderr)
      close(error ? 1 : 0)
    },
  }
}

beforeEach(() => { mockedExecFile.mockReset() })

it('starts the one real bootstrap command immediately, before target fixtures are sent', async () => {
  const fixture = processFixture()
  const probe = startRecipientProbe({ appRoot: '/owned/app', probePath: '/owned/probe.ts' })
  expect(mockedExecFile).toHaveBeenCalledTimes(1)
  const [binary, args, settings, callback] = mockedExecFile.mock.calls[0]
  expect(binary).toBe(process.execPath)
  expect(args).toEqual(['--import', 'tsx', '/owned/probe.ts'])
  const options = settings as { cwd: string; timeout: number; encoding: string; env: Record<string, string> }
  expect({ cwd: options.cwd, timeout: options.timeout, encoding: options.encoding }).toEqual({ cwd: process.cwd(), timeout: 90_000, encoding: 'utf8' })
  expect(Object.fromEntries(['AUTO_SPAWN_WORKERS', 'OM_AUTO_SPAWN_WORKERS', 'OM_ENABLE_TEST_RECORD_ACCESS_FIXTURE', 'OM_LOCK_RECIPIENT_APP_ROOT'].map((key) => [key, options.env[key]]))).toEqual({
    AUTO_SPAWN_WORKERS: 'false', OM_AUTO_SPAWN_WORKERS: 'false', OM_ENABLE_TEST_RECORD_ACCESS_FIXTURE: '1', OM_LOCK_RECIPIENT_APP_ROOT: '/owned/app',
  })
  expect(callback).toEqual(expect.any(Function))
  expect(fixture.end).not.toHaveBeenCalled()
  const payload = { appRoot: '/owned/app', tenantId: 'tenant', organizationId: 'org', userIds: ['first', 'second'], resourceId: 'target' }
  probe.send(payload)
  expect(fixture.end).toHaveBeenCalledTimes(1)
  expect(fixture.end).toHaveBeenCalledWith(JSON.stringify(payload) + '\n')
  fixture.complete(null, 'LOCK_PROBE={"allowed":2}\n')
  await expect(probe.result).resolves.toBe('LOCK_PROBE={"allowed":2}\n')
  await probe.stop()
  expect(fixture.child.kill).not.toHaveBeenCalled()
})

it('preserves actual child failures and diagnostic streams even before target input arrives', async () => {
  const fixture = processFixture()
  const probe = startRecipientProbe({ appRoot: '/owned/app', probePath: '/owned/probe.ts' })
  const failure = Object.assign(new Error('bootstrap failed'), { code: 1 })
  fixture.complete(failure, 'partial output', 'actual diagnostic')
  await expect(probe.result).rejects.toBe(failure)
  expect(failure).toMatchObject({ stdout: 'partial output', stderr: 'actual diagnostic', code: 1 })
  await probe.stop()
  expect(fixture.child.kill).not.toHaveBeenCalled()
})

it('stops only its unfinished child and settles cleanup when fixture setup fails', async () => {
  const fixture = processFixture()
  const probe = startRecipientProbe({ appRoot: '/owned/app', probePath: '/owned/probe.ts' })
  await probe.stop()
  expect(fixture.child.kill).toHaveBeenCalledTimes(1)
  expect(fixture.child.kill).toHaveBeenCalledWith('SIGTERM')
  expect(fixture.end).not.toHaveBeenCalled()
  await probe.stop()
  expect(fixture.child.kill).toHaveBeenCalledTimes(1)
})

it('never sends a second target payload to the same probe', async () => {
  const fixture = processFixture()
  const probe = startRecipientProbe({ appRoot: '/owned/app', probePath: '/owned/probe.ts' })
  probe.send({ resourceId: 'first' })
  expect(() => probe.send({ resourceId: 'second' })).toThrow('already sent')
  expect(fixture.end).toHaveBeenCalledTimes(1)
  fixture.complete(null, 'original output')
  await expect(probe.result).resolves.toBe('original output')
  await probe.stop()
})

it('reads the scoped target payload already buffered while the real bootstrap ran', async () => {
  const payload = { appRoot: '/owned/app', tenantId: 'tenant', organizationId: 'org', userIds: ['first', 'second'], resourceId: 'target' }
  await expect(readRecipientProbeInput(Readable.from([JSON.stringify(payload) + '\n']))).resolves.toEqual(payload)
})

it('rejects malformed target input instead of supplying a default or skipping the read probe', async () => {
  await expect(readRecipientProbeInput(Readable.from(['not json\n']))).rejects.toBeInstanceOf(SyntaxError)
})

it('rejects a closed target stream with no payload', async () => {
  await expect(readRecipientProbeInput(Readable.from([]))).rejects.toThrow('input was not provided')
})

it('passes the existing test deadline signal to the owned child without increasing its safety cap', async () => {
  const fixture = processFixture()
  const controller = new AbortController()
  const probe = startRecipientProbe({ appRoot: '/owned/app', probePath: '/owned/probe.ts', signal: controller.signal })
  const options = mockedExecFile.mock.calls[0][2] as { signal?: AbortSignal; timeout: number }
  expect(options.signal).toBe(controller.signal)
  expect(options.timeout).toBe(90_000)
  fixture.complete(null, 'finished inside deadline')
  await expect(probe.result).resolves.toBe('finished inside deadline')
  await probe.stop()
})

it('refuses target input after an early bootstrap failure and preserves that failure', async () => {
  const fixture = processFixture()
  const probe = startRecipientProbe({ appRoot: '/owned/app', probePath: '/owned/probe.ts' })
  const failure = new Error('bootstrap failed before fixtures were ready')
  fixture.complete(failure)
  expect(() => probe.send({ resourceId: 'target' })).toThrow(failure)
  expect(fixture.end).not.toHaveBeenCalled()
  await expect(probe.result).rejects.toBe(failure)
  await probe.stop()
})

it('refuses late target input when the existing deadline aborts before process settlement', async () => {
  const fixture = processFixture()
  const controller = new AbortController()
  const probe = startRecipientProbe({ appRoot: '/owned/app', probePath: '/owned/probe.ts', signal: controller.signal })
  controller.abort(new Error('existing test deadline'))
  expect(() => probe.send({ resourceId: 'target' })).toThrow('cancelled')
  expect(fixture.end).not.toHaveBeenCalled()
  const failure = new Error('owned child aborted')
  fixture.complete(failure)
  await expect(probe.result).rejects.toBe(failure)
  await probe.stop()
})

it('waits for the owned child callback to settle before cleanup completes', async () => {
  const fixture = processFixture()
  fixture.child.kill.mockImplementation(() => { fixture.child.killed = true; return true })
  const probe = startRecipientProbe({ appRoot: '/owned/app', probePath: '/owned/probe.ts' })
  let settled = false
  const stopped = probe.stop().then(() => { settled = true })
  await Promise.resolve()
  expect(fixture.child.kill).toHaveBeenCalledWith('SIGTERM')
  expect(settled).toBe(false)
  fixture.complete(new Error('owned child finished cancellation'))
  await stopped
  expect(settled).toBe(true)
})

it('waits for actual close after an early AbortError callback before allowing fixture deletion', async () => {
  const fixture = processFixture()
  const probe = startRecipientProbe({ appRoot: '/owned/app', probePath: '/owned/probe.ts' })
  const aborted = Object.assign(new Error('existing deadline aborted'), { name: 'AbortError', code: 'ABORT_ERR' })
  fixture.child.killed = true
  fixture.callback(aborted, 'bootstrap output', 'abort diagnostic')
  await expect(probe.result).rejects.toBe(aborted)
  let cleanupFinished = false
  const cleanup = probe.stop().then(() => { cleanupFinished = true })
  await new Promise<void>((resolve) => setImmediate(resolve))
  expect(cleanupFinished).toBe(false)
  expect(fixture.child.kill).not.toHaveBeenCalled()
  fixture.close(null, 'SIGTERM')
  await cleanup
  expect(cleanupFinished).toBe(true)
})

it('handles asynchronous EPIPE after send, preserves diagnostics and waits for owned-child close', async () => {
  const fixture = processFixture()
  fixture.child.kill.mockImplementation(() => { fixture.child.killed = true; return true })
  const probe = startRecipientProbe({ appRoot: '/owned/app', probePath: '/owned/probe.ts' })
  probe.send({ resourceId: 'target' })
  const brokenPipe = Object.assign(new Error('write EPIPE'), { code: 'EPIPE' })
  await Promise.resolve()
  expect(() => fixture.child.stdin.emit('error', brokenPipe)).not.toThrow()
  expect(fixture.child.kill).toHaveBeenCalledTimes(1)
  expect(fixture.child.kill).toHaveBeenCalledWith('SIGTERM')
  const terminated = new Error('owned child terminated after broken input')
  fixture.callback(terminated, 'partial output', 'write diagnostic')
  await expect(probe.result).rejects.toBe(brokenPipe)
  expect(brokenPipe).toMatchObject({ code: 'EPIPE', stdout: 'partial output', stderr: 'write diagnostic', processError: terminated })
  let cleanupFinished = false
  const cleanup = probe.stop().then(() => { cleanupFinished = true })
  await new Promise<void>((resolve) => setImmediate(resolve))
  expect(cleanupFinished).toBe(false)
  fixture.close(null, 'SIGTERM')
  await cleanup
  expect(cleanupFinished).toBe(true)
})

it('retains the original abort diagnostics when stdin fails after the early callback', async () => {
  const fixture = processFixture()
  const probe = startRecipientProbe({ appRoot: '/owned/app', probePath: '/owned/probe.ts' })
  probe.send({ resourceId: 'target' })
  const aborted = Object.assign(new Error('deadline aborted'), { name: 'AbortError', code: 'ABORT_ERR' })
  fixture.child.killed = true
  fixture.callback(aborted, 'original output', 'original diagnostic')
  const streamFailure = new Error('stdin closed after abort')
  await Promise.resolve()
  expect(() => fixture.child.stdin.emit('error', streamFailure)).not.toThrow()
  await expect(probe.result).rejects.toBe(aborted)
  expect(aborted).toMatchObject({ code: 'ABORT_ERR', stdout: 'original output', stderr: 'original diagnostic', stdinError: streamFailure })
  expect(fixture.child.kill).not.toHaveBeenCalled()
  fixture.close(null, 'SIGTERM')
  await probe.stop()
})
