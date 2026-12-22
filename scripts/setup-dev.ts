// Development only: makes .env and .secrets/ with random secrets, once.
import { randomBytes } from 'node:crypto'
import { existsSync, writeFileSync } from 'node:fs'

import { changeKeys, writeKeys } from './keys'

if (existsSync('.env')) {
  console.log('.env is already there; nothing changed')
} else {
  const secret = () => randomBytes(32).toString('hex')
  if (!existsSync('.secrets/signing-keys.json')) writeKeys('.secrets/signing-keys.json', changeKeys('new', []))
  const client = secret()
  writeFileSync(
    '.env',
    `PUBLIC_URL=http://localhost:4102
PORT=4102
MONGODB_URI=mongodb://127.0.0.1:27102/utopia_id
COOKIE_KEYS=${secret()}
SUBJECT_SECRET=${secret()}
SIGNING_KEYS_FILE=.secrets/signing-keys.json
CLIENTS_FILE=config/clients.dev.json
CLIENT_SECRET_EXAMPLE_APP=${client}
VERIFIER_URL=http://localhost:4105
WALLET_KEY=${secret()}
`,
    { mode: 0o600 },
  )
  writeFileSync(
    'examples/better-auth-client/.env.local',
    `PUBLIC_URL=http://localhost:4112
MONGODB_URI=mongodb://127.0.0.1:27102/example_app
BETTER_AUTH_SECRET=${secret()}
UTOPIA_ID_URL=http://localhost:4102
UTOPIA_ID_CLIENT_ID=example-app
UTOPIA_ID_CLIENT_SECRET=${client}
`,
    { mode: 0o600 },
  )
  console.log('made .env, .secrets/signing-keys.json and examples/better-auth-client/.env.local')
}
