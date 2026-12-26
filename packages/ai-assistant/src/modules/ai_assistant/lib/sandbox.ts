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

export const DEFAULT_SANDBOX_TIMEOUT_MS = 30_000
export const DEFAULT_MAX_OUTPUT_SIZE_BYTES = 1_048_576 // 1 MiB

const MEMORY_LIMIT_MB = parseInt(process.env.SANDBOX_MEMORY_MB ?? '32', 10)
const MAX_LOG_ENTRIES = 100
const MAX_LOG_ENTRY_LENGTH = 1000
const MAX_TOTAL_LOG_BYTES = 128 * 1024
const MAX_ERROR_MESSAGE_BYTES = 2048
const MAX_SERIALIZE_DEPTH = 64
const MAX_SERIALIZE_NODES = 200_000

type PackedSandboxResult =
  | { ok: true; kind: 'undefined' }
  | { ok: true; kind: 'json'; json: string }
  | { ok: false; error: string }

interface SandboxRuntimeRefs {
  runAndPackRef: ivm.Reference<(code: string) => Promise<PackedSandboxResult>>
  packHostArgsRef: ivm.Reference<(args: unknown[]) => { ok: true; json: string } | { ok: false; error: string }>
}

function resolveMaxOutputSize(maxOutputSize: number | undefined): number {
  if (maxOutputSize === undefined) return DEFAULT_MAX_OUTPUT_SIZE_BYTES
  if (typeof maxOutputSize !== 'number' || !Number.isFinite(maxOutputSize) || maxOutputSize < 0) {
    throw new RangeError('Sandbox maxOutputSize must be a non-negative finite number')
  }
  return Math.floor(maxOutputSize)
}

function resolveTimeoutMs(timeout: number | undefined): number {
  if (timeout === undefined) return DEFAULT_SANDBOX_TIMEOUT_MS
  if (typeof timeout !== 'number' || !Number.isFinite(timeout) || timeout <= 0) {
    throw new RangeError('Sandbox timeout must be a positive finite number')
  }
  return Math.floor(timeout)
}

/**
 * Create a sandboxed execution environment.
 *
 * @param globals - Custom globals to inject (e.g., spec, api, context)
 * @param options - Sandbox configuration
 */
