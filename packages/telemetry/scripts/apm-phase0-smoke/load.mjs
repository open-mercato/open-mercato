// usage: node load.mjs <baseUrl> <email> <password> <seconds> <concurrency> <outJson>
import fs from 'node:fs'
const [base, email, password, seconds, concurrency, out] = process.argv.slice(2)
const form = new FormData(); form.set('email', email); form.set('password', password)
const login = await fetch(`${base}/api/auth/login`, { method: 'POST', body: form })
const body = await login.json()
if (!body.token) { console.error('login failed', login.status, JSON.stringify(body).slice(0, 200)); process.exit(2) }
const headers = { authorization: `Bearer ${body.token}` }
const paths = ['/api/customers/people?pageSize=20', '/api/customers/companies?pageSize=20', '/api/auth/users?pageSize=20', '/api/directory/organizations', '/api/auth/roles?pageSize=20', '/api/customers/deals?pageSize=20', '/api/auth/feature-check?features=customers.people.view', '/api/does-not-exist']
const statuses = {}
const latencies = []
const end = Date.now() + Number(seconds) * 1000
let i = 0
async function worker() {
  while (Date.now() < end) {
    const p = paths[i++ % paths.length]
    const t = performance.now()
    try {
      const res = await fetch(base + p, { headers })
      await res.arrayBuffer()
      statuses[res.status] = (statuses[res.status] ?? 0) + 1
    } catch (e) { statuses.fetch_error = (statuses.fetch_error ?? 0) + 1 }
    latencies.push(performance.now() - t)
  }
}
await Promise.all(Array.from({ length: Number(concurrency) }, worker))
latencies.sort((a, b) => a - b)
const q = (x) => Math.round(latencies[Math.floor(latencies.length * x)] ?? 0)
const result = { requests: latencies.length, statuses, p50: q(0.5), p95: q(0.95), p99: q(0.99), tenantId: body.tenantId ?? null }
fs.writeFileSync(out, JSON.stringify(result))
console.log(JSON.stringify(result))
