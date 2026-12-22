import { lazy } from 'react'
import type { InjectionFieldWidget } from '@open-mercato/shared/modules/widgets/injection'
import groupPickerWidget from '../group-picker-field/widget'

const customComponent = lazy(() => import('../../../components/GroupPickerField').then(
  ({ SalesTaxRateGroupPickerField }) => ({ default: SalesTaxRateGroupPickerField }),
))

const widget: InjectionFieldWidget = {
  metadata: {
    ...groupPickerWidget.metadata,
    id: 'customer_groups.injection.sales-tax-rate-group-picker-field',
  },
  fields: groupPickerWidget.fields.map((field) => ({ ...field, customComponent })),
}

export default widget
