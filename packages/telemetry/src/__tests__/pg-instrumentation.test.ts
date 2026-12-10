import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

/**
 * Guards that an OTLP-backed telemetry provider actually instruments `pg`, so a
 * database query emits a span. This is the capability that makes worker/scheduler
 * DB work visible (the `queue worker` bootstrap in `@open-mercato/cli` initializes
 * telemetry BEFORE it loads MikroORM's Postgres driver precisely so these spans
 * are captured — see packages/cli/src/bin.ts).
 *
 * It runs in a real child Node process rather than in-process: OpenTelemetry's
 * pg instrumentation patches `pg` via require-in-the-middle, which jest's module
 * system does not exercise faithfully (the sibling otlp-integration.test.ts wires
 * `instrumentations: []` for that reason). No database is needed — a connection to
 * a dead port still drives the query path, and the instrumentation records the
 * span before the underlying call fails.
 * The server-error case uses a minimal in-process PostgreSQL wire server that
 * answers every query with an ErrorResponse echoing a sentinel, so the export of
 * a real server-side failure is checked without a database.
 */
const pkgRoot = path.resolve(__dirname, '../..')
const PROBE_TIMEOUT_MS = 120_000

const CHILD_SCRIPT = `
import assert from 'node:assert/strict'
import { writeSync } from 'node:fs'
const stage = (name) => writeSync(2, 'STAGE=' + name + '\\n')
stage('import-provider')
const { OtlpProvider } = await import('@open-mercato/telemetry/provider/otlp-provider')
const { setActiveProvider } = await import('@open-mercato/telemetry/provider/registry')
const { InMemorySpanExporter, SimpleSpanProcessor } = await import('@opentelemetry/sdk-trace-base')

// No 'instrumentations' override: the provider's DEFAULT list must include the
// pg instrumentation (with PII-safe options), or this probe records no span.
const exporter = new InMemorySpanExporter()
const processor = new SimpleSpanProcessor(exporter)
const provider = new OtlpProvider({
  spanProcessors: [processor],
  logRecordProcessors: [],
  metricReaders: [],
})
// start() BEFORE pg is imported — the ordering the CLI bootstrap guarantees.
stage('start-provider')
await provider.start()
setActiveProvider(provider)

stage('import-pg')
const pgModule = await import('pg')
const Client = (pgModule.default ?? pgModule).Client
const client = new Client({
  host: '127.0.0.1', port: 1, connectionTimeoutMillis: 200,
  user: 'telemetry-probe', database: 'telemetry-probe',
})
const ended = new Promise((resolve) => client.once('end', resolve))
try {
  stage('connect')
  await assert.rejects(client.connect())
  if (process.argv[2] === 'socket-ended') {
    stage('wait-socket-end')
    await ended
  }
  stage('close-client')
  await client.end()
  stage('query')
  await assert.rejects(client.query('SELECT $1::text', ['pii-sentinel-value']))
  stage('inlined-query')
  await assert.rejects(client.query('select "s0".* from "sessions" as "s0" where "s0"."id" = \\'pii-sentinel-value\\' limit 1'))
  stage('in-and-array-query')
  await assert.rejects(
    client.query(
      'select "i0".* from "items" as "i0" where "i0"."id" in (1, 2, 3) and "i0"."tag" = ANY(ARRAY[\\'a\\', \\'pii-sentinel-value\\', \\'c\\'])',
    ),
  )
  stage('multi-row-values-query')
  await assert.rejects(
    client.query(
      'insert into "items" ("id", "name") values (1, \\'pii-sentinel-value\\'), (2, \\'second-row\\'), (3, \\'third-row\\') returning "id"',
    ),
  )
  stage('oversized-query')
  const clause = ' and "c" = \\'pii-sentinel-value-0123456789\\''
  const oversizedQuery =
    'select * from "oversized_items" where "id" = 1' + clause.repeat(Math.ceil((65536 + 4096) / clause.length))
  await assert.rejects(client.query(oversizedQuery))
  stage('flush-spans')
  await processor.forceFlush()
  const spans = exporter.getFinishedSpans().map((span) => ({ name: span.name, attributes: span.attributes }))
  stage('shutdown-provider')
  await provider.shutdown()
  stage('shutdown-finished')
  console.log('SPANS=' + JSON.stringify(spans))
} finally {
  await client.end()
  await provider.shutdown()
}
`

