import os from 'node:os'
import path from 'node:path'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import {
  buildDetachedOwnerArgs,
  EPHEMERAL_STOP_USAGE,
  formatDetachedEphemeralResult,
  formatStopEphemeralResult,
  parseEphemeralAppOptions,
  parseEphemeralStopOptions,
  resolveDetachedEphemeralTimeoutMs,
  stopEphemeralEnvironmentForQa,
  terminateDetachedOwnerByPid,
  waitForDetachedEphemeralReady,
} from '../integration'

const DETACH_TIMEOUT_ENV_VAR = 'OM_EPHEMERAL_DETACH_TIMEOUT_SECONDS'

const HEALTHY_PROBE = {
  ready: true,
  frontend: { status: 200, healthy: true, detail: 'ok' },
  backend: { status: 200, healthy: true, detail: 'ok' },
  authenticated: { loginStatus: 200, apiStatus: 200, healthy: true, detail: 'ok' },
  backendBrowserAuth: { loginStatus: 200, backendStatus: 200, healthy: true, detail: 'ok' },
}

const UNHEALTHY_PROBE = {
  ready: false,
  frontend: { status: null, healthy: false, detail: 'ECONNREFUSED' },
  backend: { status: null, healthy: false, detail: 'ECONNREFUSED' },
  authenticated: { loginStatus: null, apiStatus: null, healthy: false, detail: 'ECONNREFUSED' },
  backendBrowserAuth: { loginStatus: null, backendStatus: null, healthy: false, detail: 'ECONNREFUSED' },
}

