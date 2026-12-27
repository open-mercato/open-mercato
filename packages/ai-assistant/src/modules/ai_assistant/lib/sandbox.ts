/**
 * Sandboxed Code Execution Engine
 *
 * Uses isolated-vm to run AI-generated JavaScript inside a separate V8 isolate.
 * Each execution gets a fresh isolate with no shared prototype chain, heap, or
 * handle access to the host process — preventing the node:vm escape via the
 * Promise prototype chain (NEW-01, CVSS 9.9).
 */

import ivm from 'isolated-vm'

export interface SandboxOptions {
  /** Execution timeout in milliseconds (default: 30_000) */
  timeout?: number
  /** Maximum output size in bytes (default: 1_048_576 / 1MB) */
  maxOutputSize?: number
  /** Maximum number of api.request() calls allowed (default: 50) */
  maxApiCalls?: number
  /** Optional AbortController aborted when execution times out or settles. */
  abortController?: AbortController
}

export interface SandboxResult {
  result: unknown
  error?: string
  logs: string[]
  durationMs: number
  apiCallCount?: number
}

const MEMORY_LIMIT_MB = parseInt(process.env.SANDBOX_MEMORY_MB ?? '32', 10)
const MAX_LOG_ENTRIES = 100
const MAX_LOG_ENTRY_LENGTH = 1000

/**
 * Create a sandboxed execution environment.
 *
 * @param globals - Custom globals to inject (e.g., spec, api, context)
 * @param options - Sandbox configuration
 */
