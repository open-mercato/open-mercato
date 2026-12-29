# Calendar Hub · 2026-12-15

[Design brief](../../../../specs/2026-12-15-calendar-hub-provider-setup.md) · revision 1 · no prior revision or panel.

Open index.html locally. Reset returns to First visit. The sidebar is context. The preview selector switches examples. All data is fictional and disappears on reload. This demonstrates navigation only and provides no research or production evidence.

- R1 (user brief) A profile owner starts in Calendar Hub. Connect calendar → Select Google Workspace → Continue with Google → Allow shows the primary calendar. Cancel at consent leaves the account list unchanged.
- R2 (source PR) Expired access → Reconnect repeats consent. Setup failed → Retry setup returns to Connected. Disconnect → confirm returns to First visit. No providers directs users to their administrator.
- [ASSUMPTION] A1 One fictional Google account simulates repeat authorization. Confirm account reuse and multi-account behavior with provider fixtures.
- [ASSUMPTION] A2 Sync, preference saves and provisioning finish immediately. Test delayed and failed responses in implementation. Real consent, full preferences, admin and mailbox screens are outside the mockup.

Headless Chromium at 1280 and 375 px completed cancellation, connection, sharing, sync, reconnect, retry, disconnect, unavailable and reset without horizontal overflow. Repeat using the sequence above. Live integrations were excluded.