describe('test:ephemeral detached mode and stop command', () => {
  describe('option parsing', () => {
    it('parses --detach, --json, --help and existing flags on test:ephemeral', () => {
      expect(parseEphemeralAppOptions([])).toMatchObject({
        detach: false,
        json: false,
        help: false,
        verbose: false,
        forceRebuild: false,
        reuseExisting: true,
      })
      expect(
        parseEphemeralAppOptions(['--detach', '--json', '--verbose', '--force-rebuild', '--no-reuse-env', '--no-screenshots']),
      ).toEqual({
        detach: true,
        json: true,
        help: false,
        verbose: true,
        captureScreenshots: false,
        forceRebuild: true,
        reuseExisting: false,
      })
      expect(parseEphemeralAppOptions(['--help'])).toMatchObject({ help: true })
      expect(parseEphemeralAppOptions(['-h'])).toMatchObject({ help: true })
    })

    it('rejects --json without --detach unless help is requested', () => {
      expect(() => parseEphemeralAppOptions(['--json'])).toThrow('Option --json requires --detach.')
      expect(parseEphemeralAppOptions(['--json', '--help'])).toMatchObject({ help: true, json: true })
    })

    it('rejects unknown options on test:ephemeral and test:ephemeral:stop', () => {
      expect(() => parseEphemeralAppOptions(['--bogus'])).toThrow('Unknown option: --bogus')
      expect(() => parseEphemeralStopOptions(['--detach'])).toThrow('Unknown option: --detach')
    })

    it('parses test:ephemeral:stop flags', () => {
      expect(parseEphemeralStopOptions([])).toEqual({ json: false, help: false })
      expect(parseEphemeralStopOptions(['--json'])).toEqual({ json: true, help: false })
      expect(parseEphemeralStopOptions(['-h'])).toEqual({ json: false, help: true })
      expect(parseEphemeralStopOptions(['--help'])).toEqual({ json: false, help: true })
    })

    it('forwards only owner-relevant flags when spawning detached owner', () => {
      expect(
        buildDetachedOwnerArgs({
          verbose: true,
          captureScreenshots: false,
          forceRebuild: true,
          reuseExisting: false,
        }),
      ).toEqual(['--verbose', '--no-screenshots', '--force-rebuild', '--no-reuse-env'])
      expect(
        buildDetachedOwnerArgs({
          verbose: false,
          captureScreenshots: true,
          forceRebuild: false,
          reuseExisting: true,
        }),
      ).toEqual(['--screenshots'])
    })
  })

  describe('timeout resolution', () => {
    it('defaults to 900s and honors OM_EPHEMERAL_DETACH_TIMEOUT_SECONDS', () => {
      expect(resolveDetachedEphemeralTimeoutMs('ephemeral', {})).toBe(900_000)
      expect(resolveDetachedEphemeralTimeoutMs('ephemeral', { [DETACH_TIMEOUT_ENV_VAR]: '1200' })).toBe(1_200_000)
    })

    it('falls back to 900s with a warning on invalid values', () => {
      const warnSpy = jest.spyOn(console, 'warn').mockImplementation()
      try {
        expect(resolveDetachedEphemeralTimeoutMs('ephemeral', { [DETACH_TIMEOUT_ENV_VAR]: '0' })).toBe(900_000)
        expect(resolveDetachedEphemeralTimeoutMs('ephemeral', { [DETACH_TIMEOUT_ENV_VAR]: 'abc' })).toBe(900_000)
        expect(warnSpy).toHaveBeenCalledTimes(2)
      } finally {
        warnSpy.mockRestore()
      }
    })
  })

  describe('result formatting', () => {
    it('formats detached start results as KEY=VALUE and JSON', () => {
      const sample = {
        status: 'running' as const,
        baseUrl: 'http://127.0.0.1:5001',
        reused: false,
        pid: 4242,
        logPath: '/repo/.ai/qa/ephemeral-env.log',
        statePath: '/repo/.ai/qa/ephemeral-env.json',
      }
      expect(formatDetachedEphemeralResult(sample)).toBe(
        [
          'status=running',
          'baseUrl=http://127.0.0.1:5001',
          'reused=false',
          'pid=4242',
          'logPath=/repo/.ai/qa/ephemeral-env.log',
          'statePath=/repo/.ai/qa/ephemeral-env.json',
        ].join('\n'),
      )
      expect(JSON.parse(formatDetachedEphemeralResult(sample, { json: true }))).toEqual(sample)

      expect(
        formatDetachedEphemeralResult({
          ...sample,
          reused: true,
          pid: null,
          logPath: null,
        }),
      ).toContain('pid=\nlogPath=\n')
    })

    it('formats stop results as KEY=VALUE and JSON', () => {
      const sample = {
        status: 'stopped' as const,
        pid: 4242,
        baseUrl: 'http://127.0.0.1:5001',
        statePath: '/repo/.ai/qa/ephemeral-env.json',
      }
      expect(formatStopEphemeralResult(sample)).toBe(
        [
          'status=stopped',
          'pid=4242',
          'baseUrl=http://127.0.0.1:5001',
          'statePath=/repo/.ai/qa/ephemeral-env.json',
        ].join('\n'),
      )
      expect(JSON.parse(formatStopEphemeralResult(sample, { json: true }))).toEqual(sample)
    })
  })

  describe('waitForDetachedEphemeralReady', () => {
    let tempDir: string
    let resultPath: string
    let logPath: string
    let statePath: string

    beforeEach(async () => {
      tempDir = await mkdtemp(path.join(os.tmpdir(), 'om-ephemeral-detach-'))
      resultPath = path.join(tempDir, 'handshake.json')
      logPath = path.join(tempDir, 'ephemeral-env.log')
      statePath = path.join(tempDir, 'ephemeral-env.json')
    })

    afterEach(async () => {
      await rm(tempDir, { recursive: true, force: true })
    })

    it('emits at most one progress line per interval and resolves only after readiness probe succeeds', async () => {
      await writeFile(logPath, '[ephemeral] Building application...\n', 'utf8')
      let clock = 0
      const progressLines: string[] = []
      const probeReadiness = jest.fn().mockResolvedValue(HEALTHY_PROBE)

      const result = await waitForDetachedEphemeralReady({
        resultPath,
        logPath,
        statePath,
        ownerPid: 9999,
        timeoutMs: 120_000,
        pollIntervalMs: 10_000,
        progressIntervalMs: 30_000,
        isProcessRunning: () => true,
        probeReadiness,
        writeProgress: (line) => progressLines.push(line),
        now: () => clock,
        sleep: async (ms) => {
          clock += ms
          if (clock >= 65_000) {
            await writeFile(
              resultPath,
              JSON.stringify({
                status: 'running',
                baseUrl: 'http://127.0.0.1:5001',
                reused: false,
                pid: 9999,
                logPath,
                statePath,
              }),
              'utf8',
            )
          }
        },
      })

      expect(result).toEqual({
        status: 'running',
        baseUrl: 'http://127.0.0.1:5001',
        reused: false,
        pid: 9999,
        logPath,
        statePath,
      })
      expect(probeReadiness).toHaveBeenCalledWith('http://127.0.0.1:5001')
      expect(progressLines).toHaveLength(2)
      expect(progressLines[0]).toContain('30s/120s')
      expect(progressLines[0]).toContain('Building application...')
      expect(progressLines[1]).toContain('60s/120s')
    })

    it('fails if the app does not answer readiness probes even after handshake', async () => {
      await writeFile(logPath, '[ephemeral] Server crashed\n', 'utf8')
      await writeFile(
        resultPath,
        JSON.stringify({
          status: 'running',
          baseUrl: 'http://127.0.0.1:5001',
          reused: false,
          pid: 9999,
          logPath,
          statePath,
        }),
        'utf8',
      )

      await expect(
        waitForDetachedEphemeralReady({
          resultPath,
          logPath,
          statePath,
          ownerPid: 9999,
          timeoutMs: 10_000,
          isProcessRunning: () => true,
          probeReadiness: jest.fn().mockResolvedValue(UNHEALTHY_PROBE),
        }),
      ).rejects.toThrow(/did not answer readiness probes.*Server crashed/s)
    })

    it('surfaces handshake failure with log tail', async () => {
      await writeFile(logPath, '[ephemeral] Port conflict details\n', 'utf8')
      await writeFile(
        resultPath,
        JSON.stringify({ status: 'failed', error: 'Another ephemeral environment is already active' }),
        'utf8',
      )

      await expect(
        waitForDetachedEphemeralReady({
          resultPath,
          logPath,
          statePath,
          ownerPid: 9999,
          timeoutMs: 10_000,
          isProcessRunning: () => false,
          probeReadiness: jest.fn().mockResolvedValue(HEALTHY_PROBE),
        }),
      ).rejects.toThrow(/Another ephemeral environment is already active.*Port conflict details/s)
    })

    it('succeeds when a detached reuse helper writes the handshake and exits before the next poll', async () => {
      await writeFile(
        resultPath,
        JSON.stringify({
          status: 'running',
          baseUrl: 'http://127.0.0.1:5001',
          reused: true,
          pid: 1234,
          logPath,
          statePath,
        }),
        'utf8',
      )

      const result = await waitForDetachedEphemeralReady({
        resultPath,
        logPath,
        statePath,
        ownerPid: 9999,
        timeoutMs: 10_000,
        isProcessRunning: () => false,
        probeReadiness: jest.fn().mockResolvedValue(HEALTHY_PROBE),
      })

      expect(result.reused).toBe(true)
      expect(result.pid).toBe(1234)
    })

    it('fails when the owner exits prematurely without writing a handshake', async () => {
      await writeFile(logPath, 'Fatal error during build\n', 'utf8')

      await expect(
        waitForDetachedEphemeralReady({
          resultPath,
          logPath,
          statePath,
          ownerPid: 9999,
          timeoutMs: 10_000,
          isProcessRunning: () => false,
          probeReadiness: jest.fn().mockResolvedValue(HEALTHY_PROBE),
        }),
      ).rejects.toThrow(/exited before reporting readiness.*Fatal error during build/s)
    })

    it('invokes onTimeout cleanup and throws a timeout error when the deadline elapses', async () => {
      let clock = 0
      const onTimeout = jest.fn().mockResolvedValue(undefined)
      await writeFile(logPath, '[ephemeral] Building application...\n', 'utf8')

      await expect(
        waitForDetachedEphemeralReady({
          resultPath,
          logPath,
          statePath,
          ownerPid: 9999,
          timeoutMs: 35_000,
          pollIntervalMs: 10_000,
          progressIntervalMs: 30_000,
          isProcessRunning: () => true,
          probeReadiness: jest.fn().mockResolvedValue(HEALTHY_PROBE),
          writeProgress: jest.fn(),
          onTimeout,
          now: () => clock,
          sleep: async (ms) => {
            clock += ms
          },
        }),
      ).rejects.toThrow(/Timed out after 35s.*OM_EPHEMERAL_DETACH_TIMEOUT_SECONDS/s)

      expect(onTimeout).toHaveBeenCalledTimes(1)
    })
  })

  describe('stopEphemeralEnvironmentForQa and terminateDetachedOwnerByPid', () => {
    let tempDir: string
    let runtimeLockPath: string
    let setupLockPath: string
    let statePath: string
    let legacyStatePath: string

    beforeEach(async () => {
      tempDir = await mkdtemp(path.join(os.tmpdir(), 'om-ephemeral-stop-'))
      runtimeLockPath = path.join(tempDir, 'ephemeral-runtime.lock')
      setupLockPath = path.join(tempDir, 'ephemeral-env.lock')
      statePath = path.join(tempDir, 'ephemeral-env.json')
      legacyStatePath = path.join(tempDir, 'ephemeral-env.md')
    })

    afterEach(async () => {
      await rm(tempDir, { recursive: true, force: true })
    })

    it('prints help without modifying state or signalling processes', async () => {
      const outputs: string[] = []
      const signalPosixProcess = jest.fn()

      await stopEphemeralEnvironmentForQa(['--help'], {
        runtimeLockPath,
        setupLockPath,
        statePath,
        legacyStatePath,
        signalPosixProcess,
        writeOutput: (text) => outputs.push(text),
      })

      expect(outputs).toEqual([EPHEMERAL_STOP_USAGE])
      expect(signalPosixProcess).not.toHaveBeenCalled()
    })

    it('is idempotent when no environment is running for this checkout', async () => {
      const outputs: string[] = []
      const signalPosixProcess = jest.fn()

      const result = await stopEphemeralEnvironmentForQa(['--json'], {
        runtimeLockPath,
        setupLockPath,
        statePath,
        legacyStatePath,
        isProcessRunning: () => false,
        signalPosixProcess,
        writeOutput: (text) => outputs.push(text),
      })

      expect(result).toEqual({
        status: 'already-stopped',
        pid: null,
        baseUrl: null,
        statePath,
      })
      expect(JSON.parse(outputs[0])).toEqual(result)
      expect(signalPosixProcess).not.toHaveBeenCalled()
    })

    it('stops only this checkout owner gracefully via SIGTERM on POSIX and clears checkout state', async () => {
      await mkdir(runtimeLockPath, { recursive: true })
      await writeFile(path.join(runtimeLockPath, 'owner.json'), JSON.stringify({ pid: 7777, source: 'ephemeral' }), 'utf8')
      await writeFile(
        statePath,
        JSON.stringify({
          status: 'running',
          baseUrl: 'http://127.0.0.1:5099',
          port: 5099,
          ownerPid: 7777,
        }),
        'utf8',
      )

      let alive = true
      let clock = 0
      const signalPosixProcess = jest.fn((_pid: number, signal: NodeJS.Signals) => {
        if (signal === 'SIGTERM') alive = false
      })
      const killPosixProcessGroup = jest.fn()
      const outputs: string[] = []

      const result = await stopEphemeralEnvironmentForQa([], {
        platform: 'darwin',
        runtimeLockPath,
        setupLockPath,
        statePath,
        legacyStatePath,
        isProcessRunning: (pid) => pid === 7777 && alive,
        signalPosixProcess,
        killPosixProcessGroup,
        now: () => clock,
        sleep: async (ms) => {
          clock += ms
        },
        writeOutput: (text) => outputs.push(text),
      })

      expect(signalPosixProcess).toHaveBeenCalledWith(7777, 'SIGTERM')
      expect(killPosixProcessGroup).not.toHaveBeenCalled()
      expect(existsSync(statePath)).toBe(false)
      expect(existsSync(runtimeLockPath)).toBe(false)
      expect(result).toEqual({
        status: 'stopped',
        pid: 7777,
        baseUrl: 'http://127.0.0.1:5099',
        statePath,
      })
      expect(outputs[0]).toContain('status=stopped\npid=7777\nbaseUrl=http://127.0.0.1:5099\n')
    })

    it('escalates to SIGKILL process-group termination when owner ignores SIGTERM', async () => {
      let alive = true
      let clock = 0
      const signalPosixProcess = jest.fn()
      const killPosixProcessGroup = jest.fn((_pid: number, signal: NodeJS.Signals) => {
        if (signal === 'SIGKILL') alive = false
      })

      const stopped = await terminateDetachedOwnerByPid(8888, {
        platform: 'linux',
        gracePeriodMs: 1_000,
        pollIntervalMs: 250,
        killWaitMs: 500,
        isProcessRunning: () => alive,
        signalPosixProcess,
        killPosixProcessGroup,
        now: () => clock,
        sleep: async (ms) => {
          clock += ms
        },
      })

      expect(stopped).toBe(true)
      expect(signalPosixProcess).toHaveBeenCalledWith(8888, 'SIGTERM')
      expect(killPosixProcessGroup).toHaveBeenCalledWith(8888, 'SIGKILL')
    })

    it('uses taskkill graceful then forced escalation on Windows', async () => {
      let alive = true
      let clock = 0
      const killWindowsProcessTree = jest.fn((_pid: number, opts: { forced: boolean }) => {
        if (opts.forced) alive = false
      })

      const stopped = await terminateDetachedOwnerByPid(6666, {
        platform: 'win32',
        gracePeriodMs: 500,
        pollIntervalMs: 250,
        killWaitMs: 500,
        isProcessRunning: () => alive,
        killWindowsProcessTree,
        now: () => clock,
        sleep: async (ms) => {
          clock += ms
        },
      })

      expect(stopped).toBe(true)
      expect(killWindowsProcessTree).toHaveBeenNthCalledWith(1, 6666, { forced: false })
      expect(killWindowsProcessTree).toHaveBeenNthCalledWith(2, 6666, { forced: true })
    })
  })
})
