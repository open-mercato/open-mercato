export const GUIDED_TOURS_OPEN_DIALOG_EVENT = 'om:guided-tours:open-dialog'

export function openGuidedToursDialog(): void {
  if (typeof window === 'undefined') return
  window.dispatchEvent(new CustomEvent(GUIDED_TOURS_OPEN_DIALOG_EVENT))
}
