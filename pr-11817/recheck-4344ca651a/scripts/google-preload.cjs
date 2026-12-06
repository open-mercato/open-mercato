// NODE_OPTIONS=--require preload: reroutes fetch() to Google hostnames to the local fake (QA_FAKE_GOOGLE=http://127.0.0.1:port). Other hosts untouched.
const target = process.env.QA_FAKE_GOOGLE
const HOSTS = new Set(['accounts.google.com', 'oauth2.googleapis.com', 'www.googleapis.com', 'gmail.googleapis.com'])
if (target && typeof globalThis.fetch === 'function') {
  const original = globalThis.fetch
  globalThis.fetch = function patchedFetch(input, init) {
    try {
      const raw = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input?.url
      const url = new URL(raw)
      if (HOSTS.has(url.hostname)) {
        const rewritten = `${target}/${url.hostname}${url.pathname}${url.search}`
        if (typeof input === 'string' || input instanceof URL) return original(rewritten, init)
        return original(new Request(rewritten, input), init)
      }
    } catch {}
    return original(input, init)
  }
}
