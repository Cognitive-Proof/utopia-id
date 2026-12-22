// Starts the real server on its own port and database, with the fake wallet and verifier, and drives it over HTTP.
import { type ChildProcess, spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { MongoClient } from 'mongodb'

import { newKey, writeKeys } from '../scripts/keys'

export const MONGO = process.env.TEST_MONGODB_URI ?? 'mongodb://127.0.0.1:27102'
export const secret = () => randomBytes(32).toString('hex')

export const CLIENTS = [
  { id: 'app-one', name: 'App One', redirectUris: ['https://one.example/callback'], scopes: ['openid', 'profile', 'birthdate', 'citizen_number'] },
  // The same host as App One: subjects differ by client, not by host
  { id: 'app-two', name: 'App Two', redirectUris: ['https://one.example/two'], scopes: ['openid', 'profile'] },
]

export async function dropDatabase(name: string) {
  const mongo = await new MongoClient(MONGO).connect()
  await mongo.db(name).dropDatabase()
  await mongo.close()
}

export type Service = Awaited<ReturnType<typeof startService>>

export async function startService({ port, clients = CLIENTS, env = {} }: { port: number; clients?: object[]; env?: Record<string, string> }) {
  const url = `http://localhost:${port}`
  const dbName = `utopia_id_test_${port}`
  await dropDatabase(dbName)
  const dir = mkdtempSync(path.join(tmpdir(), 'utopia-id-test-'))
  writeKeys(path.join(dir, 'keys.json'), [newKey(), newKey()])
  writeFileSync(path.join(dir, 'clients.json'), JSON.stringify({ clients }))
  const secrets = Object.fromEntries(
    (clients as { id: string }[]).map(({ id }) => [`CLIENT_SECRET_${id.toUpperCase().replace(/-/g, '_')}`, secret()]),
  )
  const settings: NodeJS.ProcessEnv = {
    PATH: process.env.PATH!,
    HOME: process.env.HOME!,
    NODE_ENV: 'test',
    UTOPIA_ID_FAKES: 'yes',
    PORT: String(port),
    PUBLIC_URL: url,
    MONGODB_URI: `${MONGO}/${dbName}`,
    COOKIE_KEYS: secret(),
    SUBJECT_SECRET: secret(),
    SIGNING_KEYS_FILE: path.join(dir, 'keys.json'),
    CLIENTS_FILE: path.join(dir, 'clients.json'),
    ...secrets,
    ...env,
  }
  let child: ChildProcess
  let output = ''
  const start = async () => {
    child = spawn(process.execPath, ['--import', 'tsx', 'server.ts'], { env: settings, stdio: ['ignore', 'pipe', 'pipe'] })
    child.stdout!.on('data', (data) => (output += data))
    child.stderr!.on('data', (data) => (output += data))
    for (let i = 0; i < 150; i++) {
      if (child.exitCode !== null) throw new Error(`the server stopped:\n${output}`)
      if (await fetch(`${url}/health`).then((r) => r.ok, () => false)) return
      await new Promise((resolve) => setTimeout(resolve, 200))
    }
    throw new Error(`the server did not start:\n${output}`)
  }
  const stop = (signal: NodeJS.Signals = 'SIGTERM') =>
    new Promise<void>((resolve) => {
      if (child.exitCode !== null || child.signalCode) return resolve()
      child.once('exit', () => resolve())
      child.kill(signal)
    })
  await start()
  return {
    url,
    dbName,
    secretOf: (id: string) => secrets[`CLIENT_SECRET_${id.toUpperCase().replace(/-/g, '_')}`],
    output: () => output,
    start,
    stop,
    async end() {
      await stop()
      await dropDatabase(dbName)
    },
  }
}

/** A browser's cookies: kept per path, as the login depends on it. */
export class Browser {
  private cookies = new Map<string, { value: string; path: string }>()
  constructor(readonly origin: string) {}

  async fetch(target: string, init: RequestInit = {}) {
    const url = new URL(target, this.origin)
    const cookie = [...this.cookies]
      .filter(([, c]) => url.pathname === c.path || url.pathname.startsWith(c.path.endsWith('/') ? c.path : `${c.path}/`))
      .map(([key, c]) => `${key.split('|')[0]}=${c.value}`)
      .join('; ')
    const response = await fetch(url, { ...init, redirect: 'manual', headers: { origin: this.origin, ...(cookie ? { cookie } : {}), ...init.headers } })
    for (const line of response.headers.getSetCookie()) {
      const [pair, ...attributes] = line.split(/; */)
      const at = pair.indexOf('=')
      const cookiePath = attributes.find((a) => /^path=/i.test(a))?.slice(5) ?? '/'
      const key = `${pair.slice(0, at)}|${cookiePath}`
      if (attributes.some((a) => /^expires=Thu, 01 Jan 1970/i.test(a))) this.cookies.delete(key)
      else this.cookies.set(key, { value: pair.slice(at + 1), path: cookiePath })
    }
    return response
  }
}

export const pkce = () => {
  const verifier = randomBytes(32).toString('base64url')
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') }
}

export function client(service: Service, id = 'app-one') {
  const redirectUri = CLIENTS.find((c) => c.id === id)!.redirectUris[0]
  const { verifier, challenge } = pkce()

  const authorizeUrl = (scope: string, change: Record<string, string | undefined> = {}) => {
    const params = {
      client_id: id,
      redirect_uri: redirectUri,
      response_type: 'code',
      scope,
      state: 'the-state',
      nonce: 'the-nonce',
      code_challenge: challenge,
      code_challenge_method: 'S256',
      ...change,
    }
    return `/authorize?${new URLSearchParams(Object.entries(params).filter((e): e is [string, string] => e[1] !== undefined))}`
  }

  /** Opens the login page in this browser: its path */
  const begin = async (browser: Browser, scope = 'openid') => {
    const response = await browser.fetch(authorizeUrl(scope))
    const location = response.headers.get('location') ?? ''
    if (!location.startsWith('/login/')) throw new Error(`no login page: ${response.status} ${location}`)
    return location
  }

  /** From a verified login to the code the app gets */
  const collect = async (browser: Browser, login: string) => {
    const done = await browser.fetch(`${login}/complete`, { method: 'POST' })
    if (!done.ok) throw new Error(`could not complete: ${done.status} ${await done.text()}`)
    const { location } = (await done.json()) as { location: string }
    const back = await browser.fetch(location)
    return new URL(back.headers.get('location')!)
  }

  const token = (code: string, change: Record<string, string | undefined> = {}) => {
    const body = {
      grant_type: 'authorization_code',
      code,
      redirect_uri: redirectUri,
      code_verifier: verifier,
      client_id: id,
      client_secret: service.secretOf(id),
      ...change,
    }
    return fetch(`${service.url}/token`, {
      method: 'POST',
      body: new URLSearchParams(Object.entries(body).filter((e): e is [string, string] => e[1] !== undefined)),
    })
  }

  const userinfo = async (accessToken: string) =>
    (await fetch(`${service.url}/userinfo`, { headers: { authorization: `Bearer ${accessToken}` } })).json() as Promise<Record<string, string>>

  /** The whole flow, showing the given fake card */
  const signIn = async (scope: string, answer: object = {}, browser = new Browser(service.url)) => {
    const login = await begin(browser, scope)
    const { invitationUrl } = await stateOf(browser, login)
    await respond(invitationUrl!, { action: 'present', ...answer })
    const back = await collect(browser, login)
    const code = back.searchParams.get('code')!
    const tokens = (await (await token(code)).json()) as { id_token: string; access_token: string }
    return { back, code, tokens, claims: await userinfo(tokens.access_token), browser }
  }

  return { authorizeUrl, begin, collect, token, userinfo, signIn, redirectUri, verifier }
}

export type LoginView = { state: string; reason?: string; invitationUrl?: string; matchingCode?: string; gets: string[]; app: string; attempt: number }

export const stateOf = async (browser: Browser, login: string) => (await (await browser.fetch(`${login}/state`)).json()) as LoginView

export const respond = async (invitationUrl: string, body: object) => {
  const response = await fetch(invitationUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  if (!response.ok) throw new Error(`fake wallet: ${response.status}`)
}

export const exampleClient = (port: number) => ({
  id: 'example-app',
  name: 'Example App',
  redirectUris: [`http://localhost:${port}/api/auth/callback/utopia-id`],
  scopes: ['openid', 'profile', 'citizen_number'],
})

/** examples/better-auth-client, built, signing in with this service */
export async function startExample({ port, dbName, service }: { port: number; dbName: string; service: Service }): Promise<ChildProcess> {
  const url = `http://localhost:${port}`
  const app = spawn(process.execPath, ['node_modules/next/dist/bin/next', 'start', '--port', String(port)], {
    cwd: 'examples/better-auth-client',
    stdio: ['ignore', 'ignore', 'inherit'],
    env: {
      ...process.env,
      NODE_ENV: 'production',
      PUBLIC_URL: url,
      MONGODB_URI: `${MONGO}/${dbName}`,
      BETTER_AUTH_SECRET: secret(),
      UTOPIA_ID_URL: service.url,
      UTOPIA_ID_CLIENT_ID: 'example-app',
      UTOPIA_ID_CLIENT_SECRET: service.secretOf('example-app'),
    },
  })
  for (let i = 0; i < 100 && !(await fetch(url).then((r) => r.ok, () => false)); i++) await new Promise((r) => setTimeout(r, 200))
  return app
}
