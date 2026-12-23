import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import {
  acquireDevSessionWithRecovery,
  extractWindowsCommandPaths,
  resolveWindowsProcessWorkspace,
} from '../dev-session-recovery.mjs'
import { parseWindowsProcessTable } from '../dev-shutdown-utils.mjs'
import { DevSessionConflictError } from '../dev-session-guard.mjs'

function orphanFixture(context) {
  const workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'om-session-recovery-'))
  const lockDirectory = path.join(workspaceRoot, '.mercato', 'dev-session.lock')
  const membersDirectory = path.join(lockDirectory, 'members')
  fs.mkdirSync(membersDirectory, { recursive: true })
  const owner = {
    token: randomUUID(), pid: process.pid, role: 'MCP server', mode: 'dev:direct:compact',
    workspaceRoot, url: 'http://localhost:3000', transferredAt: new Date().toISOString(),
    startedAt: new Date(Date.now() - 20_000).toISOString(),
  }
  const ownerPath = path.join(lockDirectory, 'owner.json')
  fs.writeFileSync(ownerPath, JSON.stringify(owner))
  const memberPath = path.join(membersDirectory, `${process.pid}.json`)
  fs.writeFileSync(memberPath, JSON.stringify({ ...owner, heartbeatAt: new Date().toISOString() }))
  const record = { pid: process.pid, parentPid: 1, startedAt: new Date(Date.now() - 10_000).toString(), command: 'node MCP server' }
  const signals = []
  let running = true
  const dependencies = {
    interactive: true,
    confirm: async () => true,
    endpointAvailable: async () => true,
    inspectTree: () => running ? [record] : [],
    processWorkspace: () => workspaceRoot,
    signalTree: (records, signal) => {
      signals.push({ records, signal })
      running = false
      fs.rmSync(memberPath, { force: true })
      fs.writeFileSync(ownerPath, JSON.stringify({ ...owner, pid: 2147483647 }))
      return true
    },
    output: { write() {} },
    graceMs: 0,
  }
  context.after(() => fs.rmSync(workspaceRoot, { recursive: true, force: true }))
  return { workspaceRoot, lockDirectory, owner, ownerPath, record, signals, dependencies }
}

test('confirmed orphan recovery resumes acquisition after cleanup', async (context) => {
  const fixture = orphanFixture(context)
  let prompts = 0
  fixture.dependencies.confirm = async (description) => {
    prompts++
    assert.match(description, /MCP server/)
    assert.match(description, /3000/)
    return true
  }
  const session = await acquireDevSessionWithRecovery({ workspaceRoot: fixture.workspaceRoot, token: null }, fixture.dependencies)
  assert.equal(prompts, 1)
  assert.equal(fixture.signals.length, 1)
  assert.equal(fixture.signals[0].signal, 'SIGTERM')
  assert.equal(fixture.signals[0].records[0].pid, process.pid)
  session.release()
})

test('orphaned app-runtime processes may have cwd inside the workspace app directory', async (context) => {
  const fixture = orphanFixture(context)
  const appDirectory = path.join(fixture.workspaceRoot, 'apps', 'mercato')
  fs.mkdirSync(appDirectory, { recursive: true })
  fixture.dependencies.processWorkspace = () => appDirectory
  const session = await acquireDevSessionWithRecovery({ workspaceRoot: fixture.workspaceRoot, token: null }, fixture.dependencies)
  session.release()
  assert.equal(fixture.signals.length, 1)
})

