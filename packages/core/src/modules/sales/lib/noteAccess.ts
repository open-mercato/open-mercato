import type { SalesDocumentKind } from '../data/entities'

export type NoteAction = 'view' | 'manage'

const noteFeatureByContext: Record<SalesDocumentKind, Record<NoteAction, string>> = {
  order: { view: 'sales.orders.view', manage: 'sales.orders.manage' },
  quote: { view: 'sales.quotes.view', manage: 'sales.quotes.manage' },
  invoice: { view: 'sales.invoices.view', manage: 'sales.invoices.manage' },
  credit_memo: { view: 'sales.credit_memos.view', manage: 'sales.credit_memos.manage' },
}

/** @deprecated Notes on invoices and credit memos also accept their manage feature for reading. earliest-removal=0.13.0 */
const legacyNoteViewFeatureByContext: Partial<Record<SalesDocumentKind, string>> = {
  invoice: 'sales.invoices.manage',
  credit_memo: 'sales.credit_memos.manage',
}

const allNoteViewFeatures = Array.from(
  new Set(Object.values(noteFeatureByContext).map((features) => features.view)),
)
const allNoteManageFeatures = Array.from(
  new Set(Object.values(noteFeatureByContext).map((features) => features.manage)),
)

export function requiredNoteFeatures(action: NoteAction, contextType: SalesDocumentKind | null): string[] {
  if (contextType) return [noteFeatureByContext[contextType][action]]
  return action === 'view' ? allNoteViewFeatures : allNoteManageFeatures
}

export function legacyNoteFeatureSets(action: NoteAction, contextType: SalesDocumentKind | null): string[][] | undefined {
  if (action !== 'view') return undefined
  if (contextType) {
    const legacyFeature = legacyNoteViewFeatureByContext[contextType]
    return legacyFeature ? [[legacyFeature]] : undefined
  }
  const kinds = Object.keys(noteFeatureByContext) as SalesDocumentKind[]
  return [Array.from(new Set(kinds.map((kind) => legacyNoteViewFeatureByContext[kind] ?? noteFeatureByContext[kind].view)))]
}
