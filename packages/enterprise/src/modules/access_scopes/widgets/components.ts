'use client'

import type * as React from 'react'
import type { ComponentOverride } from '@open-mercato/shared/modules/widgets/component-registry'
import { createAccessScopedOrganizationSwitcher } from '../components/AccessScopedOrganizationSwitcher'

export const ORGANIZATION_SWITCHER_COMPONENT_ID = 'section:backend.organization-switcher'

export const componentOverrides: ComponentOverride[] = [
  {
    target: { componentId: 'section:backend.organization-switcher' },
    priority: 50,
    metadata: { module: 'access_scopes' },
    wrapper: (Original: React.ComponentType<unknown>) =>
      createAccessScopedOrganizationSwitcher(Original as React.ComponentType<object>) as React.ComponentType<unknown>,
  },
]

export default componentOverrides