for (const scenario of ['declined', 'noninteractive', 'unverifiable workspace', 'process table unavailable']) {
  test(`recovery never signals or unlocks when ${scenario}`, async (context) => {
    const fixture = orphanFixture(context)
    if (scenario === 'declined') fixture.dependencies.confirm = async () => false
    if (scenario === 'noninteractive') fixture.dependencies.interactive = false
    if (scenario === 'process table unavailable') {
      fixture.dependencies.inspectTree = () => []
      fixture.dependencies.confirm = async () => assert.fail('a live PID missing from the process table must not be offered for cleanup')
    }
    if (scenario === 'unverifiable workspace') {
      fixture.dependencies.processWorkspace = () => null
      fixture.dependencies.confirm = async () => assert.fail('an unverifiable session must not be offered for cleanup')
    }
    await assert.rejects(acquireDevSessionWithRecovery({ workspaceRoot: fixture.workspaceRoot, token: null }, fixture.dependencies), DevSessionConflictError)
    assert.deepEqual(fixture.signals, [])
    assert.equal(fs.existsSync(fixture.ownerPath), true)
  })
}

for (const scenario of ['active owner', 'occupied endpoint', 'setup owner without URL']) {
  test(`confirmed recovery stops a live ${scenario} session and continues`, async (context) => {
    const fixture = orphanFixture(context)
    const activeOwner = { ...fixture.owner, role: 'dev-runner', transferredAt: undefined }
    if (scenario === 'active owner') fs.writeFileSync(fixture.ownerPath, JSON.stringify(activeOwner))
    if (scenario === 'occupied endpoint') fixture.dependencies.endpointAvailable = async () => false
    if (scenario === 'setup owner without URL') {
      fs.writeFileSync(fixture.ownerPath, JSON.stringify({ ...activeOwner, role: 'starter', mode: 'setup:hybrid', url: null }))
      fixture.dependencies.endpointAvailable = async () => false
    }
    let description = ''
    fixture.dependencies.confirm = async (text) => {
      description = text
      return true
    }
    const session = await acquireDevSessionWithRecovery({ workspaceRoot: fixture.workspaceRoot, token: null }, fixture.dependencies)
    session.release()
    assert.match(description, /already owns this workspace/)
    assert.match(description, /still running in this workspace/)
    if (scenario === 'occupied endpoint') assert.match(description, /still serving/)
    if (scenario === 'setup owner without URL') assert.match(description, /mode setup:hybrid, URL unavailable/)
    assert.equal(fixture.signals.length, 1)
    assert.equal(fixture.signals[0].signal, 'SIGTERM')
  })
}

for (const scenario of ['reused PID', 'PID reused before heartbeat', 'other workspace']) {
  test(`confirmed recovery discards a stale lock without signaling when ${scenario}`, async (context) => {
    const fixture = orphanFixture(context)
    if (scenario === 'reused PID') fixture.record.startedAt = new Date(Date.now() + 20_000).toString()
    if (scenario === 'PID reused before heartbeat') {
      const memberPath = path.join(fixture.lockDirectory, 'members', `${process.pid}.json`)
      const member = JSON.parse(fs.readFileSync(memberPath, 'utf8'))
      fs.writeFileSync(memberPath, JSON.stringify({ ...member, registeredAt: new Date(Date.now() - 20000).toISOString() }))
    }
    if (scenario === 'other workspace') fixture.dependencies.processWorkspace = () => '/another-workspace'
    let description = ''
    fixture.dependencies.confirm = async (text) => {
      description = text
      return true
    }
    const session = await acquireDevSessionWithRecovery({ workspaceRoot: fixture.workspaceRoot, token: null }, fixture.dependencies)
    assert.match(description, /no longer running/)
    assert.match(description, /Clean up the stale session lock/)
    assert.deepEqual(fixture.signals, [])
    const owner = JSON.parse(fs.readFileSync(fixture.ownerPath, 'utf8'))
    assert.equal(owner.token, session.token)
    assert.notEqual(owner.token, fixture.owner.token)
    session.release()
    assert.equal(fs.existsSync(fixture.lockDirectory), false)
  })
}

