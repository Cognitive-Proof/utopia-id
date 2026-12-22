// Everything the service is told: environment variables, and the two files they name (clients and signing keys).
import { readFileSync } from 'node:fs'

import type { JWK } from 'oidc-provider'

import { SCOPES } from './scopes'

export type AppClient = {
  id: string
  name: string
  redirectUris: string[]
  scopes: string[]
  secret: string
}

export type Config = ReturnType<typeof loadConfig>

type Env = Record<string, string | undefined>

// Anything that doesn't say it is development or a test is production
export const isProduction = (env: Env = process.env) => env.NODE_ENV !== 'development' && env.NODE_ENV !== 'test'

const isLocal = (url: URL) => ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)

function required(env: Env, name: string, minLength = 1): string {
  const value = env[name]?.trim()
  if (!value) throw new Error(`${name} is not set`)
  if (value.length < minLength) throw new Error(`${name} must be at least ${minLength} characters`)
  return value
}

/** The environment variable that holds a client's secret: utopia-hospital → CLIENT_SECRET_UTOPIA_HOSPITAL */
export const secretName = (clientId: string) => `CLIENT_SECRET_${clientId.toUpperCase().replace(/[^A-Z0-9]/g, '_')}`

export function readClients(json: string, env: Env): AppClient[] {
  const production = isProduction(env)
  const list = JSON.parse(json) as { clients?: unknown }
  if (!Array.isArray(list.clients) || !list.clients.length) throw new Error('the clients file lists no clients')
  const seen = new Set<string>()
  return list.clients.map((raw: Record<string, unknown>) => {
    const { id, name, redirectUris, scopes, ...rest } = raw
    if (typeof id !== 'string' || !/^[a-z0-9-]{3,64}$/.test(id)) throw new Error(`client id ${JSON.stringify(id)}: use a-z, 0-9 and -`)
    const fail = (why: string) => new Error(`client ${id}: ${why}`)
    if (seen.has(id)) throw fail('listed twice')
    seen.add(id)
    if (Object.keys(rest).length) throw fail(`unknown setting ${Object.keys(rest).join(', ')} (secrets go in ${secretName(id)})`)
    if (typeof name !== 'string' || !name.trim()) throw fail('needs a name')
    if (!Array.isArray(redirectUris) || !redirectUris.length) throw fail('needs redirectUris')
    for (const uri of redirectUris) {
      const url = typeof uri === 'string' && URL.canParse(uri) ? new URL(uri) : undefined
      if (!url || url.hash || uri.includes('*')) throw fail(`${JSON.stringify(uri)} is not an exact redirect URI`)
      if (url.protocol !== 'https:' && (production || url.protocol !== 'http:' || !isLocal(url))) {
        throw fail(`${uri} must be https${production ? '' : ' (or http on localhost, in development)'}`)
      }
    }
    if (!Array.isArray(scopes) || !scopes.includes('openid')) throw fail('scopes must include openid')
    for (const scope of scopes) if (!Object.hasOwn(SCOPES, scope)) throw fail(`unknown scope ${JSON.stringify(scope)}`)
    return { id, name: name.trim(), redirectUris, scopes, secret: required(env, secretName(id), 32) }
  })
}

function readKeys(json: string): JWK[] {
  const { keys } = JSON.parse(json) as { keys?: JWK[] }
  if (!Array.isArray(keys) || !keys.length) throw new Error('the signing keys file has no keys')
  for (const key of keys) {
    if (key.kty !== 'EC' || key.crv !== 'P-256' || !key.d || !key.kid) throw new Error('every signing key must be a private P-256 JWK with a kid')
  }
  return keys
}

export function loadConfig(env: Env = process.env) {
  const production = isProduction(env)
  const port = Number(env.PORT ?? 4102)
  const url = new URL(required(env, 'PUBLIC_URL'))
  if (url.pathname !== '/' || url.search || url.hash) throw new Error('PUBLIC_URL must be an origin, with no path')
  if (production && url.protocol !== 'https:' && !isLocal(url)) throw new Error('PUBLIC_URL must be https')

  // The fakes accept made-up cards, so three things must hold before they load; the image doesn't contain them either
  const fakes = Boolean(env.UTOPIA_ID_FAKES)
  if (fakes && production) throw new Error('UTOPIA_ID_FAKES is set in production: refusing to start')
  if (fakes && !isLocal(url)) throw new Error('UTOPIA_ID_FAKES needs PUBLIC_URL on localhost: refusing to start')

  const cookieKeys = required(env, 'COOKIE_KEYS').split(',').map((key) => key.trim())
  if (cookieKeys.some((key) => key.length < 32)) throw new Error('every key in COOKIE_KEYS must be at least 32 characters')

  return {
    production,
    port,
    publicUrl: url.origin,
    /** The `domain` a presentation must be made for: the host name, without a port */
    domain: url.hostname,
    mongoUri: required(env, 'MONGODB_URI'),
    cookieKeys,
    subjectSecret: required(env, 'SUBJECT_SECRET', 32),
    signingKeys: readKeys(readFileSync(required(env, 'SIGNING_KEYS_FILE'), 'utf8')),
    clients: readClients(readFileSync(required(env, 'CLIENTS_FILE'), 'utf8'), env),
    citizenCardType: env.CITIZEN_CARD_TYPE ?? 'https://citizens.utopia-world.dev/credentials/CitizenCard/v1',
    fakes,
    verifierUrl: fakes ? undefined : required(env, 'VERIFIER_URL').replace(/\/$/, ''),
    walletKey: fakes ? undefined : required(env, 'WALLET_KEY', 32),
    /** How long a citizen has to answer one request; the contract's challenge lifetime. Shorter only in tests. */
    requestSeconds: production ? 600 : Number(env.TEST_REQUEST_SECONDS ?? 600),
  }
}
