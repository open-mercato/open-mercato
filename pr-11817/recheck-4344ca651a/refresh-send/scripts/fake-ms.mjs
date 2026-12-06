// Local fake Microsoft (Entra v2.0 authorize/token + Graph v1.0 /me, Inbox delta, messages/{id}/$value) for QA.
// Usage: node fake-ms.mjs <port> <logfile>. Control: POST /__ctl/add {"subject","from"} adds an Inbox message; GET /__ctl/state;
// POST /__ctl/expires {"seconds":N} sets expires_in for tokens issued from now on (default 3600).
// Send: POST /me/messages (base64 MIME draft) + POST /me/messages/{id}/send; sent drafts are listed in /__ctl/state.sent.
// Tokens are random per process and never logged. Each request line logs method, host, path, query keys, auth=ok|bad, pid of nobody.
import http from 'node:http'
import { appendFileSync } from 'node:fs'
import { randomBytes, randomUUID } from 'node:crypto'
const [port, logFile] = [Number(process.argv[2]), process.argv[3]]
const MAILBOX = 'b-outlook@qa.local'
const TID = '11111111-2222-3333-4444-555555555555'
const GRAPH = 'https://graph.microsoft.com/v1.0'
const messages = []
const issued = new Map()
const refresh = new Set()
let expiresIn = 3600
const drafts = new Map()
const sent = []
const log = (line) => appendFileSync(logFile, `${new Date().toISOString()} ${line}\n`)
const send = (res, status, body, type = 'application/json') => { res.writeHead(status, { 'content-type': type }); res.end(type === 'application/json' ? JSON.stringify(body) : body) }
const readBody = (req) => new Promise((resolve) => { let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => resolve(b)) })
const bearer = (req) => String(req.headers.authorization ?? '').replace(/^Bearer /, '')
const authState = (req) => { const exp = issued.get(bearer(req)); return exp === undefined ? 'bad' : exp < Date.now() ? 'expired' : 'ok' }
const authed = (req) => authState(req) === 'ok'
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url')
const stub = (m) => ({ id: m.id, internetMessageId: m.internetMessageId, receivedDateTime: m.receivedDateTime, isDraft: false, conversationId: m.conversationId })
const deltaLink = (n) => `${GRAPH}/me/mailFolders/inbox/messages/delta?$deltatoken=qa-${n}`
http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x')
  const [, host, ...rest] = url.pathname.split('/')
  const path = '/' + rest.join('/')
  const body = await readBody(req)
  const isApi = host === 'graph.microsoft.com' || host === 'login.microsoftonline.com'
  log(`${req.method} ${host}${path}${url.search ? ' ?' + [...url.searchParams.keys()].join(',') : ''}${host === 'graph.microsoft.com' ? ' auth=' + authState(req) : ''}`)
  if (host === '__ctl' && path === '/add') {
    const { subject, from } = JSON.parse(body || '{}')
    const id = `AAMk-${subject}`
    const internetMessageId = `<${subject}@qa.local>`
    const mime = `From: ${from}\r\nTo: ${MAILBOX}\r\nSubject: ${subject}\r\nMessage-ID: ${internetMessageId}\r\nDate: ${new Date().toUTCString()}\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nbody ${subject}\r\n`
    messages.push({ id, internetMessageId, receivedDateTime: new Date().toISOString(), conversationId: 'conv-' + subject, mime })
    return send(res, 200, { id, count: messages.length })
  }
  if (host === '__ctl' && path === '/state') return send(res, 200, { messages: messages.map((m) => m.id), sent, expiresIn })
  if (host === '__ctl' && path === '/expires') { expiresIn = Number(JSON.parse(body || '{}').seconds) || 3600; log(`   ctl expires_in=${expiresIn}`); return send(res, 200, { expiresIn }) }
  if (host === 'login.microsoftonline.com') {
    if (path.endsWith('/oauth2/v2.0/token') && req.method === 'POST') {
      const params = new URLSearchParams(body)
      const grant = params.get('grant_type')
      if (grant === 'refresh_token' && !refresh.has(params.get('refresh_token'))) { log('   token refresh rejected'); return send(res, 400, { error: 'invalid_grant', error_description: 'AADSTS70000 fake' }) }
      if (grant === 'authorization_code' && (!params.get('code') || !params.get('code_verifier'))) return send(res, 400, { error: 'invalid_request' })
      const access = 'eyJ0eXAi.fake-' + randomBytes(16).toString('hex'); issued.set(access, Date.now() + expiresIn * 1000)
      const rt = '0.fake-' + randomBytes(16).toString('hex'); refresh.add(rt)
      const idToken = `${b64({ alg: 'none', typ: 'JWT' })}.${b64({ preferred_username: MAILBOX, email: MAILBOX, name: 'B Outlook', tid: TID, oid: randomUUID() })}.`
      log(`   token grant_type=${grant} expires_in=${expiresIn} tenantSegment=${path.split('/')[1]} has_code_verifier=${Boolean(params.get('code_verifier'))} scope=${params.get('scope')}`)
      return send(res, 200, { token_type: 'Bearer', scope: 'User.Read Mail.ReadWrite Mail.Send openid profile email', expires_in: expiresIn, ext_expires_in: expiresIn, access_token: access, refresh_token: rt, id_token: idToken })
    }
    if (path.endsWith('/oauth2/v2.0/authorize')) return send(res, 200, 'fake consent page', 'text/plain')
  }
  if (host === 'graph.microsoft.com') {
    if (!authed(req)) return send(res, 401, { error: { code: 'InvalidAuthenticationToken', message: authState(req) === 'expired' ? 'Lifetime validation failed, the token is expired.' : 'Access token is empty or invalid.' } })
    const p = path.replace(/^\/v1\.0/, '')
    if (p === '/me') return send(res, 200, { id: 'fake-user-id', mail: MAILBOX, userPrincipalName: MAILBOX, displayName: 'B Outlook' })
    if (p === '/me/mailFolders/inbox/messages/delta') {
      const token = url.searchParams.get('$deltatoken')
      const start = token ? Number(token.replace('qa-', '')) : 0
      const page = messages.slice(start)
      log(`   delta from=${start} returned=${page.length}`)
      return send(res, 200, { '@odata.context': 'fake', value: page.map(stub), '@odata.deltaLink': deltaLink(messages.length) })
    }
    if (p === '/me/messages' && req.method === 'POST') {
      const mime = Buffer.from(body, 'base64').toString('utf8')
      const subject = (mime.match(/^Subject: (.*)$/mi) || [])[1] || ''
      const to = (mime.match(/^To: (.*)$/mi) || [])[1] || ''
      const from = (mime.match(/^From: (.*)$/mi) || [])[1] || ''
      const imid = (mime.match(/^Message-ID: (.*)$/mi) || [])[1] || `<draft-${randomUUID()}@fake>`
      const id = 'AAMk-draft-' + randomUUID()
      drafts.set(id, { id, subject, to, from, internetMessageId: imid.trim() })
      log(`   draft created id=${id} subject=${subject.trim()} to=${to.trim()} from=${from.trim()}`)
      return send(res, 201, { id, internetMessageId: imid.trim(), conversationId: 'conv-' + id })
    }
    const sd = p.match(/^\/me\/messages\/([^/]+)\/send$/)
    if (sd && req.method === 'POST') {
      const d = drafts.get(decodeURIComponent(sd[1])); if (!d) return send(res, 404, { error: { code: 'ErrorItemNotFound', message: 'not found' } })
      d.sentAt = new Date().toISOString(); sent.push({ subject: d.subject.trim(), to: d.to.trim(), sentAt: d.sentAt })
      log(`   SENT draft=${d.id} subject=${d.subject.trim()} to=${d.to.trim()}`)
      res.writeHead(202); return res.end()
    }
    const st = p.match(/^\/me\/messages\/([^/$]+)$/)
    if (st && req.method === 'GET') { const d = drafts.get(decodeURIComponent(st[1])); if (!d) return send(res, 404, { error: { code: 'ErrorItemNotFound', message: 'not found' } }); return send(res, 200, { id: d.id, isDraft: !d.sentAt, sentDateTime: d.sentAt }) }
    if (st && req.method === 'DELETE') { drafts.delete(decodeURIComponent(st[1])); res.writeHead(204); return res.end() }
    const mv = p.match(/^\/me\/messages\/([^/]+)\/\$value$/)
    if (mv) { const m = messages.find((x) => x.id === decodeURIComponent(mv[1])); if (!m) return send(res, 404, { error: { code: 'ErrorItemNotFound', message: 'not found' } }); return send(res, 200, m.mime, 'message/rfc822') }
  }
  if (isApi) return send(res, 404, { error: { code: 'NotFaked', message: `${host}${path}` } })
  send(res, 404, { error: 'not faked', host, path })
}).listen(port, '127.0.0.1', () => log(`fake microsoft listening on ${port}`))