test('declining a stale lock cleanup leaves the lock untouched', async (context) => {
  const fixture = orphanFixture(context)
  fixture.dependencies.processWorkspace = () => '/another-workspace'
  fixture.dependencies.confirm = async () => false
  await assert.rejects(acquireDevSessionWithRecovery({ workspaceRoot: fixture.workspaceRoot, token: null }, fixture.dependencies), DevSessionConflictError)
  assert.equal(JSON.parse(fs.readFileSync(fixture.ownerPath, 'utf8')).token, fixture.owner.token)
})

test('recovery refuses to stop the parent of the current launch', async (context) => {
  const fixture = orphanFixture(context)
  fixture.record.pid = process.ppid
  fixture.dependencies.inspectTree = () => [fixture.record, { ...fixture.record, pid: process.ppid, parentPid: 1 }].slice(1)
  fs.writeFileSync(fixture.ownerPath, JSON.stringify({ ...fixture.owner, pid: process.ppid }))
  fs.writeFileSync(path.join(fixture.lockDirectory, 'members', `${process.ppid}.json`), JSON.stringify({ ...fixture.owner, pid: process.ppid, heartbeatAt: new Date().toISOString() }))
  fs.rmSync(path.join(fixture.lockDirectory, 'members', `${process.pid}.json`))
  fixture.dependencies.confirm = async () => assert.fail('the parent launch must not be offered for cleanup')
  await assert.rejects(acquireDevSessionWithRecovery({ workspaceRoot: fixture.workspaceRoot, token: null }, fixture.dependencies), DevSessionConflictError)
  assert.deepEqual(fixture.signals, [])
})

test('recovery is idempotent: a second launch after cleanup acquires without prompting', async (context) => {
  const fixture = orphanFixture(context)
  const first = await acquireDevSessionWithRecovery({ workspaceRoot: fixture.workspaceRoot, token: null }, fixture.dependencies)
  first.release()
  fixture.dependencies.confirm = async () => assert.fail('no prompt expected once the workspace is free')
  const second = await acquireDevSessionWithRecovery({ workspaceRoot: fixture.workspaceRoot, token: null }, fixture.dependencies)
  second.release()
})

test('a new owner acquired while consent was pending is never signaled', async (context) => {
  const fixture = orphanFixture(context)
  fixture.dependencies.confirm = async () => {
    fs.writeFileSync(fixture.ownerPath, JSON.stringify({ ...fixture.owner, token: randomUUID() }))
    return true
  }
  await assert.rejects(acquireDevSessionWithRecovery({ workspaceRoot: fixture.workspaceRoot, token: null }, fixture.dependencies), DevSessionConflictError)
  assert.deepEqual(fixture.signals, [])
})

test('parseWindowsProcessTable parses single-object and array CIM JSON outputs (#9308)', () => {
  const single = parseWindowsProcessTable(JSON.stringify({
    ProcessId: 21476,
    ParentProcessId: 1000,
    CreationDate: '2026-11-11T08:00:00.0000000Z',
    CommandLine: '"C:\\Program Files\\nodejs\\node.exe" "C:\\qa-wt\\weekly\\scripts\\dev.mjs"',
    ExecutablePath: 'C:\\Program Files\\nodejs\\node.exe',
  }))
  assert.equal(single.length, 1)
  assert.equal(single[0].pid, 21476)
  assert.equal(single[0].parentPid, 1000)
  assert.equal(single[0].startedAt, '2026-11-11T08:00:00.0000000Z')

  const invalid = parseWindowsProcessTable('{not-json')
  assert.equal(invalid, null)
})

