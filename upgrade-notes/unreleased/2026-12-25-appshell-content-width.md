## AppShell: opt-in full content width (#8640)

No database migration. Additive only; the default layout is unchanged.

- `@open-mercato/ui/backend/AppShell` now exports `ApplyContentWidth` and the `AppShellContentWidth` type (`'contained' | 'full'`).
- By default the backend content area (`#main-content`) and the record-conflict banner slot stay capped at `max-w-screen-2xl`. A page that renders `<ApplyContentWidth width="full" />` switches both to `max-w-none`; the cap is restored when the component unmounts (for example on navigation).
- The CRM People, Companies and Deals list pages now use the full width.

```tsx
import { ApplyContentWidth } from '@open-mercato/ui/backend/AppShell'

export default function WideListPage() {
  return (
    <Page>
      <ApplyContentWidth width="full" />
      <PageBody>{/* ... */}</PageBody>
    </Page>
  )
}
```
