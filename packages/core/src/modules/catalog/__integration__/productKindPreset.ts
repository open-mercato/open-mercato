import type { InjectionFieldWidget } from '@open-mercato/shared/modules/widgets/injection'

export function mapKind(kind: unknown) {
  if (kind === 'gift_card') return { productType: 'simple', isConfigurable: false } as const
  if (kind === 'subscription') return { productType: 'configurable', isConfigurable: true } as const
}

const widget: InjectionFieldWidget = {
  metadata: { id: 'shop.injection.kind' },
  fields: [{
    id: 'shop.kind', type: 'select', group: 'shop.presets',
    labelKey: 'shop.preset', label: 'shop.preset',
    options: [
      { value: 'gift_card', labelKey: 'shop.card', label: 'shop.card' },
      { value: 'subscription', labelKey: 'shop.plan', label: 'shop.plan' },
    ],
  }],
  eventHandlers: {
    async onFieldChange(fieldId, value) {
      if (fieldId === 'productType' || fieldId === 'hasVariants') {
        return { sideEffects: { 'shop.kind': '' } }
      }
      if (fieldId !== 'shop.kind') return
      const mapped = mapKind(value)
      if (!mapped) return
      return { sideEffects: { productType: mapped.productType, hasVariants: mapped.isConfigurable } }
    },
  },
}
export default widget