export function createSandbox(globals: Record<string, unknown>, options: SandboxOptions = {}) {
  const { timeout = 30_000 } = options

  return {
    async execute(code: string): Promise<SandboxResult> {
      const logs: string[] = []
      const start = Date.now()
      const deadlineMs = start + timeout
      const pendingWakeups: Array<() => void> = []
      let cleanedUp = false

      const wakeAndAbort = () => {
        if (cleanedUp) return
        cleanedUp = true
        options.abortController?.abort()
        for (const wake of pendingWakeups) {
          try {
            wake()
          } catch {
            // Best-effort wakeup prior to isolate disposal
          }
        }
      }

      const isolate = new ivm.Isolate({ memoryLimit: MEMORY_LIMIT_MB })

      try {
        const ctx = await isolate.createContext()

        // Console proxy — fire-and-forget so logging never blocks the isolate
        await bootstrapConsole(ctx, logs)

        // Inject caller-provided globals (spec, api, context, etc.)
<<<<<<< HEAD
        await injectGlobals(ctx, globals)
=======
        await injectGlobals(ctx, globals, runtime.packHostArgsRef, maxOutputSize, deadlineMs, pendingWakeups)

        // Lock down Atomics and SharedArrayBuffer after injectFn has captured
        // its private Atomics.wait closure so user code cannot futex-freeze the
        // isolate thread indefinitely (AI-19).
        await ctx.eval(
          `Object.defineProperty(globalThis, 'Atomics', { value: undefined, writable: false, configurable: false });
           Object.defineProperty(globalThis, 'SharedArrayBuffer', { value: undefined, writable: false, configurable: false });`
        )
>>>>>>> 0789c404de (fix(automation): isolate organization data and preserve workflow and delivery state (#14401) (#14415))

        // Shadow globalThis so user code cannot navigate to the isolate's global
        // object and inspect/escape via its properties
        await ctx.global.set('globalThis', undefined)

        const normalized = normalizeCode(code)

<<<<<<< HEAD
        const script = await isolate.compileScript(`(${normalized})()`)
=======
        const timeoutPromise = new Promise<never>((_, reject) => {
          timeoutHandle = globalThis.setTimeout(() => {
            wakeAndAbort()
            reject(new Error(`Execution timed out after ${timeout}ms`))
          }, timeout)
          const timer = timeoutHandle as { unref?: () => void }
          if (typeof timer.unref === 'function') {
            timer.unref()
          }
        })
>>>>>>> 0789c404de (fix(automation): isolate organization data and preserve workflow and delivery state (#14401) (#14415))

        // promise: true  — user code is async; awaits the returned Promise
        // copy: true     — structured-clones the result back to the outer heap
        //                  before isolate.dispose() is called; required for
        //                  object/array returns (primitives work without it)
        const result = await Promise.race([
          script.run(ctx, { promise: true, copy: true }),
          new Promise<never>((_, reject) =>
            globalThis.setTimeout(
              () => reject(new Error(`Execution timed out after ${timeout}ms`)),
              timeout
            )
          ),
        ])

        return {
          result,
          logs,
          durationMs: Date.now() - start,
        }
      } catch (error) {
        const err = error as any
        return {
          result: null,
          error: err?.message ?? String(err),
          logs,
          durationMs: Date.now() - start,
        }
      } finally {
<<<<<<< HEAD
=======
        if (timeoutHandle !== undefined) {
          globalThis.clearTimeout(timeoutHandle)
        }
        wakeAndAbort()
>>>>>>> 0789c404de (fix(automation): isolate organization data and preserve workflow and delivery state (#14401) (#14415))
        // Always release the V8 isolate to avoid memory leaks
        isolate.dispose()
      }
    },
  }
}

/**
 * Normalize AI-generated code: strip markdown fencing and validate shape.
 */
export function normalizeCode(code: string): string {
  let normalized = code.trim()

  // Strip markdown code fences
  normalized = normalized
    .replace(/^```(?:javascript|js|typescript|ts)?\s*\n?/i, '')
    .replace(/\n?```\s*$/, '')
    .trim()

  // Auto-wrap bare code into async arrow functions
  if (!/^\s*async\s*\(/.test(normalized)) {
    // Detect statement-leading keywords — these cannot follow `return`
    const isStatement =
      /^\s*(const|let|var|for|while|if|try|switch|return|throw|class|function)\b/.test(normalized)
    normalized = isStatement
      ? `async () => { ${normalized} }`
      : `async () => { return ${normalized} }`
  }

  return normalized
}

// ─── Private helpers ──────────────────────────────────────────────────────────

/**
 * Inject a console proxy into the isolate that forwards to the outer logs array.
 * Uses ivm.Callback with { ignored: true } (fire-and-forget) so logging never
 * blocks the isolate event loop. Arguments are deep-copied automatically.
 */
async function bootstrapConsole(ctx: ivm.Context, logs: string[]): Promise<void> {
  const cb = new ivm.Callback((...args: unknown[]) => pushLog(logs, args), { ignored: true })

  await ctx.evalClosure(
    `globalThis.console = {
      log:   (...a) => $0(...a),
      info:  (...a) => $0(...a),
      warn:  (...a) => $0(...a),
      error: (...a) => $0(...a),
      debug: (...a) => $0(...a),
    }`,
    [cb]
  )
}

/**
 * Inject all caller-provided globals into the isolate context.
 *
 * Strategy per value type:
 *   null / undefined / primitive → jail.set directly
 *   function                     → SAB bridge (see injectFn) — synchronous-looking
 *                                  call inside the isolate that blocks on Atomics.wait
 *                                  while the host resolves the async work, then returns
 *                                  the result via a sync Callback
 *   object                       → split: data properties via ExternalCopy,
 *                                  function properties via SAB bridge wrappers
 */
async function injectGlobals(
  ctx: ivm.Context,
<<<<<<< HEAD
  globals: Record<string, unknown>
=======
  globals: Record<string, unknown>,
  packHostArgsRef: SandboxRuntimeRefs['packHostArgsRef'],
  maxOutputSize: number,
  deadlineMs: number,
  pendingWakeups: Array<() => void>
>>>>>>> 0789c404de (fix(automation): isolate organization data and preserve workflow and delivery state (#14401) (#14415))
): Promise<void> {
  const jail = ctx.global

  for (const [key, value] of Object.entries(globals)) {
    if (value === null || value === undefined) {
      await jail.set(key, value as null | undefined)
      continue
    }

    if (typeof value === 'function') {
<<<<<<< HEAD
      await injectFn(ctx, value as (...a: unknown[]) => unknown, `globalThis[${JSON.stringify(key)}]`)
=======
      await injectFn(
        ctx,
        value as (...a: unknown[]) => unknown,
        `globalThis[${JSON.stringify(key)}]`,
        packHostArgsRef,
        maxOutputSize,
        deadlineMs,
        pendingWakeups
      )
>>>>>>> 0789c404de (fix(automation): isolate organization data and preserve workflow and delivery state (#14401) (#14415))
      continue
    }

    if (typeof value === 'object') {
      const obj = value as Record<string, unknown>
      const dataEntries: Record<string, unknown> = {}
      const fnProps: Array<[string, (...a: unknown[]) => unknown]> = []

      for (const [prop, propVal] of Object.entries(obj)) {
        if (typeof propVal === 'function') {
          fnProps.push([prop, propVal as (...a: unknown[]) => unknown])
        } else {
          dataEntries[prop] = propVal
        }
      }

      // Copy data properties into the isolate first (object must exist before properties are added)
      await jail.set(key, new ivm.ExternalCopy(dataEntries).copyInto())

      // Add function-property SAB bridges one by one
      for (const [prop, fn] of fnProps) {
<<<<<<< HEAD
        await injectFn(ctx, fn, `globalThis[${JSON.stringify(key)}][${JSON.stringify(prop)}]`)
=======
        await injectFn(
          ctx,
          fn,
          `globalThis[${JSON.stringify(key)}][${JSON.stringify(prop)}]`,
          packHostArgsRef,
          maxOutputSize,
          deadlineMs,
          pendingWakeups
        )
>>>>>>> 0789c404de (fix(automation): isolate organization data and preserve workflow and delivery state (#14401) (#14415))
      }
      continue
    }

    // Primitive (string, number, boolean)
    await jail.set(key, value as string | number | boolean)
  }
}

/**
 * Wire a single host function into the isolate at `target` using a SAB bridge.
 *
 * How it works:
 *   1. A SharedArrayBuffer(4) acts as a one-bit signal (0 = pending, 1 = ready).
 *   2. `startCb` (fire-and-forget) launches the host async fn; when it settles it
 *      stores the result in `pending` then sets signal[0] = 1 and notifies.
 *   3. `getResultCb` (sync) reads the result from `pending` and returns it as an
 *      ExternalCopy so the value crosses the isolate boundary.
 *   4. Inside the isolate, `target` becomes a regular function that calls startCb,
 *      blocks on Atomics.wait (does NOT block the host event loop — only the
 *      isolate's worker thread), then calls getResultCb and returns or throws.
 */
async function injectFn(
  ctx: ivm.Context,
  fn: (...a: unknown[]) => unknown,
<<<<<<< HEAD
  target: string
=======
  target: string,
  packHostArgsRef: SandboxRuntimeRefs['packHostArgsRef'],
  maxOutputSize: number,
  deadlineMs: number,
  pendingWakeups: Array<() => void>
>>>>>>> 0789c404de (fix(automation): isolate organization data and preserve workflow and delivery state (#14401) (#14415))
): Promise<void> {
  const sab = new SharedArrayBuffer(4)
  const signal = new Int32Array(sab)
  const pending: { result: { ok: boolean; v?: unknown; e?: string } | null } = { result: null }
  let aborted = false

  pendingWakeups.push(() => {
    aborted = true
    if (pending.result === null) {
      pending.result = { ok: false, e: 'Sandbox execution timed out' }
    }
    Atomics.store(signal, 0, 1)
    Atomics.notify(signal, 0)
  })

  const startCb = new ivm.Callback(
<<<<<<< HEAD
    (...args: unknown[]) => {
=======
    (argsJson: unknown) => {
      if (aborted) {
        pending.result = { ok: false, e: 'Sandbox execution timed out' }
        Atomics.store(signal, 0, 1)
        Atomics.notify(signal, 0)
        return
      }
>>>>>>> 0789c404de (fix(automation): isolate organization data and preserve workflow and delivery state (#14401) (#14415))
      try {
        const ret = fn(...args)
        const p = ret instanceof Promise ? ret : Promise.resolve(ret)
        p.then(
          (v) => {
            if (aborted) return
            pending.result = { ok: true, v }
            Atomics.store(signal, 0, 1)
            Atomics.notify(signal, 0)
          },
          (e: unknown) => {
<<<<<<< HEAD
            const err = e as any
            pending.result = { ok: false, e: err?.message ?? String(err) }
=======
            if (aborted) return
            const message = e instanceof Error ? e.message : String(e)
            pending.result = { ok: false, e: message }
>>>>>>> 0789c404de (fix(automation): isolate organization data and preserve workflow and delivery state (#14401) (#14415))
            Atomics.store(signal, 0, 1)
            Atomics.notify(signal, 0)
          }
        )
      } catch (e) {
<<<<<<< HEAD
        const err = e as any
        pending.result = { ok: false, e: err?.message ?? String(err) }
=======
        if (aborted) return
        const message = e instanceof Error ? e.message : String(e)
        pending.result = { ok: false, e: message }
>>>>>>> 0789c404de (fix(automation): isolate organization data and preserve workflow and delivery state (#14401) (#14415))
        Atomics.store(signal, 0, 1)
        Atomics.notify(signal, 0)
      }
    },
    { ignored: true }
  )

  const getResultCb = new ivm.Callback(() => {
    const r = pending.result ?? { ok: false, e: 'Sandbox execution timed out' }
    pending.result = null
    Atomics.store(signal, 0, 0)
    return new ivm.ExternalCopy(r).copyInto()
  })

  await ctx.evalClosure(
<<<<<<< HEAD
    `const _s=$0,_sig=new Int32Array(_s),_start=$1,_get=$2
     ${target} = function(...a) {
       _start(...a)
       Atomics.wait(_sig, 0, 0)
=======
    `const _s=$0,_sig=new Int32Array(_s),_start=$1,_get=$2,_pack=$3,_deadline=$4,_wait=Atomics.wait,_now=Date.now,_Error=Error
     ${target} = function(...a) {
       const remaining = _deadline - _now()
       if (remaining <= 0) throw new _Error('Execution timed out')
       const packed = _pack(a)
       if (!packed.ok) throw new _Error(packed.error)
       _start(packed.json)
       const status = _wait(_sig, 0, 0, remaining)
       if (status === 'timed-out') throw new _Error('Execution timed out')
>>>>>>> 0789c404de (fix(automation): isolate organization data and preserve workflow and delivery state (#14401) (#14415))
       const r = _get()
       if (!r.ok) throw new Error(r.e)
       return r.v
     }`,
<<<<<<< HEAD
    [new ivm.ExternalCopy(sab).copyInto(), startCb, getResultCb]
=======
    [new ivm.ExternalCopy(sab).copyInto(), startCb, getResultCb, packHostArgsRef.derefInto(), deadlineMs]
>>>>>>> 0789c404de (fix(automation): isolate organization data and preserve workflow and delivery state (#14401) (#14415))
  )
}

function pushLog(logs: string[], args: unknown[]): void {
  if (logs.length >= MAX_LOG_ENTRIES) return

  const message = args
    .map((arg) => {
      if (typeof arg === 'string') return arg
      try {
        return JSON.stringify(arg)
      } catch {
        return String(arg)
      }
    })
    .join(' ')

  logs.push(
    message.length > MAX_LOG_ENTRY_LENGTH
      ? message.slice(0, MAX_LOG_ENTRY_LENGTH) + '...'
      : message
  )
}