export function createSandbox(globals: Record<string, unknown>, options: SandboxOptions = {}) {
  const timeout = resolveTimeoutMs(options.timeout)
  const maxOutputSize = resolveMaxOutputSize(options.maxOutputSize)
  const maxLogBytes = Math.min(maxOutputSize, MAX_TOTAL_LOG_BYTES)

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
      let timeoutHandle: ReturnType<typeof setTimeout> | undefined

      try {
        const ctx = await isolate.createContext()

        // Bootstrap pristine in-isolate runtime (bounded console proxy + bounded
        // return/argument serializer) before user code or globals can run.
        const runtime = await bootstrapSandboxRuntime(ctx, logs, maxOutputSize, maxLogBytes)

        // Inject caller-provided globals (spec, api, context, etc.)
        await injectGlobals(ctx, globals, runtime.packHostArgsRef, maxOutputSize, deadlineMs, pendingWakeups)

        // Lock down Atomics and SharedArrayBuffer after injectFn has captured
        // its private Atomics.wait closure so user code cannot futex-freeze the
        // isolate thread indefinitely (AI-19).
        await ctx.eval(
          `Object.defineProperty(globalThis, 'Atomics', { value: undefined, writable: false, configurable: false });
           Object.defineProperty(globalThis, 'SharedArrayBuffer', { value: undefined, writable: false, configurable: false });`
        )

        // Shadow globalThis so user code cannot navigate to the isolate's global
        // object and inspect/escape via its properties
        await ctx.global.set('globalThis', undefined)

        const normalized = normalizeCode(code)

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

        // Compile, invoke, and serialize inside the isolate's protected runtime
        // under maxOutputSize so neither top-level throws nor oversized/aliased
        // return values ever cross into the host heap unbounded.
        const packed = await Promise.race([
          runtime.runAndPackRef.apply(
            undefined,
            [normalized],
            { result: { promise: true, copy: true }, timeout }
          ),
          timeoutPromise,
        ])

        if (!packed || !packed.ok) {
          return {
            result: null,
            error: capHostErrorMessage(packed?.error ?? 'Sandbox execution failed'),
            logs,
            durationMs: Date.now() - start,
          }
        }

        if (packed.kind === 'undefined') {
          return {
            result: undefined,
            logs,
            durationMs: Date.now() - start,
          }
        }

        // Defense-in-depth byte check on the host before parsing
        if (Buffer.byteLength(packed.json, 'utf8') > maxOutputSize) {
          return {
            result: null,
            error: `Sandbox output exceeded maximum size of ${maxOutputSize} bytes`,
            logs,
            durationMs: Date.now() - start,
          }
        }

        const result = JSON.parse(packed.json)
        return {
          result,
          logs,
          durationMs: Date.now() - start,
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        return {
          result: null,
          error: capHostErrorMessage(message),
          logs,
          durationMs: Date.now() - start,
        }
      } finally {
        if (timeoutHandle !== undefined) {
          globalThis.clearTimeout(timeoutHandle)
        }
        wakeAndAbort()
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
 * Bootstrap the pristine in-isolate runtime BEFORE user code or globals run:
 *   1. Captures V8 intrinsics via `Reflect.apply` so user code cannot bypass
 *      size checks by mutating prototypes or globals.
 *   2. Installs `globalThis.console` with in-isolate entry-count, per-entry
 *      length, and total UTF-8 byte caps so oversized or aliased-reference
 *      arguments are never copied across the isolate boundary.
 *   3. Returns private references (`runAndPack`, `packHostArgs`) that are never
 *      attached to `globalThis` and enforce `maxOutputSize` incrementally inside
 *      the isolate before any value crosses to the host heap.
 */
async function bootstrapSandboxRuntime(
  ctx: ivm.Context,
  logs: string[],
  maxOutputSize: number,
  maxLogBytes: number
): Promise<SandboxRuntimeRefs> {
  const pushHostLog = createHostLogPusher(logs, maxLogBytes)
  const logCb = new ivm.Callback((line: unknown) => pushHostLog(line), { ignored: true })

  const runtimeObjRef = await ctx.evalClosure(
    `const _logCb = $0
     const _maxOutputBytes = $1
     const _maxLogBytes = $2
     const _maxLogEntries = $3
     const _maxLogEntryLength = $4
     const _maxErrorBytes = $5
     const _maxDepth = $6
     const _maxNodes = $7

     const _ReflectApply = Reflect.apply
     const _Function = Function
     const _ArrayIsArray = Array.isArray
     const _ObjectKeys = Object.keys
     const _ObjectGetPrototypeOf = Object.getPrototypeOf
     const _ObjectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor
     const _ObjectProtoToString = Object.prototype.toString
     const _JSONStringify = JSON.stringify
     const _NumberIsFinite = Number.isFinite
     const _String = String
     const _MathMin = Math.min
     const _ArrayBufferIsView = ArrayBuffer.isView
     const _WeakSet = WeakSet
     const _WeakSetHas = WeakSet.prototype.has
     const _WeakSetAdd = WeakSet.prototype.add
     const _WeakSetDelete = WeakSet.prototype.delete
     const _DateToISOString = Date.prototype.toISOString
     const _StringValueOf = String.prototype.valueOf
     const _NumberValueOf = Number.prototype.valueOf
     const _BooleanValueOf = Boolean.prototype.valueOf
     const _StringSlice = String.prototype.slice
     const _StringCharCodeAt = String.prototype.charCodeAt
     const _ArrayPush = Array.prototype.push
     const _ArrayJoin = Array.prototype.join
     const _ArrayBufferByteLength = _ObjectGetOwnPropertyDescriptor(ArrayBuffer.prototype, 'byteLength')?.get
     const _SharedArrayBufferByteLength =
       typeof SharedArrayBuffer === 'function'
         ? _ObjectGetOwnPropertyDescriptor(SharedArrayBuffer.prototype, 'byteLength')?.get
         : null
     const _TypedArrayProto = _ObjectGetPrototypeOf(Uint8Array.prototype)
     const _TypedArrayByteLength = _ObjectGetOwnPropertyDescriptor(_TypedArrayProto, 'byteLength')?.get
     const _TypedArrayLength = _ObjectGetOwnPropertyDescriptor(_TypedArrayProto, 'length')?.get
     const _DataViewByteLength = _ObjectGetOwnPropertyDescriptor(DataView.prototype, 'byteLength')?.get

     const LIMIT_SENTINEL = {}
     const DEPTH_SENTINEL = {}
     const TRUNCATE_SENTINEL = {}
     const CHUNK_SIZE = 4096

     function utf8ByteLength(str) {
       let bytes = 0
       const len = str.length
       for (let i = 0; i < len; i++) {
         const code = _ReflectApply(_StringCharCodeAt, str, [i])
         if (code < 0x80) {
           bytes += 1
         } else if (code < 0x800) {
           bytes += 2
         } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < len) {
           const next = _ReflectApply(_StringCharCodeAt, str, [i + 1])
           if (next >= 0xdc00 && next <= 0xdfff) {
             bytes += 4
             i += 1
           } else {
             bytes += 3
           }
         } else {
           bytes += 3
         }
       }
       return bytes
     }

     function sliceToMaxUtf8Bytes(str, maxBytes) {
       if (maxBytes <= 0 || str.length === 0) return ''
       let bytes = 0
       let end = 0
       const len = str.length
       for (let i = 0; i < len; i++) {
         const code = _ReflectApply(_StringCharCodeAt, str, [i])
         let charBytes = 3
         let step = 1
         if (code < 0x80) {
           charBytes = 1
         } else if (code < 0x800) {
           charBytes = 2
         } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < len) {
           const next = _ReflectApply(_StringCharCodeAt, str, [i + 1])
           if (next >= 0xdc00 && next <= 0xdfff) {
             charBytes = 4
             step = 2
           }
         }
         if (bytes + charBytes > maxBytes) break
         bytes += charBytes
         end = i + step
         if (step === 2) i += 1
       }
       return _ReflectApply(_StringSlice, str, [0, end])
     }

     function capErrorMessage(err) {
       let msg = 'Unknown error'
       try {
         if (err && typeof err === 'object' && typeof err.message === 'string') {
           msg = err.message
         } else if (typeof err === 'string') {
           msg = err
         } else {
           msg = _String(err)
         }
       } catch {
         msg = 'Unknown error'
       }
       // Fast slice before measuring UTF-8 bytes so a multi-MB error message is never fully scanned
       const rough = msg.length > _maxErrorBytes ? _ReflectApply(_StringSlice, msg, [0, _maxErrorBytes]) : msg
       return sliceToMaxUtf8Bytes(rough, _maxErrorBytes)
     }

     function getBinaryByteLength(value, tag) {
       try {
         if (_ArrayBufferIsView(value)) {
           if (tag === '[object DataView]' && _DataViewByteLength) {
             return _ReflectApply(_DataViewByteLength, value, [])
           }
           if (_TypedArrayByteLength) {
             return _ReflectApply(_TypedArrayByteLength, value, [])
           }
         }
         if (tag === '[object ArrayBuffer]' && _ArrayBufferByteLength) {
           return _ReflectApply(_ArrayBufferByteLength, value, [])
         }
         if (tag === '[object SharedArrayBuffer]' && _SharedArrayBufferByteLength) {
           return _ReflectApply(_SharedArrayBufferByteLength, value, [])
         }
       } catch {
         return -1
       }
       return -1
     }

     function getTypedArrayLength(value) {
       if (_ArrayBufferIsView(value) && _TypedArrayLength) {
         try {
           return _ReflectApply(_TypedArrayLength, value, [])
         } catch {
           return -1
         }
       }
       return -1
     }

     function serializeJsonStrict(rootValue, maxBytes, limitErrorMessage) {
       let usedBytes = 0
       let nodeCount = 0
       const parts = []
       const ancestors = new _WeakSet()

       function appendAscii(token) {
         const len = token.length
         if (usedBytes + len > maxBytes) throw LIMIT_SENTINEL
         usedBytes += len
         _ReflectApply(_ArrayPush, parts, [token])
       }

       function appendJsonString(str) {
         // Every JS UTF-16 code unit encodes to at least 1 UTF-8 byte in JSON,
         // plus 2 bytes for surrounding quotes — O(1) fast reject for huge strings.
         if (str.length + 2 > maxBytes - usedBytes) throw LIMIT_SENTINEL
         appendAscii('"')
         const len = str.length
         if (len <= CHUNK_SIZE) {
           const escaped = _JSONStringify(str)
           const inner = _ReflectApply(_StringSlice, escaped, [1, escaped.length - 1])
           const bytes = utf8ByteLength(inner)
           if (usedBytes + bytes + 1 > maxBytes) throw LIMIT_SENTINEL
           usedBytes += bytes
           _ReflectApply(_ArrayPush, parts, [inner])
         } else {
           let offset = 0
           while (offset < len) {
             let end = _MathMin(len, offset + CHUNK_SIZE)
             if (end < len) {
               const lastCode = _ReflectApply(_StringCharCodeAt, str, [end - 1])
               if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
                 end -= 1
               }
             }
             const chunk = _ReflectApply(_StringSlice, str, [offset, end])
             const escaped = _JSONStringify(chunk)
             const inner = _ReflectApply(_StringSlice, escaped, [1, escaped.length - 1])
             const bytes = utf8ByteLength(inner)
             if (usedBytes + bytes + 1 > maxBytes) throw LIMIT_SENTINEL
             usedBytes += bytes
             _ReflectApply(_ArrayPush, parts, [inner])
             offset = end
           }
         }
         appendAscii('"')
       }

       function writeValue(value, depth) {
         if (++nodeCount > _maxNodes) throw LIMIT_SENTINEL
         if (depth > _maxDepth) throw DEPTH_SENTINEL

         if (value === null) {
           appendAscii('null')
           return
         }

         const t = typeof value
         if (t === 'boolean') {
           appendAscii(value ? 'true' : 'false')
           return
         }
         if (t === 'number') {
           appendAscii(_NumberIsFinite(value) ? _String(value) : 'null')
           return
         }
         if (t === 'string') {
           appendJsonString(value)
           return
         }
         if (t === 'bigint') {
           throw new TypeError('Do not know how to serialize a BigInt')
         }
         if (t !== 'object') {
           appendAscii('null')
           return
         }

         const tag = _ReflectApply(_ObjectProtoToString, value, [])
         if (tag === '[object String]') {
           try {
             appendJsonString(_ReflectApply(_StringValueOf, value, []))
             return
           } catch {
             // Spoofed Symbol.toStringTag — fall through to normal object serialization
           }
         }
         if (tag === '[object Number]') {
           try {
             const num = _ReflectApply(_NumberValueOf, value, [])
             appendAscii(_NumberIsFinite(num) ? _String(num) : 'null')
             return
           } catch {
             // Spoofed Symbol.toStringTag — fall through
           }
         }
         if (tag === '[object Boolean]') {
           try {
             appendAscii(_ReflectApply(_BooleanValueOf, value, []) ? 'true' : 'false')
             return
           } catch {
             // Spoofed Symbol.toStringTag — fall through
           }
         }
         if (tag === '[object Date]') {
           try {
             const iso = _ReflectApply(_DateToISOString, value, [])
             appendJsonString(iso)
             return
           } catch (dateErr) {
             if (dateErr && dateErr.name === 'RangeError') {
               appendAscii('null')
               return
             }
             // Spoofed Symbol.toStringTag (TypeError) — fall through
           }
         }

         const binaryLen = getBinaryByteLength(value, tag)
         if (binaryLen >= 0) {
           if (binaryLen > maxBytes - usedBytes) throw LIMIT_SENTINEL
           if (tag === '[object ArrayBuffer]' || tag === '[object SharedArrayBuffer]' || tag === '[object DataView]') {
             appendAscii('{}')
             return
           }
           // TypedArrays serialize as {"0":n,"1":n,...} (>= 6 bytes per element)
           const taLen = getTypedArrayLength(value)
           if (taLen > 0 && taLen * 6 > maxBytes - usedBytes) {
             throw LIMIT_SENTINEL
           }
         }

         // Ancestry-only cycle tracking: cycles become "[Circular]", while
         // non-cyclic aliased references are serialized and charged every time.
         if (_ReflectApply(_WeakSetHas, ancestors, [value])) {
           appendJsonString('[Circular]')
           return
         }

         _ReflectApply(_WeakSetAdd, ancestors, [value])
         try {
           if (_ArrayIsArray(value)) {
             const len = value.length
             // Minimum JSON array size for len elements is '[' + ']' + len chars + (len - 1) commas = 2*len + 1
             if (len > 0 && 2 * len + 1 > maxBytes - usedBytes) throw LIMIT_SENTINEL
             appendAscii('[')
             for (let i = 0; i < len; i++) {
               if (i > 0) appendAscii(',')
               const el = value[i]
               const et = typeof el
               if (el === undefined || et === 'function' || et === 'symbol') {
                 appendAscii('null')
               } else {
                 writeValue(el, depth + 1)
               }
             }
             appendAscii(']')
             return
           }

           appendAscii('{')
           const keys = _ObjectKeys(value)
           if (keys.length > _maxNodes) throw LIMIT_SENTINEL
           let wroteAny = false
           for (let i = 0; i < keys.length; i++) {
             if (++nodeCount > _maxNodes) throw LIMIT_SENTINEL
             const k = keys[i]
             const v = value[k]
             const vt = typeof v
             if (v === undefined || vt === 'function' || vt === 'symbol') continue
             if (wroteAny) appendAscii(',')
             appendJsonString(k)
             appendAscii(':')
             writeValue(v, depth + 1)
             wroteAny = true
           }
           appendAscii('}')
         } finally {
           _ReflectApply(_WeakSetDelete, ancestors, [value])
         }
       }

       try {
         writeValue(rootValue, 0)
         return { ok: true, json: _ReflectApply(_ArrayJoin, parts, ['']) }
       } catch (err) {
         if (err === LIMIT_SENTINEL) {
           return { ok: false, error: limitErrorMessage }
         }
         if (err === DEPTH_SENTINEL) {
           return { ok: false, error: 'Sandbox output exceeded maximum nesting depth of ' + _maxDepth }
         }
         return { ok: false, error: capErrorMessage(err) }
       }
     }

     function formatConsoleEntry(args, maxChars, maxBytes) {
       let usedChars = 0
       let usedBytes = 0
       let nodeCount = 0
       let truncated = false
       const parts = []
       const ancestors = new _WeakSet()

       function pushText(text) {
         if (text.length === 0) return
         const remChars = maxChars - usedChars
         const remBytes = maxBytes - usedBytes
         if (remChars <= 0 || remBytes <= 0) {
           truncated = true
           throw TRUNCATE_SENTINEL
         }
         let candidate = text
         let didCut = false
         if (candidate.length > remChars) {
           let cut = remChars
           const lastCode = _ReflectApply(_StringCharCodeAt, candidate, [cut - 1])
           if (lastCode >= 0xd800 && lastCode <= 0xdbff && cut > 0) {
             cut -= 1
           }
           candidate = _ReflectApply(_StringSlice, candidate, [0, cut])
           didCut = true
         }
         let bytes = utf8ByteLength(candidate)
         if (bytes > remBytes) {
           candidate = sliceToMaxUtf8Bytes(candidate, remBytes)
           bytes = utf8ByteLength(candidate)
           didCut = true
         }
         if (candidate.length > 0) {
           _ReflectApply(_ArrayPush, parts, [candidate])
           usedChars += candidate.length
           usedBytes += bytes
         }
         if (didCut) {
           truncated = true
           throw TRUNCATE_SENTINEL
         }
       }

       function writeJsonStringTrunc(str) {
         pushText('"')
         const remChars = maxChars - usedChars
         const sliceLen = _MathMin(str.length, remChars + 1)
         const sample = sliceLen < str.length ? _ReflectApply(_StringSlice, str, [0, sliceLen]) : str
         const escaped = _JSONStringify(sample)
         const inner = _ReflectApply(_StringSlice, escaped, [1, escaped.length - 1])
         pushText(inner)
         if (sliceLen < str.length) {
           truncated = true
           throw TRUNCATE_SENTINEL
         }
         pushText('"')
       }

       function writeJsonTrunc(value, depth) {
         if (++nodeCount > 5000) {
           truncated = true
           throw TRUNCATE_SENTINEL
         }
         if (depth > _maxDepth) {
           pushText('"[MaxDepth]"')
           return
         }
         if (value === null) {
           pushText('null')
           return
         }
         const t = typeof value
         if (t === 'boolean') {
           pushText(value ? 'true' : 'false')
           return
         }
         if (t === 'number') {
           pushText(_NumberIsFinite(value) ? _String(value) : 'null')
           return
         }
         if (t === 'string') {
           writeJsonStringTrunc(value)
           return
         }
         if (t === 'bigint') {
           pushText(_String(value))
           return
         }
         if (t !== 'object') {
           pushText('null')
           return
         }

         const tag = _ReflectApply(_ObjectProtoToString, value, [])
         if (tag === '[object String]') {
           try {
             writeJsonStringTrunc(_ReflectApply(_StringValueOf, value, []))
             return
           } catch (boxErr) {
             if (boxErr === TRUNCATE_SENTINEL) throw boxErr
           }
         }
         if (tag === '[object Number]') {
           try {
             const num = _ReflectApply(_NumberValueOf, value, [])
             pushText(_NumberIsFinite(num) ? _String(num) : 'null')
             return
           } catch (boxErr) {
             if (boxErr === TRUNCATE_SENTINEL) throw boxErr
           }
         }
         if (tag === '[object Boolean]') {
           try {
             pushText(_ReflectApply(_BooleanValueOf, value, []) ? 'true' : 'false')
             return
           } catch (boxErr) {
             if (boxErr === TRUNCATE_SENTINEL) throw boxErr
           }
         }
         if (tag === '[object Date]') {
           try {
             writeJsonStringTrunc(_ReflectApply(_DateToISOString, value, []))
             return
           } catch (dateErr) {
             if (dateErr === TRUNCATE_SENTINEL) throw dateErr
             if (dateErr && dateErr.name === 'RangeError') {
               pushText('null')
               return
             }
           }
         }

         const binaryLen = getBinaryByteLength(value, tag)
         if (binaryLen >= 0) {
           if (tag === '[object ArrayBuffer]' || tag === '[object SharedArrayBuffer]' || tag === '[object DataView]') {
             pushText('{}')
             return
           }
           const taLen = getTypedArrayLength(value)
           if (taLen >= 0) {
             pushText('{')
             for (let i = 0; i < taLen; i++) {
               if (i > 0) pushText(',')
               pushText('"' + i + '":' + _String(value[i]))
             }
             pushText('}')
             return
           }
         }

         if (_ReflectApply(_WeakSetHas, ancestors, [value])) {
           pushText('"[Circular]"')
           return
         }

         _ReflectApply(_WeakSetAdd, ancestors, [value])
         try {
           if (_ArrayIsArray(value)) {
             pushText('[')
             const len = value.length
             for (let i = 0; i < len; i++) {
               if (++nodeCount > 5000) {
                 truncated = true
                 throw TRUNCATE_SENTINEL
               }
               if (i > 0) pushText(',')
               const el = value[i]
               const et = typeof el
               if (el === undefined || et === 'function' || et === 'symbol') {
                 pushText('null')
               } else {
                 writeJsonTrunc(el, depth + 1)
               }
             }
             pushText(']')
             return
           }

           pushText('{')
           const keys = _ObjectKeys(value)
           let wroteAny = false
           for (let i = 0; i < keys.length; i++) {
             if (++nodeCount > 5000) {
               truncated = true
               throw TRUNCATE_SENTINEL
             }
             const k = keys[i]
             const v = value[k]
             const vt = typeof v
             if (v === undefined || vt === 'function' || vt === 'symbol') continue
             if (wroteAny) pushText(',')
             writeJsonStringTrunc(k)
             pushText(':')
             writeJsonTrunc(v, depth + 1)
             wroteAny = true
           }
           pushText('}')
         } finally {
           _ReflectApply(_WeakSetDelete, ancestors, [value])
         }
       }

       try {
         const len = args.length
         for (let i = 0; i < len; i++) {
           if (i > 0) pushText(' ')
           const arg = args[i]
           if (typeof arg === 'string') {
             const remChars = maxChars - usedChars
             if (arg.length > remChars) {
               pushText(_ReflectApply(_StringSlice, arg, [0, remChars + 1]))
             } else {
               pushText(arg)
             }
           } else if (arg === undefined) {
             pushText('undefined')
           } else if (typeof arg === 'bigint' || typeof arg === 'function' || typeof arg === 'symbol') {
             pushText(_String(arg))
           } else {
             try {
               writeJsonTrunc(arg, 0)
             } catch (err) {
               if (err === TRUNCATE_SENTINEL) throw err
               pushText(_String(arg))
             }
           }
         }
       } catch (err) {
         if (err !== TRUNCATE_SENTINEL) {
           // Ignore formatting error on exotic objects
         }
       }

       let line = _ReflectApply(_ArrayJoin, parts, [''])
       if (truncated) {
         if (maxBytes >= 3) {
           if (utf8ByteLength(line) + 3 > maxBytes) {
             line = sliceToMaxUtf8Bytes(line, maxBytes - 3)
           }
           line += '...'
         } else {
           line = sliceToMaxUtf8Bytes(line, maxBytes)
         }
       }
       return line
     }

     let _logCount = 0
     let _totalLogBytes = 0

     function emitConsole(args) {
       if (_logCount >= _maxLogEntries) return
       const remainingBytes = _maxLogBytes - _totalLogBytes
       if (remainingBytes <= 0) return
       const line = formatConsoleEntry(args, _maxLogEntryLength, remainingBytes)
       const lineBytes = utf8ByteLength(line)
       if (lineBytes > remainingBytes) return
       if (line.length === 0 && args.length > 0 && args[0] !== '') {
         _totalLogBytes = _maxLogBytes
         return
       }
       _logCount += 1
       _totalLogBytes += lineBytes
       _logCb(line)
     }

     globalThis.console = {
       log:   (...a) => emitConsole(a),
       info:  (...a) => emitConsole(a),
       warn:  (...a) => emitConsole(a),
       error: (...a) => emitConsole(a),
       debug: (...a) => emitConsole(a),
     }

     return {
       async runAndPack(normalizedCode) {
         try {
           const factory = _ReflectApply(_Function, undefined, ['return (\\n' + normalizedCode + '\\n)'])
           const userFn = _ReflectApply(factory, undefined, [])
           if (typeof userFn !== 'function') {
             return { ok: false, error: 'Code must evaluate to an executable function' }
           }
           const value = await _ReflectApply(userFn, undefined, [])
           if (value === undefined || typeof value === 'function' || typeof value === 'symbol') {
             return { ok: true, kind: 'undefined' }
           }
           const packed = serializeJsonStrict(
             value,
             _maxOutputBytes,
             'Sandbox output exceeded maximum size of ' + _maxOutputBytes + ' bytes'
           )
           if (!packed.ok) return packed
           return { ok: true, kind: 'json', json: packed.json }
         } catch (err) {
           return { ok: false, error: capErrorMessage(err) }
         }
       },

       packHostArgs(args) {
         const encoded = []
         const len = args.length
         for (let i = 0; i < len; i++) {
           const arg = args[i]
           _ReflectApply(_ArrayPush, encoded, [arg === undefined ? 0 : [1, arg]])
         }
         return serializeJsonStrict(
           encoded,
           _maxOutputBytes,
           'Host call arguments exceeded maximum size of ' + _maxOutputBytes + ' bytes'
         )
       },
     }`,
    [
      logCb,
      maxOutputSize,
      maxLogBytes,
      MAX_LOG_ENTRIES,
      MAX_LOG_ENTRY_LENGTH,
      MAX_ERROR_MESSAGE_BYTES,
      MAX_SERIALIZE_DEPTH,
      MAX_SERIALIZE_NODES,
    ],
    { result: { reference: true } }
  )

  const runAndPackRef = await runtimeObjRef.get('runAndPack', { reference: true })
  const packHostArgsRef = await runtimeObjRef.get('packHostArgs', { reference: true })
  runtimeObjRef.release()

  return { runAndPackRef, packHostArgsRef }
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
  globals: Record<string, unknown>,
  packHostArgsRef: SandboxRuntimeRefs['packHostArgsRef'],
  maxOutputSize: number,
  deadlineMs: number,
  pendingWakeups: Array<() => void>
): Promise<void> {
  const jail = ctx.global

  for (const [key, value] of Object.entries(globals)) {
    if (value === null || value === undefined) {
      await jail.set(key, value as null | undefined)
      continue
    }

    if (typeof value === 'function') {
      await injectFn(
        ctx,
        value as (...a: unknown[]) => unknown,
        `globalThis[${JSON.stringify(key)}]`,
        packHostArgsRef,
        maxOutputSize,
        deadlineMs,
        pendingWakeups
      )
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
        await injectFn(
          ctx,
          fn,
          `globalThis[${JSON.stringify(key)}][${JSON.stringify(prop)}]`,
          packHostArgsRef,
          maxOutputSize,
          deadlineMs,
          pendingWakeups
        )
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
 * Arguments are serialized and size-checked inside the isolate via `packHostArgsRef`
 * BEFORE crossing to the host process so oversized or aliased-reference arguments
 * cannot blow up host memory.
 */
async function injectFn(
  ctx: ivm.Context,
  fn: (...a: unknown[]) => unknown,
  target: string,
  packHostArgsRef: SandboxRuntimeRefs['packHostArgsRef'],
  maxOutputSize: number,
  deadlineMs: number,
  pendingWakeups: Array<() => void>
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
    (argsJson: unknown) => {
      if (aborted) {
        pending.result = { ok: false, e: 'Sandbox execution timed out' }
        Atomics.store(signal, 0, 1)
        Atomics.notify(signal, 0)
        return
      }
      try {
        if (typeof argsJson !== 'string' || Buffer.byteLength(argsJson, 'utf8') > maxOutputSize) {
          throw new Error(`Host call arguments exceeded maximum size of ${maxOutputSize} bytes`)
        }
        const encoded = JSON.parse(argsJson) as Array<0 | [1, unknown]>
        const unpackedArgs = Array.isArray(encoded)
          ? encoded.map((slot) => (slot === 0 ? undefined : slot[1]))
          : []
        const ret = fn(...unpackedArgs)
        const p = ret instanceof Promise ? ret : Promise.resolve(ret)
        p.then(
          (v) => {
            if (aborted) return
            pending.result = { ok: true, v }
            Atomics.store(signal, 0, 1)
            Atomics.notify(signal, 0)
          },
          (e: unknown) => {
            if (aborted) return
            const message = e instanceof Error ? e.message : String(e)
            pending.result = { ok: false, e: message }
            Atomics.store(signal, 0, 1)
            Atomics.notify(signal, 0)
          }
        )
      } catch (e) {
        if (aborted) return
        const message = e instanceof Error ? e.message : String(e)
        pending.result = { ok: false, e: message }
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
    `const _s=$0,_sig=new Int32Array(_s),_start=$1,_get=$2,_pack=$3,_deadline=$4,_wait=Atomics.wait,_now=Date.now,_Error=Error
     ${target} = function(...a) {
       const remaining = _deadline - _now()
       if (remaining <= 0) throw new _Error('Execution timed out')
       const packed = _pack(a)
       if (!packed.ok) throw new _Error(packed.error)
       _start(packed.json)
       const status = _wait(_sig, 0, 0, remaining)
       if (status === 'timed-out') throw new _Error('Execution timed out')
       const r = _get()
       if (!r.ok) throw new _Error(r.e)
       return r.v
     }`,
    [new ivm.ExternalCopy(sab).copyInto(), startCb, getResultCb, packHostArgsRef.derefInto(), deadlineMs]
  )
}

function createHostLogPusher(logs: string[], maxLogBytes: number): (line: unknown) => void {
  let totalHostLogBytes = 0
  return (line: unknown) => {
    if (logs.length >= MAX_LOG_ENTRIES) return
    if (typeof line !== 'string') return
    const remaining = maxLogBytes - totalHostLogBytes
    if (remaining <= 0) return
    const bytes = Buffer.byteLength(line, 'utf8')
    if (bytes <= remaining) {
      logs.push(line)
      totalHostLogBytes += bytes
      return
    }
    const trimmed = truncateUtf8String(line, remaining)
    if (trimmed.length > 0) {
      logs.push(trimmed)
      totalHostLogBytes += Buffer.byteLength(trimmed, 'utf8')
    }
  }
}

function truncateUtf8String(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return ''
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text
  const sliced = Buffer.from(text, 'utf8').subarray(0, maxBytes).toString('utf8')
  return sliced.replace(/\uFFFD+$/, '')
}

function capHostErrorMessage(message: string): string {
  return truncateUtf8String(message, MAX_ERROR_MESSAGE_BYTES)
}
