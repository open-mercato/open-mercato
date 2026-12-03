import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { EventEmitter, once } from 'node:events'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import { createStandaloneCleanup, registerStandaloneCleanup } from '../lib/standalone-local-cleanup.mjs'

test('server shutdown failure cannot skip database removal', async () => {
  let stoppedDatabase = false
  const cleanup = createStandaloneCleanup({
    stopServer: async () => { throw new Error('Server stop failed') },
    stopDatabase: () => { stoppedDatabase = true },
  })
  await assert.rejects(cleanup(), /Server stop failed/)
  assert.equal(stoppedDatabase, true)
})

test('interruption during partial setup cleans up resources once and preserves signal exit status', async () => {
  const runtime = new EventEmitter()
  const exits = []
  runtime.exit = (code) => exits.push(code)
  let databaseStops = 0
  const cleanup = createStandaloneCleanup({
    stopServer: async () => {},
    stopDatabase: () => { databaseStops += 1 },
  })
  const removeHandlers = registerStandaloneCleanup(cleanup, runtime)
  runtime.emit('SIGINT')
  runtime.emit('SIGTERM')
  await cleanup()
  await Promise.resolve()
  assert.equal(databaseStops, 1)
  assert.deepEqual(exits, [130])
  removeHandlers()
  assert.equal(runtime.listenerCount('SIGINT'), 0)
  assert.equal(runtime.listenerCount('SIGTERM'), 0)
})

test('a real termination signal interrupts an active child command before cleaning resources', async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'standalone-command-signal-'))
  const markerPath = path.join(tempRoot, 'child-finished')
  const fixture = new URL('./fixtures/standalone-signal-runner.mjs', import.meta.url)
  const fixtureProcess = spawn(process.execPath, [fileURLToPath(fixture), 'runner', markerPath], {
    cwd: tempRoot,
    stdio: ['ignore', 'pipe', 'inherit'],
  })
  const timeout = AbortSignal.timeout(10_000)
  const finished = once(fixtureProcess, 'close')
  const stop = () => fixtureProcess.kill('SIGKILL')
  timeout.addEventListener('abort', stop, { once: true })
  try {
    const lines = createInterface({ input: fixtureProcess.stdout })
    for await (const line of lines) {
      if (line === 'READY') break
    }
    fixtureProcess.kill('SIGTERM')
    const [code, signal] = await finished
    assert.equal(code, 143)
    assert.equal(signal, null)
    await delay(3_000)
    assert.equal(fs.existsSync(markerPath), false)
  } finally {
    timeout.removeEventListener('abort', stop)
    if (fixtureProcess.exitCode === null && fixtureProcess.signalCode === null) fixtureProcess.kill('SIGKILL')
    fs.rmSync(tempRoot, { recursive: true, force: true })
  }
})
