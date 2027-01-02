import type { InjectionWidgetMetadata } from '@open-mercato/shared/modules/widgets/injection'
import { hasAllFeatures } from '@open-mercato/shared/security/features'

export function hasGrantedWidgetFeatures(
  metadata: InjectionWidgetMetadata,
  grantedFeatures: string[],
  hasAclSource: boolean,
): boolean {
  const features = metadata.features ?? []
  return features.length === 0 || (hasAclSource && hasAllFeatures(grantedFeatures, features))
}