const SERVER_ERROR_SCRIPT = `
import net from 'node:net'
const { OtlpProvider } = await import('@open-mercato/telemetry/provider/otlp-provider')
const { InMemorySpanExporter, SimpleSpanProcessor } = await import('@opentelemetry/sdk-trace-base')

const exporter = new InMemorySpanExporter()
const processor = new SimpleSpanProcessor(exporter)
const provider = new OtlpProvider({ spanProcessors: [processor], logRecordProcessors: [], metricReaders: [] })
await provider.start()

const cstr = (value) => Buffer.concat([Buffer.from(value), Buffer.alloc(1)])
const frame = (type, body) => {
  const header = Buffer.alloc(5)
  header.write(type, 0)
  header.writeInt32BE(body.length + 4, 1)
  return Buffer.concat([header, body])
}
const int32 = (value) => { const buffer = Buffer.alloc(4); buffer.writeInt32BE(value); return buffer }
const readyForQuery = frame('Z', Buffer.from('I'))
const errorResponse = frame('E', Buffer.concat([
  Buffer.from('S'), cstr('ERROR'),
  Buffer.from('V'), cstr('ERROR'),
  Buffer.from('C'), cstr('22P02'),
  Buffer.from('M'), cstr('invalid input syntax for type uuid: "pii-sentinel-value"'),
  Buffer.alloc(1),
]))

const server = net.createServer((socket) => {
  let pending = Buffer.alloc(0)
  let started = false
  socket.on('data', (chunk) => {
    pending = Buffer.concat([pending, chunk])
    while (true) {
      if (!started) {
        if (pending.length < 4) return
        const length = pending.readInt32BE(0)
        if (pending.length < length) return
        pending = pending.subarray(length)
        started = true
        socket.write(Buffer.concat([frame('R', int32(0)), readyForQuery]))
        continue
      }
      if (pending.length < 5) return
      const type = String.fromCharCode(pending[0])
      const length = pending.readInt32BE(1)
      if (pending.length < length + 1) return
      pending = pending.subarray(length + 1)
      if (type === 'X') { socket.end(); return }
      if (type === 'Q' || type === 'S') socket.write(Buffer.concat([errorResponse, readyForQuery]))
    }
  })
})
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))

const pgModule = await import('pg')
const Client = (pgModule.default ?? pgModule).Client
const client = new Client({ host: '127.0.0.1', port: server.address().port, user: 'telemetry-probe', database: 'telemetry-probe' })
try {
  await client.connect()
  const failures = []
  for (const [text, values] of [['SELECT $1::uuid', ['pii-sentinel-value']], ["select 'pii-sentinel-value'::uuid", undefined]]) {
    try { await client.query(text, values) } catch (error) { failures.push(error.code) }
  }
  if (failures.join(',') !== '22P02,22P02') throw new Error('[internal] fake server did not fail both queries: ' + failures.join(','))
  await processor.forceFlush()
  const spans = exporter.getFinishedSpans().map((span) => ({
    name: span.name,
    attributes: span.attributes,
    status: span.status,
    events: span.events.map((event) => ({ name: event.name, attributes: event.attributes })),
  }))
  console.log('SPANS=' + JSON.stringify(spans))
} finally {
  await client.end().catch(() => undefined)
  server.close()
  await provider.shutdown()
}
`

type ProbeSpan = { name: string; attributes: Record<string, unknown>
  status?: { code: number; message?: string }
  events?: Array<{ name: string; attributes?: Record<string, unknown> }>
}

