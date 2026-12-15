import {
  paramsMatch,
  parseTourParams,
  type TourAnchorParams,
} from '@open-mercato/shared/lib/guided-tours/anchor'

export type ResolveAnchorInput = {
  anchor: string
  params?: TourAnchorParams | null
  timeoutMs: number
  root?: ParentNode
  signal?: AbortSignal
}

export type ResolveAnchorResult =
  | { status: 'found'; element: HTMLElement }
  | { status: 'missing' }

function escapeAttributeValue(value: string): string {
  if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') return CSS.escape(value)
  return value.replace(/["\\]/g, '\\$&')
}

function hasHiddenAncestor(element: HTMLElement): boolean {
  return element.closest('[hidden], [inert]') !== null
}

export function isElementVisible(element: HTMLElement): boolean {
  if (hasHiddenAncestor(element)) return false
  const rect = element.getBoundingClientRect()
  if (rect.width <= 0 || rect.height <= 0) return false
  const view = element.ownerDocument.defaultView
  if (!view) return true
  return view.getComputedStyle(element).visibility !== 'hidden'
}

function findCandidates(root: ParentNode, anchor: string, params: TourAnchorParams | null | undefined) {
  const selector = `[data-tour="${escapeAttributeValue(anchor)}"]`
  const nodes = Array.from(root.querySelectorAll<HTMLElement>(selector))
  return nodes.filter((node) => paramsMatch(params, parseTourParams(node.getAttribute('data-tour-params'))))
}

function findVisible(root: ParentNode, anchor: string, params: TourAnchorParams | null | undefined) {
  return findCandidates(root, anchor, params).find(isElementVisible) ?? null
}

export function resolveAnchor(input: ResolveAnchorInput): Promise<ResolveAnchorResult> {
  const { anchor, params, timeoutMs, signal } = input
  const root: ParentNode = input.root ?? document
  return new Promise((resolve) => {
    let settled = false
    let observer: MutationObserver | null = null
    let timer: ReturnType<typeof setTimeout> | null = null

    const cleanup = () => {
      observer?.disconnect()
      observer = null
      if (timer !== null) clearTimeout(timer)
      timer = null
      signal?.removeEventListener('abort', onAbort)
    }
    const finish = (result: ResolveAnchorResult) => {
      if (settled) return
      settled = true
      cleanup()
      resolve(result)
    }
    const check = () => {
      const element = findVisible(root, anchor, params)
      if (element) finish({ status: 'found', element })
    }
    function onAbort() {
      finish({ status: 'missing' })
    }

    if (signal?.aborted) {
      finish({ status: 'missing' })
      return
    }
    const immediate = findVisible(root, anchor, params)
    if (immediate) {
      finish({ status: 'found', element: immediate })
      return
    }
    signal?.addEventListener('abort', onAbort)
    const observeTarget: Node = root instanceof Document ? root.documentElement : (root as Node)
    observer = new MutationObserver(check)
    observer.observe(observeTarget, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['data-tour', 'data-tour-params', 'hidden', 'inert', 'style', 'class'],
    })
    timer = setTimeout(() => {
      check()
      finish({ status: 'missing' })
    }, Math.max(0, timeoutMs))
  })
}

export function scrollAnchorIntoView(element: HTMLElement, options: { reducedMotion: boolean }): void {
  if (typeof element.scrollIntoView !== 'function') return
  element.scrollIntoView({
    block: 'center',
    inline: 'nearest',
    behavior: options.reducedMotion ? 'auto' : 'smooth',
  })
}
