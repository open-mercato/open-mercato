---
title: "Assert pending submit controls before duplicate submission"
modules: ["webhooks", "ui"]
areas: ["testing", "integration"]
topics: ["testing", "accessibility", "concurrency", "stateful-locators"]
---

# Assert pending submit controls before duplicate submission

**Evidence:** The first independent review of consolidation PR #12850 found that TC-WEBHOOK-019 enumerated exact `Save` buttons after CrudForm renamed them `Saving…`. An empty locator list skipped every disabled assertion, and `Control+Enter` did not prove that the page dispatched another form submission.

**Rule:** Assert the expected positive count using the pending accessible label, then assert every submit control is disabled. To cover duplicate suppression independently of disabled buttons, dispatch a native submission on the actual editor form and verify that the submit event occurred while the first request remains held. Keep the final request-count and full-record assertions. A synthetic assertion probe can show that enabled pending controls and a removed submit guard are detected; it does not replace live application execution.
