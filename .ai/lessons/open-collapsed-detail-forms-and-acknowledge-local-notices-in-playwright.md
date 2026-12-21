---
title: "Open collapsed v2 detail forms and acknowledge local notices in Playwright"
modules: ["customers","ui"]
areas: ["testing","backend-ui"]
topics: ["playwright","viewport","accessibility","stateful-locators","enterprise-notice"]
---

# Open collapsed v2 detail forms and acknowledge local notices in Playwright

**Context**: The CRM relationship health UI specs (#7700) were written without a browser and failed at Playwright's default 1280×720 viewport, although every field rendered correctly at desktop width.

**Problems**:

- At 1280×720 the customer v2 detail pages (`/backend/customers/{companies,people}-v2/<id>`) collapse the edit form into a rail of section icon buttons. The rail buttons carry an `aria-label` but no `aria-expanded`, so a helper that clicks only when `aria-expanded === 'false'` never opens the panel, and every form field is missing.
- With enterprise modules off, a floating GDPR notice (`role="alert"`) covers the lower-left corner and intercepts clicks in dialogs such as Edit tags. CI enables enterprise modules, so the failure is local-only and easy to misread as flaky.

**Rules**:

- Reveal a section by clicking its toggle unless `aria-expanded === 'true'`, then assert the target field is visible (the `revealField` / `reveal` helpers in the TC-CRM-7700 specs).
- Check the real page in a browser at the Playwright viewport before writing selectors for section names, dialog buttons and field ids.
- In UI fixtures, set the `ENTERPRISE_GDPR_NOTICE_ACK_COOKIE` (`@open-mercato/shared/lib/enterprise/gdpr-warning`) so the notice never covers the page under test, in local and CI runs alike.
