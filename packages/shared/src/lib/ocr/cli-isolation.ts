import { constants } from 'node:fs'
import { access, realpath } from 'node:fs/promises'
import path from 'node:path'

const sandboxBinary = '/usr/bin/bwrap'
const runtimePaths = [
  '/lib',
  '/lib64',
  '/usr/lib',
  '/usr/lib64',
  '/etc/ld.so.cache',
  '/etc/nsswitch.conf',
  '/etc/resolv.conf',
  '/etc/hosts',
  '/etc/ssl/certs/ca-certificates.crt',
  '/etc/pki/tls/certs/ca-bundle.crt',
]

export type OcrCliIsolation = {
  imagePath?: string
  outputPath?: string
  requiresProc?: boolean
}

export function isolatedOcrImagePath(imagePath: string): string {
  return `/work/${path.basename(imagePath)}`
}

async function resolveExecutable(binary: string, searchPath: string): Promise<string | null> {
  const candidates = path.isAbsolute(binary)
    ? [binary]
    : searchPath.split(path.delimiter).filter(path.isAbsolute).map((dir) => path.join(dir, binary))
  for (const candidate of candidates) {
    try {
      await access(candidate, constants.X_OK)
      return await realpath(candidate)
    } catch {
      continue
    }
  }
  return null
}

export async function buildIsolatedOcrCommand(
  binary: string,
  args: ReadonlyArray<string>,
  env: Record<string, string>,
  isolation: OcrCliIsolation,
) {
  if (process.platform !== 'linux') return null

  const [launcher, executable] = await Promise.all([
    resolveExecutable(sandboxBinary, ''),
    resolveExecutable(binary, env.PATH ?? '/usr/bin:/bin'),
  ])
  if (!launcher || !executable) return null

  return {
    binary: launcher,
    args: [
      '--unshare-user', '--unshare-pid', '--unshare-ipc', '--unshare-uts',
      '--disable-userns', '--die-with-parent', '--new-session', '--cap-drop', 'ALL',
      '--dev', '/dev', '--tmpfs', '/tmp',
      ...(isolation.requiresProc ? ['--proc', '/proc'] : []),
      '--dir', '/home/ocr/.codex', '--dir', '/work',
      ...runtimePaths.flatMap((entry) => ['--ro-bind-try', entry, entry]),
      '--ro-bind-try', '/bin/sh', '/bin/sh',
      '--ro-bind-try', '/usr/bin/env', '/usr/bin/env',
      '--ro-bind', process.execPath, '/usr/bin/node',
      '--ro-bind', executable, '/usr/bin/ocr-provider',
      ...(isolation.imagePath
        ? ['--ro-bind', isolation.imagePath, isolatedOcrImagePath(isolation.imagePath)]
        : []),
      ...(isolation.outputPath ? ['--bind', isolation.outputPath, '/work/result.txt'] : []),
      '--chdir', '/work', '--', '/usr/bin/ocr-provider', ...args,
    ],
    env: {
      ...env,
      PATH: '/usr/bin:/bin',
      HOME: '/home/ocr',
      USER: 'ocr',
      LOGNAME: 'ocr',
      TMPDIR: '/tmp',
      CODEX_HOME: '/home/ocr/.codex',
      XDG_CONFIG_HOME: '/home/ocr/.config',
      XDG_DATA_HOME: '/home/ocr/.local/share',
      XDG_CACHE_HOME: '/home/ocr/.cache',
    },
  }
}
