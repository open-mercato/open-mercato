# Profile password requirements

Users can see the password requirements before entering a new password on the profile forms.

## Requirement: Maximum password length guidance

The profile password forms shall describe the maximum using a character count qualified by examples of characters that can reduce the limit.

### Scenario: Standard profile in English

- WHEN a user opens the OSS password form
- THEN the New password field describes the maximum in English and explains that accents or emoji can reduce the character count

### Scenario: Enterprise Security profile in Polish

- WHEN a user opens the Enterprise Security password form with Polish selected
- THEN Nowe hasło includes the equivalent Polish description with the same maximum

[Source specification](https://github.com/open-mercato/open-mercato/pull/12244/files)
