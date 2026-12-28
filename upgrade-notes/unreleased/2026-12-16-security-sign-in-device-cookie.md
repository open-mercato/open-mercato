---
pr: 12644
---

## Security: new-device sign-in alerts are bound to a device cookie (#12644)

No database migration.

- **Behaviour change.** Staff sign-ins now recognise a device by the signed `om_device_id` cookie together with the browser, OS and device type. Before, the browser, OS and device type alone identified a device, so anyone signing in with the same browser family on the same OS was treated as a known device.
- **First sign-in after the upgrade.** A device a user already had is adopted on its first cookie-bearing sign-in, so the upgrade does not send every user a "new device" alert. Each pre-upgrade device row is adopted once; later sign-ins from the same browser type without that cookie count as new devices.
- **Action for cookie-less clients.** Scripts and integrations that sign in with a password but keep no cookies get a new cookie on every sign-in, so with `OM_SECURITY_SIGN_IN_NOTIFY_NEW_DEVICE` on (the default) they trigger an alert each time. Keep the cookie between sign-ins, switch the integration to an API key, or turn the notification off.
