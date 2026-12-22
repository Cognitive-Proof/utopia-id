# Utopia ID

Sign in with your Citizen Card. An OpenID Connect provider at `https://id.utopia-world.dev` whose only login method is
presenting a Citizen Card from a wallet over DIDComm v2. Part of [Utopia World](https://utopia-world.dev), a fictional
country for testing digital credentials.

- **Adding it to an app:** [docs/add-to-your-app.md](docs/add-to-your-app.md), and the smallest working app in
  [examples/better-auth-client](examples/better-auth-client).
- **The contract** it implements: `utopia-world/docs/phase-4-contracts.md`, "Utopia ID".

## How a login goes

1. The app sends the browser to `/authorize`, with PKCE. The provider sends it on to `/login/<id>` and gives that
   browser a signed cookie for that path.
2. The page names the app, lists what it will get, and shows a QR code, a link and a four-digit code. The wallet shows
   the same code in the reason for the request.
3. The wallet presents the card, showing only the fields the app's scopes need, and the citizen number.
4. Utopia ID checks that the answer belongs to an open request and that its challenge is unused, then asks the verifier
   (`POST /verify-presentation`), which checks the proofs, issuer, revocation and expiry. Anything but `verified: true`
   is a refusal, and so is a verifier that can't be reached.
5. The browser that started the login, and no other, goes back to the app with a code.

The card is needed every time: there is no Utopia ID session, and `prompt=none` always answers `login_required`.

| Scope | The app gets | The wallet shows |
|---|---|---|
| `openid` | `sub` | citizen number (to Utopia ID only) |
| `profile` | `given_name`, `family_name` | those |
| `birthdate` | `birthdate` | date of birth |
| `citizen_number` | `citizen_number` | (already shown) |

`sub` is an HMAC of the citizen number and the client id: the same for one citizen at one app whatever wallet they use,
and unrelated at any other app. Claims other than `sub` are at `/userinfo`.

**`picture` is not offered.** The contract makes it a URL at Utopia ID, which would mean storing portraits, and Utopia ID
stores none. No app asks for it yet.

### What the browser check does and doesn't stop

Somebody who copies *your* QR code or link gets nothing: only your browser can finish that login. The other way round, an
attacker can start a login in *their* browser and talk you into scanning *their* code. No cookie can prevent that, as with every
QR login. The matching code and the app's name in the wallet are what tells you: decline if you didn't start it.

## Why oidc-provider

Both candidates can do pairwise subjects, required PKCE and exact redirect URIs. `oidc-provider` (a certified OpenID
Connect implementation) fits the rest without workarounds. Its login step is an open "interaction" we fill in; an account
is whatever `findAccount` returns, so there is no user table; the pairwise subject is our own function, so it can be the contract's
HMAC of citizen number and client id; keys rotate by editing a list; and storage is a small adapter of single-document
operations, which suits a MongoDB without transactions. `@better-auth/oauth-provider` sits on Better Auth's user table, so
every citizen would need a stored user with a made-up email, and it derives pairwise subjects from the redirect URI's *host*, so
two apps on one host would share a subject.

## Run it

Needs Node 22+ and Docker for MongoDB. `NODE_AUTH_TOKEN` must hold a GitHub token (classic) with `read:packages` when you run `npm install`: the DIDComm kit is a
private package on GitHub Packages ([.npmrc](.npmrc)).

```bash
npm install
npm run setup       # .env and signing keys, for development only
npm run db          # MongoDB on 127.0.0.1:27102
npm run dev         # http://localhost:4102, real wallet and verifier (VERIFIER_URL)
npm run dev:fakes   # or: a FAKE wallet page and a verifier that believes it
```

The example app: `cd examples/better-auth-client && npm install && npm run dev`, then http://localhost:4112.

The fakes (`test/fakes`) let anyone sign in as anyone. They load only when `UTOPIA_ID_FAKES` is set, `NODE_ENV` is
`development` or `test`, and `PUBLIC_URL` is on localhost. Otherwise the service refuses to start. They aren't in the image.

## Configuration

Environment variables only. A missing one stops the start and names itself.

| Variable | |
|---|---|
| `PUBLIC_URL` | The issuer, `https://id.utopia-world.dev`. Its host name is the `domain` wallets sign for |
| `PORT` | Default 4102; 8080 in the image |
| `MONGODB_URI` | With the database name. No transactions, change streams or `$lookup` are used |
| `CLIENTS_FILE` | The apps: `config/clients.json` in the image |
| `CLIENT_SECRET_<ID>` | One per app, 32+ characters: `utopia-hospital` → `CLIENT_SECRET_UTOPIA_HOSPITAL` |
| `SIGNING_KEYS_FILE` | Private P-256 keys (JWKS), mounted as a secret. Make it with `npm run keys` |
| `SUBJECT_SECRET` | Makes every `sub`. **Never change it**: every citizen would become a new user at every app |
| `COOKIE_KEYS` | 32+ characters each, comma-separated. The first signs; put a new one in front to rotate |
| `VERIFIER_URL` | `https://verify.utopia-world.dev` |
| `WALLET_KEY` | 32+ characters. Encrypts the DIDComm keys in the database |
| `CITIZEN_CARD_TYPE` | Default `https://citizens.utopia-world.dev/credentials/CitizenCard/v1` |

**Changing the signing key**, with a deploy after each step and an hour between them, so that apps have refetched the published keys:

```bash
npm run keys -- new keys.json      # publishes a second key
npm run keys -- promote keys.json  # it signs from now on
npm run keys -- retire keys.json   # the old one goes
```

`config/contexts/CitizenCard-v1.jsonld` is the pinned Citizen Card context. It must be the one the Citizenship Office
publishes, or no card verifies.

## What it stores

Everything is in MongoDB, so a restart loses nothing and the service can scale to zero.

| Collection | What | Until |
|---|---|---|
| `logins` | Each attempt; after the card is shown, the citizen number and only the fields the app asked for | The card fields: about 10 minutes after sign-in |
| `used_challenges` | Challenges already answered | 1 hour |
| `oidc` | The provider's codes, tokens and interactions; no card data | Up to 1 hour |
| `didcomm_exchanges`, `didcomm_records` | The kit's requests, connections and keys. The kit deletes the presentation once it has been handled | 1 hour, for requests and connections |

Expired records are never used. They are deleted at startup and, while the service runs, every minute, so a service
scaled to zero deletes them when it next starts. A portrait is never asked for.

## Endpoints

`/.well-known/openid-configuration`, `/authorize`, `/token`, `/userinfo`, `/jwks`, `/login/<id>`, `/didcomm`,
`/.well-known/did.json`, `/health`.

## Tests

```bash
npm run build:all   # this and the example app
npm test            # needs npm run db, and Chromium (npx playwright install chromium)
```

- `test/oidc.test.ts`, `test/logins.test.ts`, `test/browser.test.ts`: with the **fakes**.
- `test/real.test.ts`: the **real** kit and headless wallet, and the real verifier from
  `../credential-verifying-service-v2` (or `VERIFIER_DIR`). The Citizenship Office, its certificate authority and the
  registry's answer are stand-ins. Skipped, saying so, when that folder isn't there.

## Docker

The kit is a private package, so the build needs the token, as a secret that stays out of the image:

```bash
docker build --secret id=NODE_AUTH_TOKEN,env=NODE_AUTH_TOKEN -t utopia-id .
```
