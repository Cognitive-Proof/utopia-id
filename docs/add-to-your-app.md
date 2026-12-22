# Add Utopia ID to your app

For a Better Auth app. [examples/better-auth-client](../examples/better-auth-client) is all of this, running.

**1. Register the app** in `config/clients.json` here (and `config/clients.dev.json` for localhost):

```json
{
  "id": "utopia-hospital",
  "name": "Utopia Hospital",
  "redirectUris": ["https://hospital.utopia-world.dev/api/auth/callback/utopia-id"],
  "scopes": ["openid", "profile", "citizen_number"]
}
```

The redirect URI must match exactly. Citizens see `name` in the browser and in their wallet. Ask only for scopes you use:
each one is another thing the citizen has to show (`openid`, `profile`, `birthdate`, `citizen_number`).

**2. Make the secret** (`openssl rand -hex 32`). Utopia ID gets it as `CLIENT_SECRET_UTOPIA_HOSPITAL`, your app as
`UTOPIA_ID_CLIENT_SECRET`.

**3. Add the plugin:**

```ts
import { genericOAuth } from 'better-auth/plugins'

export const auth = betterAuth({
  // …
  user: { additionalFields: { citizenNumber: { type: 'string', required: false, input: true } } },
  disabledPaths: ['/update-user'],
  plugins: [
    genericOAuth({
      config: [
        {
          providerId: 'utopia-id',
          discoveryUrl: `${process.env.UTOPIA_ID_URL}/.well-known/openid-configuration`,
          clientId: process.env.UTOPIA_ID_CLIENT_ID!,
          clientSecret: process.env.UTOPIA_ID_CLIENT_SECRET!,
          scopes: ['openid', 'profile', 'citizen_number'],
          pkce: true,
          requireIdTokenVerification: true,
          overrideUserInfo: true,
          mapProfileToUser: (profile) => ({
            email: `${profile.sub}@id.utopia-world.dev`,
            emailVerified: false,
            name: `${profile.given_name} ${profile.family_name}`,
            citizenNumber: profile.citizen_number,
          }),
        },
      ],
    }),
  ],
})
```

**4. Add the button:** `authClient.signIn.social({ provider: 'utopia-id', callbackURL: '/' })`.

## Worth knowing

- **The email isn't one.** The Citizen Card has none and Better Auth needs one. Never send to it.
- **`citizenNumber` must be `input: true`**, or Better Auth silently drops what the provider says. That also opens it to
  `/update-user`, where a signed-in user could type someone else's number, so turn that route off as above. If you need
  the route, keep the number in a table of your own instead. Don't enable email sign-up beside it either, for the same reason.
- **`overrideUserInfo`** refreshes the name at each sign-in.
- **A sign-in takes the wallet every time.** Your own session decides how long someone stays signed in.
- **Coming back without signing in:** if the citizen cancels, Better Auth goes to `errorCallbackURL` with `?error=access_denied`.
- **Other OpenID libraries** work too: authorization code, PKCE with `S256`, `client_secret_post`, ES256 ID tokens, claims at `/userinfo`.