test('extractWindowsCommandPaths and resolveWindowsProcessWorkspace verify Windows dev-session trees (#9308)', () => {
  const workspaceRoot = 'C:\\qa-wt\\weekly'
  const devRunner = {
    pid: 21476,
    parentPid: 1000,
    startedAt: '2026-11-11T08:00:00.000Z',
    command: '"C:\\Program Files\\nodejs\\node.exe" "c:\\QA-WT\\weekly\\scripts\\dev.mjs"',
    executablePath: 'C:\\Program Files\\nodejs\\node.exe',
  }
  const appServer = {
    pid: 21188,
    parentPid: 21476,
    startedAt: '2026-11-11T08:00:02.000Z',
    command: '"C:\\Program Files\\nodejs\\node.exe" "C:\\qa-wt\\weekly\\node_modules\\next\\dist\\bin\\next" dev',
    executablePath: 'C:\\Program Files\\nodejs\\node.exe',
  }
  const childWorker = {
    pid: 16664,
    parentPid: 21188,
    startedAt: '2026-11-11T08:00:04.000Z',
    command: '"C:\\Program Files\\nodejs\\node.exe" --enable-source-maps',
    executablePath: 'C:\\Program Files\\nodejs\\node.exe',
  }
  const unrelated = {
    pid: 99999,
    parentPid: 1,
    startedAt: '2026-11-11T08:00:05.000Z',
    command: '"C:\\Program Files\\nodejs\\node.exe" "C:\\other-repo\\index.js"',
    executablePath: 'C:\\Program Files\\nodejs\\node.exe',
  }

  assert.ok(extractWindowsCommandPaths(devRunner.command, devRunner.executablePath).some((p) => p.toLowerCase().includes('qa-wt\\weekly\\scripts\\dev.mjs')))
  assert.ok(resolveWindowsProcessWorkspace(devRunner.pid, { root: devRunner, tree: [devRunner, appServer, childWorker], workspaceRoot }))

  const allByPid = new Map([devRunner, appServer, childWorker].map((row) => [row.pid, row]))
  const verifiedPids = new Set([devRunner.pid, appServer.pid])
  assert.equal(
    resolveWindowsProcessWorkspace(childWorker.pid, { root: childWorker, tree: [childWorker], workspaceRoot, verifiedPids, allByPid }),
    workspaceRoot,
  )
  assert.equal(
    resolveWindowsProcessWorkspace(unrelated.pid, { root: unrelated, tree: [unrelated], workspaceRoot, verifiedPids, allByPid }),
    null,
  )
})

test('Windows recovery prompts and stops verified workspace processes instead of refusing (#9308)', async (context) => {
  const fixture = orphanFixture(context)
  const windowsRoot = 'C:\\qa-wt\\weekly'
  const devRunnerRow = {
    pid: process.pid,
    parentPid: 1,
    startedAt: new Date(Date.now() - 10_000).toISOString(),
    command: `"C:\\Program Files\\nodejs\\node.exe" "${windowsRoot}\\scripts\\dev.mjs"`,
    executablePath: 'C:\\Program Files\\nodejs\\node.exe',
  }
  let running = true
  let prompted = false
  fixture.dependencies.platform = 'win32'
  fixture.dependencies.inspectTree = () => running ? [devRunnerRow] : []
  fixture.dependencies.processWorkspace = (pid, ctx) => {
    const verified = resolveWindowsProcessWorkspace(pid, { ...ctx, workspaceRoot: windowsRoot })
    return verified ? ctx.workspaceRoot : null
  }
  fixture.dependencies.confirm = async (description) => {
    prompted = true
    assert.match(description, /Stop these processes, clean up the session lock and continue startup\?/)
    return true
  }
  fixture.dependencies.signalTree = (records, signal) => {
    fixture.signals.push({ records, signal })
    running = false
    fs.rmSync(path.join(fixture.lockDirectory, 'members', `${process.pid}.json`), { force: true })
    fs.writeFileSync(fixture.ownerPath, JSON.stringify({ ...fixture.owner, pid: 2147483647 }))
    return true
  }

  const session = await acquireDevSessionWithRecovery({ workspaceRoot: fixture.workspaceRoot, token: null }, fixture.dependencies)
  session.release()
  assert.equal(prompted, true)
  assert.equal(fixture.signals.length, 1)
  assert.equal(fixture.signals[0].records[0].pid, process.pid)
})
