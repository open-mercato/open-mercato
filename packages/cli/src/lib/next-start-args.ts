export function buildNextStartArgs(nextBinary: string, environment: NodeJS.ProcessEnv): string[] {
  const args = [nextBinary, 'start']
  const hostname = environment.OM_SERVER_HOSTNAME?.trim()
  if (hostname) args.push('--hostname', hostname)
  return args
}
