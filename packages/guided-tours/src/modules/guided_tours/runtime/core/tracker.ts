export type TrackedRect = {
  top: number
  left: number
  width: number
  height: number
}

function readRect(element: Element): TrackedRect {
  const rect = element.getBoundingClientRect()
  return { top: rect.top, left: rect.left, width: rect.width, height: rect.height }
}

export function trackElementRect(element: HTMLElement, onRect: (rect: TrackedRect) => void): () => void {
  const view = element.ownerDocument.defaultView ?? window
  let frame: number | null = null
  let active = true

  const flush = () => {
    frame = null
    if (!active) return
    onRect(readRect(element))
  }
  const schedule = () => {
    if (!active || frame !== null) return
    frame = view.requestAnimationFrame(flush)
  }

  let resizeObserver: ResizeObserver | null = null
  if (typeof view.ResizeObserver === 'function') {
    resizeObserver = new view.ResizeObserver(schedule)
    resizeObserver.observe(element)
    resizeObserver.observe(element.ownerDocument.documentElement)
  }
  view.addEventListener('scroll', schedule, true)
  view.addEventListener('resize', schedule)
  onRect(readRect(element))

  return () => {
    active = false
    if (frame !== null) view.cancelAnimationFrame(frame)
    frame = null
    resizeObserver?.disconnect()
    resizeObserver = null
    view.removeEventListener('scroll', schedule, true)
    view.removeEventListener('resize', schedule)
  }
}
