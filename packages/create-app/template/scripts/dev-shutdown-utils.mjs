import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
import spawn from 'cross-spawn'

const trackedProcessTrees = new WeakMap()

const WINDOWS_PROCESS_QUERY =
  "Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,@{N='CreationDate';E={if($_.CreationDate){$_.CreationDate.ToUniversalTime().ToString('o')}else{''}}},CommandLine,ExecutablePath | ConvertTo-Json -Compress"

export function parseWindowsProcessTable(rawJson) {
  if (typeof rawJson !== 'string') return []
  const trimmed = rawJson.replace(/^\uFEFF/, '').trim()
  if (!trimmed) return []
  let parsed
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    return null
  }
  const rows = Array.isArray(parsed) ? parsed : (parsed && typeof parsed === 'object' ? [parsed] : [])
  return rows.flatMap((entry) => {
    const pid = Number(entry?.ProcessId)
    const parentPid = Number(entry?.ParentProcessId)
    const startedAt = typeof entry?.CreationDate === 'string' ? entry.CreationDate.trim() : ''
    if (!Number.isInteger(pid) || pid <= 0 || !Number.isInteger(parentPid) || parentPid < 0 || !startedAt) {
      return []
    }
    return [{
      pid,
      parentPid,
      startedAt,
      command: typeof entry?.CommandLine === 'string' ? entry.CommandLine : '',
      executablePath: typeof entry?.ExecutablePath === 'string' ? entry.ExecutablePath : '',
    }]
  })
}

