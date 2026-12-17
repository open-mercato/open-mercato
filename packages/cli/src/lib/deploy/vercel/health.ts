import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { z } from 'zod'

type HealthOptions = { url: URL; scope: string; cwd: string; allowProtectionBypass?: boolean; approveProtectionBypass?: (url: URL) => Promise<boolean> }
type HealthDependencies = {
  run: (command: string, args: string[], cwd: string, input?: string, signal?: AbortSignal) => Promise<string>
  fetch: typeof globalThis.fetch
  sleep?: (milliseconds: number) => Promise<void>
}

type Probe = { status: number; appStatus?: string; location?: string | null }
const retryDelays = [1000, 2000, 4000]
const healthBody = z.object({ status: z.string().min(1) })

function appStatus(text: string) {
  try { return healthBody.safeParse(JSON.parse(text)).data?.status } catch { return undefined }
}

function protectionResponse(probe: Probe) {
  if (probe.status === 401 || probe.status === 403) return true
  if (![301, 302, 303, 307, 308].includes(probe.status) || !probe.location) return false
  const destination = URL.parse(probe.location)
  return destination?.origin === 'https://vercel.com' && destination.pathname === '/sso-api'
}

async function publicProbe(url: URL, fetch: HealthDependencies['fetch'], signal: AbortSignal): Promise<Probe> {
  const response = await fetch(new URL('/api/healthz', url), { redirect: 'manual', signal })
  if (response.status === 200 || response.status === 503) {
    return { status: response.status, appStatus: appStatus(await response.text()) }
  }
  await response.body?.cancel()
  return { status: response.status, location: response.headers.get('location') }
}

async function protectedProbe({ url, scope, cwd }: HealthOptions, run: HealthDependencies['run'], signal: AbortSignal): Promise<Probe> {
  const directory = await mkdtemp(join(tmpdir(), 'mercato-health-'))
  try {
    const body = join(directory, 'response')
    const output = await run('vercel', ['curl', '/api/healthz', '--scope', scope, '--deployment', url.origin, '--',
      '--silent', '--max-time', '10', '--max-filesize', '65536', '--output', body, '--write-out', '%{http_code}\t%{redirect_url}'], cwd, undefined, signal)
    const receipt = /(?:^|\n)([1-5]\d\d)(?:\t([^\s]+))?$/.exec(output.trim())
    const status = Number(receipt?.[1])
    return { status, location: receipt?.[2], appStatus: status === 200 || status === 503 ? appStatus(await readFile(body, 'utf8')) : undefined }
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

export async function verifyDeploymentHealth(options: HealthOptions, dependencies: HealthDependencies): Promise<void> {
  const endpoint = `${options.url.origin}/api/healthz`
  let allowBypass = options.allowProtectionBypass === true
  let protectedRequest = false
  let failure = ''
  for (let attempt = 0; attempt <= retryDelays.length; attempt++) {
    if (attempt) await (dependencies.sleep ?? sleep)(retryDelays[attempt - 1])
    const signal = AbortSignal.timeout(10_000)
    let probe: Probe | undefined
    try {
      if (!protectedRequest) {
        probe = await publicProbe(options.url, dependencies.fetch, signal)
        protectedRequest = protectionResponse(probe)
      }
    } catch {
      failure = `Could not complete the ${protectedRequest ? 'protected ' : ''}request to ${endpoint}.`
      continue
    }
    if (protectedRequest && !allowBypass) allowBypass = await options.approveProtectionBypass?.(options.url) === true
    if (protectedRequest && !allowBypass) {
      throw new Error(`Access to ${endpoint} is protected. Use --allow-protection-bypass to authorize verification.`)
    }
    if (protectedRequest) {
      try { probe = await protectedProbe(options, dependencies.run, AbortSignal.timeout(10_000)) } catch {
        failure = `Could not complete the protected request to ${endpoint}.`
        continue
      }
    }
    if (!probe || !Number.isInteger(probe.status)) {
      failure = `The protected request to ${endpoint} returned no valid HTTP status.`
      continue
    }
    const { status, appStatus } = probe
    if (status === 200 && appStatus === 'ok') return
    if (appStatus && appStatus !== 'ok') {
      failure = `Deployment ${options.url.origin} did not pass /api/healthz. The app reported an unhealthy status (HTTP ${status}).`
      if (status === 503) continue
      throw new Error(failure)
    }
    if (protectedRequest && protectionResponse(probe)) {
      failure = `The authorized health request still encountered access protection at ${endpoint} (HTTP ${status}).`
    } else if (status === 200) {
      failure = `The health response from ${endpoint} did not contain a valid app status (HTTP 200).`
    } else if (status >= 500 || [408, 425, 429].includes(status)) {
      failure = `The health request to ${endpoint} returned HTTP ${status}.`
    } else {
      throw new Error(`The health request to ${endpoint} returned unexpected HTTP ${status}.`)
    }
  }
  throw new Error(`${failure} Verification stopped after ${retryDelays.length + 1} attempts.`)
}
