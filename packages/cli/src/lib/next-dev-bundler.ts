export type NextDevBundler = 'turbopack' | 'webpack'

export function resolveNextDevBundler(environment: NodeJS.ProcessEnv = process.env): NextDevBundler {
  const raw = environment.OM_DEV_BUNDLER?.trim().toLowerCase()
  return raw === 'webpack'
    ? 'webpack'
    : 'turbopack'
}

export function buildNextDevArgs(
  nextBinary: string,
  environment: NodeJS.ProcessEnv = process.env,
): { args: string[]; bundler: NextDevBundler } {
  const bundler = resolveNextDevBundler(environment)
  const hostname = environment.OM_DEV_HOSTNAME?.trim() || environment.OM_SERVER_HOSTNAME?.trim() || '127.0.0.1'
  return {
    args: [nextBinary, 'dev', bundler === 'webpack' ? '--webpack' : '--turbopack', '--hostname', hostname],
    bundler,
  }
}
