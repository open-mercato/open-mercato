// Local fake Google for QA: OAuth token/userinfo + Gmail REST (profile, history, messages raw/metadata, watch/stop).
// Usage: node fake-google.mjs <port> <logfile>. Control: POST /__ctl/add {"subject","from"} adds an INBOX message.
// Tokens are random per process and never logged.
import http from 'node:http'
import { appendFileSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
const [port, logFile] = [Number(process.argv[2]), process.argv[3]]
const MAILBOX = 'b-gmail@qa.local'
let historyId = 1000
const messages = []
const issued = new Set()
const log = (line) => appendFileSync(logFile, `${new Date().toISOString()} ${line}\n`)
const send = (res, status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)) }
const readBody = (req) => new Promise((resolve) => { let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => resolve(b)) })
const authed = (req) => issued.has(String(req.headers.authorization ?? '').replace(/^Bearer /, ''))
http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x')
  const [, host, ...rest] = url.pathname.split('/')
  const path = '/' + rest.join('/')
  const body = await readBody(req)
  log(`${req.method} ${host}${path}${url.search ? ' ?' + [...url.searchParams.keys()].join(',') : ''}`)
  if (host === '__ctl' && path === '/add') {
    const { subject, from } = JSON.parse(body || '{}')
    historyId += 1
    const id = `gm-${subject}`
    const mime = `From: ${from}\r\nTo: ${MAILBOX}\r\nSubject: ${subject}\r\nMessage-ID: <${subject}@qa.local>\r\nDate: ${new Date().toUTCString()}\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nbody ${subject}\r\n`
    messages.push({ id, threadId: id, historyId, raw: Buffer.from(mime).toString('base64url'), labelIds: ['INBOX', 'UNREAD'] })
    return send(res, 200, { id, historyId })
  }
  if (host === '__ctl' && path === '/state') return send(res, 200, { historyId, messages: messages.map((m) => m.id) })
  if (host === 'oauth2.googleapis.com' && path === '/token') {
    const params = new URLSearchParams(body)
    const access = 'ya29.fake-' + randomBytes(12).toString('hex'); issued.add(access)
    log(`   token grant_type=${params.get('grant_type')}`)
    return send(res, 200, { access_token: access, refresh_token: '1//fake-' + randomBytes(12).toString('hex'), expires_in: 3600, token_type: 'Bearer', scope: 'https://www.googleapis.com/auth/gmail.modify https://www.googleapis.com/auth/userinfo.email https://www.googleapis.com/auth/userinfo.profile' })
  }
  if (host === 'www.googleapis.com' && path === '/oauth2/v3/userinfo') return authed(req) ? send(res, 200, { sub: '1', email: MAILBOX, email_verified: true, name: 'B Gmail' }) : send(res, 401, { error: 'invalid_token' })
  if (host === 'gmail.googleapis.com') {
    if (!authed(req)) return send(res, 401, { error: { code: 401, message: 'Invalid Credentials', status: 'UNAUTHENTICATED' } })
    const p = path.replace('/gmail/v1/users/me', '')
    if (p === '/profile') return send(res, 200, { emailAddress: MAILBOX, messagesTotal: messages.length, historyId: String(historyId) })
    if (p === '/history') {
      const start = Number(url.searchParams.get('startHistoryId'))
      const added = messages.filter((m) => m.historyId > start)
      return send(res, 200, { historyId: String(historyId), history: added.map((m) => ({ id: String(m.historyId), messagesAdded: [{ message: { id: m.id, threadId: m.threadId, labelIds: m.labelIds } }] })) })
    }
    if (p === '/messages') return send(res, 200, { messages: messages.map((m) => ({ id: m.id, threadId: m.threadId })), resultSizeEstimate: messages.length })
    const mm = p.match(/^\/messages\/([^/]+)$/)
    if (mm) { const m = messages.find((x) => x.id === decodeURIComponent(mm[1])); if (!m) return send(res, 404, { error: { code: 404 } }); return send(res, 200, { id: m.id, threadId: m.threadId, labelIds: m.labelIds, raw: m.raw, historyId: String(m.historyId), internalDate: String(Date.now()), payload: { headers: [{ name: 'Message-ID', value: `<${m.id.slice(3)}@qa.local>` }] } }) }
    if (p === '/watch') return send(res, 200, { historyId: String(historyId), expiration: String(Date.now() + 86400000) })
    if (p === '/stop') return send(res, 204, {})
  }
  send(res, 404, { error: 'not faked', host, path })
}).listen(port, '127.0.0.1', () => log(`fake google listening on ${port}`))
