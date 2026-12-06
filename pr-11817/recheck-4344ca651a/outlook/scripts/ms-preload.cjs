// NODE_OPTIONS=--require preload: reroutes fetch() to Microsoft hostnames (Entra login + Graph) to the local fake
// (QA_FAKE_MS=http://127.0.0.1:port). Every other host is untouched. Marks the process so logs can prove it was loaded.
const target = process.env.QA_FAKE_MS
const HOSTS = new Set(['login.microsoftonline.com', 'graph.microsoft.com'])
if (target && typeof globalThis.fetch === 'function') {
  const original = globalThis.fetch
  globalThis.__qaMsPreload = true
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
