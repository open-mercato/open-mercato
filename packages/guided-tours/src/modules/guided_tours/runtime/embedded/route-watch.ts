import { stripBasePath } from '@open-mercato/shared/lib/url/basePath'

type HistoryMethod = History['pushState']

export function watchPathname(win: Window, onChange: (pathname: string) => void): () => void {
  const history = win.history
  const originalPush = history.pushState
  const originalReplace = history.replaceState
  let lastPathname = stripBasePath(win.location.pathname)
  let active = true

  const check = () => {
    if (!active) return
    const pathname = stripBasePath(win.location.pathname)
    if (pathname === lastPathname) return
    lastPathname = pathname
    onChange(pathname)
  }

  const wrap = (original: HistoryMethod): HistoryMethod =>
    function patchedHistoryMethod(this: History, ...args: Parameters<HistoryMethod>) {
      const result = original.apply(this, args)
      check()
      return result
    }

  const patchedPush = wrap(originalPush)
  const patchedReplace = wrap(originalReplace)
  history.pushState = patchedPush
  history.replaceState = patchedReplace
  win.addEventListener('popstate', check)

  return () => {
    active = false
    win.removeEventListener('popstate', check)
    if (history.pushState === patchedPush) history.pushState = originalPush
    if (history.replaceState === patchedReplace) history.replaceState = originalReplace
  }
}
