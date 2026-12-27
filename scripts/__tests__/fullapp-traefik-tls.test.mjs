import assert from 'node:assert/strict'
import { execFile, execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'

const loopback = '127.0.0.1'
const platform = 'platform.example.test'
const customer = 'verified.example.test'
const unknown = 'unknown.example.test'
const domainSecret = 'traefik-test-only'

function run(command, args, options = {}) {
  return execFileSync(command, args, { encoding: 'utf8', timeout: 60_000, ...options }).trim()
}

async function listen(t, handler) {
  const server = createServer(handler).listen(0, loopback)
  t.after(() => {
    server.closeAllConnections()
    return new Promise(resolve => server.close(resolve))
  })
  await once(server, 'listening')
  return server.address().port
}

function dockerFixture(config, appPort, networkName) {
  const app = {
    Id: 'app-fixture',
    Name: '/app',
    State: { Status: 'running', Running: true, Health: { Status: 'healthy' } },
    Config: { Labels: config.labels, ExposedPorts: { [appPort + '/tcp']: {} } },
    NetworkSettings: { Networks: { [networkName]: { IPAddress: loopback } } },
  }
  return (request, response) => {
    const route = request.url.split('?')[0].replace(/^\/v[\d.]+\//, '/')
    response.setHeader('content-type', 'application/json')
    switch (route) {
      case '/_ping':
        response.setHeader('api-version', '1.52')
        response.end('OK')
        break
      case '/version':
        response.end(JSON.stringify({ Version: '29.1.3', ApiVersion: '1.52', MinAPIVersion: '1.44' }))
        break
      case '/containers/json':
        response.end(JSON.stringify([{ Id: app.Id }]))
        break
      case '/containers/app-fixture/json':
        response.end(JSON.stringify(app))
        break
      case '/events':
        response.flushHeaders()
        break
      default:
        response.writeHead(404).end()
    }
  }
}

function requestTls(port, hostname, certificate, flags) {
  return new Promise((resolve, reject) => {
    const client = execFile('openssl', [
      's_client', '-connect', loopback + ':' + port, '-servername', hostname,
      '-verify_hostname', hostname, '-verify_return_error', '-CAfile', certificate,
      '-ign_eof', ...flags,
    ], { timeout: 3_000 }, (error, stdout, stderr) => {
      if (error) reject(new Error(stderr || error.message))
      else resolve(stdout)
    })
    client.stdin.on('error', () => {})
    client.stdin.end('GET / HTTP/1.1\r\nHost: ' + hostname + '\r\nConnection: close\r\n\r\n')
  })
}

test('the bundled Traefik negotiates hybrid and classical TLS and gates customer domains', {
  skip: process.env.OM_TEST_TRAEFIK_TLS !== '1' && 'Set OM_TEST_TRAEFIK_TLS=1 with Docker Compose and OpenSSL 3.5+',
  timeout: 120_000,
}, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'om-traefik-tls-'))
  const certificate = join(directory, 'cert.pem')
  const key = join(directory, 'key.pem')
  const executable = join(directory, 'traefik')
  const dynamicFile = join(directory, 'dynamic.yml')
  let proxy
  let container
  let logs = ''
  t.after(async () => {
    try {
      if (proxy?.pid && proxy.exitCode === null && proxy.signalCode === null) {
        const exited = once(proxy, 'exit')
        proxy.kill('SIGKILL')
        await exited
      }
      if (container) run('docker', ['rm', '-v', container])
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  const authHosts = []
  const upstreamPort = await listen(t, (request, response) => {
    if (request.url === '/api/customer_accounts/domain-check') {
      const hostname = request.headers['x-forwarded-host']
      authHosts.push(hostname)
      const allowed = hostname === customer
        && request.headers['x-domain-check-secret'] === domainSecret
        && request.headers['x-forwarded-proto'] === 'https'
      if (allowed) response.writeHead(204, { 'x-open-mercato-origin': 'verified-fixture' }).end()
      else response.writeHead(404).end('domain denied by fixture')
      return
    }
    response.end('app fixture ' + request.headers.host + ' ' + (request.headers['x-open-mercato-origin'] ?? 'direct'))
  })

  const config = JSON.parse(run('docker', [
    'compose', '--env-file', '/dev/null',
    '-f', 'starters/docker/compose.fullapp.yml',
    '-f', 'starters/docker/compose.fullapp.traefik.yml',
    'config', '--format', 'json',
  ], {
    env: {
      PATH: process.env.PATH,
      APP_URL: 'https://' + platform,
      JWT_SECRET: 'traefik-test-only',
      OPENCODE_PASSWORD: 'traefik-test-only',
      DOMAIN_CHECK_SECRET: domainSecret,
      PLATFORM_PRIMARY_HOST: platform,
      PLATFORM_PORTAL_BASE_URL: 'https://' + platform,
      CONTAINER_PORT: String(upstreamPort),
    },
  }))
  const { traefik, app } = config.services
  const networkName = traefik.environment.TRAEFIK_PROVIDERS_DOCKER_NETWORK
  assert.ok(Object.values(config.networks).some(network => network.name === networkName))
  app.labels['traefik.http.middlewares.domain-check.forwardauth.address'] =
    app.labels['traefik.http.middlewares.domain-check.forwardauth.address'].replace('http://app:', 'http://' + loopback + ':')
  const apiPort = await listen(t, dockerFixture(app, upstreamPort, networkName))
  const caPort = await listen(t, (_request, response) => response.writeHead(404).end())

  run('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-noenc', '-days', '1',
    '-subj', '/CN=' + platform, '-addext',
    'subjectAltName=' + [platform, customer, unknown].map(host => 'DNS:' + host).join(','),
    '-keyout', key, '-out', certificate,
  ], { stdio: 'pipe' })
  await writeFile(dynamicFile, JSON.stringify({ tls: { certificates: [{ certFile: certificate, keyFile: key }] } }))

  container = run('docker', ['create', '--network', 'none', traefik.image])
  run('docker', ['cp', container + ':/usr/local/bin/traefik', executable])
  const reservation = createServer().listen(0, loopback)
  await once(reservation, 'listening')
  const httpsPort = reservation.address().port
  await new Promise(resolve => reservation.close(resolve))

  const httpReservation = createServer().listen(0, loopback)
  await once(httpReservation, 'listening')
  const httpPort = httpReservation.address().port
  await new Promise(resolve => httpReservation.close(resolve))
  proxy = spawn(executable, [], {
    cwd: directory,
    env: {
      ...traefik.environment,
      TRAEFIK_ENTRYPOINTS_WEB_ADDRESS: loopback + ':' + httpPort,
      TRAEFIK_ENTRYPOINTS_WEBSECURE_ADDRESS: loopback + ':' + httpsPort,
      TRAEFIK_PROVIDERS_DOCKER_ENDPOINT: 'tcp://' + loopback + ':' + apiPort,
      TRAEFIK_PROVIDERS_FILE_FILENAME: dynamicFile,
      TRAEFIK_CERTIFICATESRESOLVERS_LETSENCRYPT_ACME_CASERVER: 'http://' + loopback + ':' + caPort,
      TRAEFIK_CERTIFICATESRESOLVERS_LETSENCRYPT_ACME_STORAGE: join(directory, 'acme.json'),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  proxy.stdout.on('data', chunk => { logs += chunk })
  proxy.stderr.on('data', chunk => { logs += chunk })
  await once(proxy, 'spawn')

  const hybrid = ['-tls1_3', '-groups', 'X25519MLKEM768']
  const fallback = ['-tls1_3', '-groups', 'X25519']
  try {
    let ready = false
    for (let attempt = 0; attempt < 30 && !ready; attempt++) {
      const output = await requestTls(httpsPort, platform, certificate, hybrid).catch(() => '')
      ready = output.includes('app fixture ' + platform)
      if (!ready) await delay(250)
    }
    assert.ok(ready, 'Platform router did not become ready')
    const redirect = await fetch('http://' + loopback + ':' + httpPort + '/', {
      redirect: 'manual',
      signal: AbortSignal.timeout(3_000),
    })
    assert.equal(redirect.status, 301)
    assert.equal(redirect.headers.get('location'), 'https://' + loopback + ':' + httpsPort + '/')
    await redirect.body?.cancel()
    for (const [hostname, origin] of [[platform, 'direct'], [customer, 'verified-fixture']]) {
      for (const [flags, group] of [[hybrid, 'X25519MLKEM768'], [fallback, 'X25519'], [['-tls1_2', '-groups', 'P-256'], '(?:prime256v1|secp256r1|P-256)']]) {
        const result = await requestTls(httpsPort, hostname, certificate, flags)
        assert.match(result, /HTTP\/1\.1 200 OK/)
        assert.ok(result.includes('app fixture ' + hostname + ' ' + origin))
        assert.ok(result.includes('Strict-Transport-Security: max-age=31536000'))
        const protocol = flags[0] === '-tls1_2' ? '1.2' : '1.3'
        assert.ok(result.includes('Protocol: TLSv' + protocol))
        assert.match(result, new RegExp('^(?:Negotiated TLS1\\.[23] group|Peer Temp Key): (?:ECDH, )?' + group + '(?:,|$)', 'm'))
      }
    }
    const denied = await requestTls(httpsPort, unknown, certificate, hybrid)
    assert.match(denied, /HTTP\/1\.1 404 Not Found/)
    assert.ok(denied.includes('domain denied by fixture'))
    assert.deepEqual(authHosts, [customer, customer, customer, unknown])
  } catch (error) {
    t.diagnostic(logs)
    throw error
  }
})
