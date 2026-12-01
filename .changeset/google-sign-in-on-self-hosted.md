---
"@workspace/lib": minor
"@workspace/deployment": minor
"@workspace/config": minor
"@workspace/web": minor
"@elmohq/cli": minor
---

Let a self-hosted instance offer Google sign-in, and stop refusing a second account outright. Google was previously wired only into `getCloudAuthOptions()`, so `DEPLOYMENT_MODE=local` had no provider at all and the button could only ever bounce back to the login form. `getGoogleProvider()` now reads `GOOGLE_CLIENT_ID`/`GOOGLE_CLIENT_SECRET` in every mode, and the sign-in and sign-up pages render the provider button from `ClientConfig.googleEnabled` instead of `isCloud`.

The local signup guard changes with it: a bootstrapped instance admits an account created by an invitation or by a provider that verified the address itself, and refuses only open email sign-up. `provisionLocalOrg` no longer inserts a second `default` organization, so a teammate joins the existing one instead of colliding on the primary key.