function runChild(order: string, script = CHILD_SCRIPT): ProbeSpan[] {
  // The script must live inside the package tree: ESM resolves bare specifiers
  // (`@open-mercato/telemetry`, `@opentelemetry/*`, `pg`) relative to the file's
  // location, not the process cwd.
  const scriptFile = path.join(pkgRoot, `.pg-instrumentation-probe.${process.pid}.mjs`)
  fs.writeFileSync(scriptFile, script)
  try {
    const result = spawnSync(process.execPath, [scriptFile, order], {
      cwd: pkgRoot,
      encoding: 'utf8',
      env: {
        ...process.env,
        TELEMETRY_BACKEND: 'otlp',
        OTEL_EXPORTER_OTLP_ENDPOINT: 'http://127.0.0.1:1',
        OM_LOG_LEVEL: 'error',
      },
      timeout: PROBE_TIMEOUT_MS,
    })
    const line = (result.stdout || '').split('\n').find((candidate) => candidate.startsWith('SPANS='))
    if (result.error || result.status !== 0 || result.signal || !line) {
      throw new Error(`[internal] child probe failed.\nerror: ${result.error?.message ?? 'none'}\nstatus: ${result.status}\nsignal: ${result.signal}\nstdout: ${result.stdout}\nstderr: ${result.stderr}`)
    }
    return JSON.parse(line.slice('SPANS='.length)) as ProbeSpan[]
  } finally {
    fs.rmSync(scriptFile, { force: true })
  }
}

describe('OTLP provider pg instrumentation', () => {
  it.each(['connect-rejected', 'socket-ended'])(
    'emits a pg query span without leaking bound parameter values after %s',
    (order) => {
      const spans = runChild(order)
      expect(spans.some((span) => span.name.startsWith('pg.query'))).toBe(true)
      // enhancedDatabaseReporting must stay off in the provider's default wiring,
      // and values inlined into the SQL text (as MikroORM sends every query) must
      // be sanitized out: the statement shape may appear, the values must not.
      const serialized = JSON.stringify(spans)
      expect(serialized).not.toContain('pii-sentinel-value')
      expect(serialized).not.toContain('second-row')
      expect(serialized).not.toContain('third-row')

      const statements = spans.flatMap((span) => [span.attributes['db.query.text'], span.attributes['db.statement']])
      expect(statements).toContain('select "s0".* from "sessions" as "s0" where "s0"."id" = ? limit ?')

      const inAndArrayExpected =
        'select "i0".* from "items" as "i0" where "i0"."id" in (?) and "i0"."tag" = ANY(ARRAY[?])'
      const inAndArraySpan = spans.find((span) => span.attributes['db.query.text'] === inAndArrayExpected)
      expect(inAndArraySpan).toBeDefined()
      expect(inAndArraySpan?.attributes['db.statement']).toBe(inAndArrayExpected)

      const valuesExpected = 'insert into "items" ("id", "name") values (?, ?), ... returning "id"'
      const valuesSpan = spans.find((span) => span.attributes['db.query.text'] === valuesExpected)
      expect(valuesSpan).toBeDefined()
      expect(valuesSpan?.attributes['db.statement']).toBe(valuesExpected)

      const oversizedSpan = spans.find(
        (span) =>
          typeof span.attributes['db.query.text'] === 'string' &&
          span.attributes['db.query.text'].startsWith('select * from "oversized_items" where "id" = ?'),
      )
      expect(oversizedSpan).toBeDefined()
      const oversizedText = oversizedSpan!.attributes['db.query.text'] as string
      expect(oversizedText).not.toBe('[redacted]')
      expect(oversizedText.endsWith(' /* truncated */')).toBe(true)
      expect(Buffer.byteLength(oversizedText, 'utf8')).toBeLessThanOrEqual(65_536 + ' /* truncated */'.length)
      expect(oversizedSpan!.attributes['db.statement']).toBe(oversizedText)
    },
    PROBE_TIMEOUT_MS + 10_000,
  )

  it(
    'exports a failed pg query with the SQLSTATE classification and without the value the server echoed',
    () => {
      const spans = runChild('server-error', SERVER_ERROR_SCRIPT).filter((span) => span.name.startsWith('pg.query'))
      expect(spans).toHaveLength(2)
      expect(JSON.stringify(spans)).not.toContain('pii-sentinel-value')
      for (const span of spans) {
        expect(span.status).toEqual({ code: 2, message: "PostgreSQL error of type 'error' occurred (code: 22P02)" })
        expect(span.events).toEqual([
          { name: 'exception', attributes: { 'exception.message': "PostgreSQL error of type 'error' occurred (code: 22P02)" } },
        ])
      }
    },
    PROBE_TIMEOUT_MS + 10_000,
  )
})
