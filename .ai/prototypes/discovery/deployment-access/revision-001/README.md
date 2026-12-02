# Deployment access prototype

Open [index.html](index.html) locally and choose a staff flow or customer portal. Reset returns to the flow selector. The screens use fictional data and represent hosted challenges and existing Open Mercato entry points in neutral wireframes.

## Sources and scope

- **CF-1** Cloudflare perimeter admission and optional staff SSO handoff. The staff member reaches the original authorized page after any required Open Mercato MFA. Failed automatic sign-in or local sign-out returns the user to an explicit sign-in path. [Cloudflare UI and requirements](../../../../specs/enterprise/2026-11-24-cloudflare-zero-trust-access.md#-uiux)
- **V-1** Vercel project admission precedes separate staff sign-in. [Vercel solution](../../../../specs/enterprise/2026-12-02-vercel-deployment-access-provider.md#proposed-solution)
- **P-1** Customers use existing portal identity after any perimeter check. This prototype stops at the portal login.
- **[ASSUMPTION A1]** Orders is the illustrative deep link and requires MFA in this fixture. The staff login screen uses Auth0 as its example for an independently configured OIDC provider. On Cloudflare retry, the actual sign-in action follows the staff host's configured policy and binding.
- **[ASSUMPTION A2]** Challenge layouts and text are illustrative. Provider rendering, credential entry, live authorization, real session changes and operator recovery are outside the simulation. No panel report was supplied.

## Browser verification

Playwright Chromium exercised the following against the local HTML. Screenshots are graphical mockups captured from the prototype.

| Flow | Observed outcome | Evidence |
|---|---|---|
| Cloudflare protected staff visit | Approved access proceeds to Open Mercato MFA, then the original Orders page | [Hosted challenge](evidence/cloudflare.png), [MFA](evidence/mfa.png), [Orders](evidence/destination.png) |
| Staff recovery | Denied perimeter access stops at the hosted challenge. Failed verification returns to explicit staff sign-in. Local sign-out offers explicit sign-in | [Denial](evidence/denied.png), [Retry](evidence/retry.png), [Signed out](evidence/signed-out.png) |
| Vercel protected staff visit | Approved project access proceeds to separate Open Mercato staff login | [Vercel challenge](evidence/vercel.png), [Staff login](evidence/staff-login.png) |
| Customer portal | Existing customer login is reachable at 375 px without horizontal overflow | [Portal login](evidence/portal.png) |

Keyboard activation and visible focus passed, including heading focus after transitions. Browser back and forward, in-artifact back, unknown-fragment recovery, and reset passed. Static inspection confirmed local fragment navigation and no remote resources, form submissions or browser storage.