export function readProcessTable(options = {}) {
  const platform = options.platform ?? process.platform
  const execFileSyncImpl = options.execFileSync ?? execFileSync
  if (platform === 'win32') {
    try {
      const output = execFileSyncImpl(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', WINDOWS_PROCESS_QUERY],
        {
          encoding: 'utf8',
          timeout: 5000,
          maxBuffer: 16 * 1024 * 1024,
          stdio: ['ignore', 'pipe', 'ignore'],
          windowsHide: true,
        },
      )
      return parseWindowsProcessTable(output)
    } catch {
      return null
    }
  }
  try {
    const output = execFileSyncImpl('ps', ['-axo', 'pid=,ppid=,lstart=,stat=,command='], {
      encoding: 'utf8',
      env: { ...process.env, LC_ALL: 'C' },
      timeout: 1000,
      maxBuffer: 8 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    return output.split('\n').flatMap((line) => {
      const match = line.trim().match(/^(\d+)\s+(\d+)\s+(\S+\s+\S+\s+\d+\s+\S+\s+\d+)\s+(\S+)\s+(.+)$/)
      if (!match || match[4].startsWith('Z')) return []
      return [{
        pid: Number(match[1]),
        parentPid: Number(match[2]),
        startedAt: match[3].replace(/\s+/g, ' '),
        command: match[5],
      }]
    })
  } catch {
    return null
  }
}

function collectProcessTree(pid, processes) {
  const root = processes.find((entry) => entry.pid === pid)
  if (!root) return []
  const descendants = [root]
  const selected = new Set([pid])
  for (const parent of descendants) {
    for (const entry of processes) {
      if (entry.parentPid === parent.pid && !selected.has(entry.pid)) {
        selected.add(entry.pid)
        descendants.push(entry)
      }
    }
  }
  return descendants
}

export function inspectProcessTree(pid, options = {}) {
  if (!Number.isInteger(pid) || pid <= 0) return []
  const table = options.readProcessTable ? options.readProcessTable() : readProcessTable(options)
  return collectProcessTree(pid, table ?? [])
}

export function signalProcessTree(processes, signal, options = {}) {
  const table = options.readProcessTable ? options.readProcessTable() : readProcessTable(options)
  const current = new Map((table ?? []).map((entry) => [entry.pid, entry]))
  const kill = options.kill ?? process.kill.bind(process)
  let signaled = false
  for (const entry of [...processes].reverse()) {
    if (!Number.isInteger(entry.pid) || entry.pid <= 1 || entry.pid === process.pid) continue
    if (typeof entry.startedAt !== 'string' || !entry.startedAt || current.get(entry.pid)?.startedAt !== entry.startedAt) continue
    try {
      kill(entry.pid, signal)
      signaled = true
    } catch {}
  }
  return signaled
}

function trackProcessTree(child, processes, current, retainProcess) {
  const tracked = trackedProcessTrees.get(child) ?? new Map()
  const roots = tracked.size ? [...tracked.values()] : []
  if (!tracked.size && child.exitCode == null && child.signalCode == null) roots.push({ pid: child.pid })
  const observed = new Set()
  for (const previous of roots) {
    const present = current.get(previous.pid)
    if (!present || observed.has(present.pid) || (previous.startedAt && previous.startedAt !== present.startedAt)) continue
    for (const entry of collectProcessTree(previous.pid, processes)) {
      observed.add(entry.pid)
      tracked.set(entry.pid, entry)
      if (entry.pid !== child.pid) retainProcess?.(entry.pid)
    }
  }
  trackedProcessTrees.set(child, tracked)
  return tracked
}

export function killProcessTree(child, signal, options = {}) {
  if (!child) return false

  const platform = options.platform ?? process.platform
  const spawnImpl = options.spawn ?? spawn

  if (platform === 'win32') {
    const pid = child.pid
    if (!Number.isInteger(pid) || pid <= 0 || child.exitCode != null || child.signalCode != null) {
      return false
    }
    try {
      const killer = spawnImpl('taskkill', ['/pid', String(pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      })
      if (killer && typeof killer.on === 'function') {
        killer.on('error', () => {})
      }
      return true
    } catch {
      return false
    }
  }

  const readTable = options.readProcessTable ?? readProcessTable
  const processes = readTable() ?? []
  const current = new Map(processes.map((entry) => [entry.pid, entry]))
  const tracked = trackProcessTree(child, processes, current, options.retainProcess)
  const descendants = [...tracked.values()].filter((entry) => entry.pid !== child.pid)
  const signaled = descendants.length > 0 && signalProcessTree(descendants, signal, options)
  if (child.exitCode != null || child.signalCode != null) return signaled
  const original = tracked.get(child.pid)
  if (original && !readTable()?.some((entry) => entry.pid === original.pid && entry.startedAt === original.startedAt)) return signaled
  try {
    return child.kill(signal) || signaled
  } catch {
    return signaled
  }
}

function findSessionProcesses(session, processes) {
  if (!session || !/^[0-9a-f-]{36}$/i.test(session.token) || process.platform === 'win32') return []
  const sessionMarker = `OM_DEV_SESSION_TOKEN=${session.token}`
  const ownerMarker = `OM_DEV_PROCESS_OWNER_PID=${process.pid}`
  const matches = (environment) => environment.includes(sessionMarker) && (session.ownsLock || environment.includes(ownerMarker))
  const candidates = processes.filter((entry) => entry.pid > 1 && entry.pid !== process.pid)
  if (process.platform === 'linux') {
    return candidates.filter(({ pid }) => {
      try {
        return matches(readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0'))
      } catch {
        return false
      }
    })
  }
  try {
    const snapshot = execFileSync('ps', ['eww', '-A', '-o', 'pid=,command='], {
      encoding: 'utf8',
      timeout: 1000,
      maxBuffer: 32 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    const matchesByPid = new Set(snapshot.split('\n').flatMap((line) => {
      const match = line.trim().match(/^(\d+)\s+(.+)$/)
      return match && matches(match[2].split(/\s+/)) ? [Number(match[1])] : []
    }))
    return candidates.filter((entry) => matchesByPid.has(entry.pid))
  } catch {
    return []
  }
}

function hasRunningProcessTrees(children, retainProcess) {
  const processes = process.platform === 'win32' ? null : readProcessTable()
  const current = new Map(processes?.map((entry) => [entry.pid, entry]))
  let running = false
  for (const child of children) {
    const tracked = processes
      ? trackProcessTree(child, processes, current, retainProcess)
      : trackedProcessTrees.get(child)
    running ||= tracked?.size
      ? !processes || [...tracked.values()].some((entry) => current.get(entry.pid)?.startedAt === entry.startedAt)
      : child.exitCode == null && child.signalCode == null
  }
  return running
}

function retainSessionProcesses(session, targets) {
  if (!session) return
  const sessionProcesses = findSessionProcesses(session, readProcessTable() ?? [])
  const knownPids = new Set([...targets.keys(), ...sessionProcesses.map((entry) => entry.pid)])
  for (const entry of sessionProcesses) {
    if (targets.has(entry.pid) || knownPids.has(entry.parentPid)) continue
    const target = { pid: entry.pid, kill: (name) => signalProcessTree([entry], name) }
    trackedProcessTrees.set(target, new Map([[entry.pid, entry]]))
    targets.set(entry.pid, target)
    session.retainProcess(entry.pid)
  }
}

export async function shutdownProcessTrees(children, session, { graceMs = 3000, confirmationMs = 2000 } = {}) {
  const targets = new Map()
  for (const signal of ['SIGTERM', 'SIGKILL']) {
    for (const child of children) {
      if (Number.isInteger(child.pid)) targets.set(child.pid, child)
    }
    retainSessionProcesses(session, targets)
    for (const child of targets.values()) {
      killProcessTree(child, signal, { retainProcess: session?.retainProcess })
    }

    const deadline = Date.now() + (signal === 'SIGTERM' ? graceMs : confirmationMs)
    do {
      if (!hasRunningProcessTrees(targets.values(), session?.retainProcess)) {
        retainSessionProcesses(session, targets)
        if (!hasRunningProcessTrees(targets.values(), session?.retainProcess)) return true
        break
      }
      await delay(50)
    } while (Date.now() < deadline)
  }
  return false
}
