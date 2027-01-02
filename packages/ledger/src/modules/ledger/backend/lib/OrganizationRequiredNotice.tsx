import * as React from 'react'
import { Alert, AlertDescription, AlertTitle } from '@open-mercato/ui/primitives/alert'

export type OrganizationRequiredNoticeProps = {
  title: string
  description: string
  testId: string
}

export function OrganizationRequiredNotice({ title, description, testId }: OrganizationRequiredNoticeProps) {
  return (
    <Alert status="information" data-testid={testId}>
      <AlertTitle>{title}</AlertTitle>
      <AlertDescription>{description}</AlertDescription>
    </Alert>
  )
}
