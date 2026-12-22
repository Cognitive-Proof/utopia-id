// One process: Express serves the OpenID endpoints (oidc-provider), the login page's API and the wallet connection, and
// hands every other request to Next.js.
import express, { type NextFunction, type Request, type Response } from 'express'
import { MongoClient } from 'mongodb'
import next from 'next'
import QRCode from 'qrcode'

import { loadConfig } from './lib/config'
import { createLogins, type Login } from './lib/logins'
import { createProvider } from './lib/provider'
import { saysFor } from './lib/scopes'
import { httpVerifier, type Verifier } from './lib/verifier'
import type { Wallet, WalletHandlers } from './lib/wallet'

const config = loadConfig()
const mongo = await new MongoClient(config.mongoUri).connect()
const db = mongo.db()

const app = express()
app.disable('x-powered-by')
app.get('/health', (_req, res) => res.type('text/plain').send('ok'))
app.use((_req, res, nextStep) => {
  res.set({
    'X-Frame-Options': 'DENY',
    'Content-Security-Policy': "frame-ancestors 'none'; base-uri 'none'; object-src 'none'",
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    ...(config.production ? { 'Strict-Transport-Security': 'max-age=31536000' } : {}),
  })
  nextStep()
})

// The wallet and the verifier: the real ones, or the labelled fakes that loadConfig refuses in production
let verifier: Verifier
let openWallet: (handlers: WalletHandlers) => Promise<Wallet>
if (config.fakes) {
  console.warn('*** UTOPIA_ID_FAKES: the wallet and the verifier are FAKE. Anyone can sign in as anyone. ***')
  // Named at run time: the image is built without this folder
  const folder: string = './test/fakes/index.ts'
  const fakes = (await import(folder)) as {
    fakeVerifier(): Verifier
    fakeWallet(options: { app: typeof app; db: typeof db; publicUrl: string; handlers: WalletHandlers }): Promise<Wallet>
  }
  verifier = fakes.fakeVerifier()
  openWallet = (handlers) => fakes.fakeWallet({ app, db, publicUrl: config.publicUrl, handlers })
} else {
  const { kitWallet } = await import('./lib/kit-wallet')
  verifier = httpVerifier(config.verifierUrl!)
  openWallet = (handlers) => kitWallet({ app, db, publicUrl: config.publicUrl, walletKey: config.walletKey!, citizenCardType: config.citizenCardType, handlers })
}

const appName = (clientId: string) => config.clients.find((client) => client.id === clientId)?.name ?? clientId
const logins = createLogins({
  db,
  verifier,
  domain: config.domain,
  citizenCardType: config.citizenCardType,
  requestSeconds: config.requestSeconds,
  appName,
})
const { provider, store, interactionOf, finish, cancel } = createProvider(config, db, logins)
await Promise.all([logins.createIndexes(), store.createIndexes()])
const wallet = await openWallet({ onResult: logins.onResult })
logins.useWallet(wallet)

// Reads already treat expired documents as gone; this deletes them. On start and with new logins, so that it also
// happens on a service that scales to zero.
let swept = 0
const sweep = () => {
  if (Date.now() - swept < 60_000) return
  swept = Date.now()
  Promise.all([logins.sweep(), store.sweep(), wallet.forgetBefore?.(new Date(Date.now() - 3600_000))]).catch((error) => console.error('sweep failed:', error.message))
}
sweep()
setInterval(sweep, 60_000).unref()

// oidc-provider builds its URLs from these: always PUBLIC_URL, never what the client sent
const publicUrl = new URL(config.publicUrl)
const oidc = provider.callback()
app.use((req, res, nextStep) => {
  if (!/^\/(authorize(\/[\w-]+)?|token|userinfo|jwks|\.well-known\/openid-configuration)$/.test(req.path)) return nextStep()
  req.headers['x-forwarded-proto'] = publicUrl.protocol.slice(0, -1)
  req.headers['x-forwarded-host'] = publicUrl.host
  void oidc(req, res)
})

// The login page's API. It lives under /login/<uid>, the path of the cookie that ties a login to the browser that
// started it: a copied link or QR code opens nothing here.
type LoginRequest = Request & { interaction: NonNullable<Awaited<ReturnType<typeof interactionOf>>> }
async function thisBrowser(req: Request, res: Response, nextStep: NextFunction) {
  res.set('Cache-Control', 'no-store')
  if (req.method !== 'GET' && req.headers.origin !== config.publicUrl) {
    res.status(403).json({ error: 'wrong_origin' })
    return
  }
  const interaction = await interactionOf(req, res)
  if (!interaction) {
    res.status(403).json({ error: 'not_this_browser' })
    return
  }
  ;(req as LoginRequest).interaction = interaction
  nextStep()
}

async function view(login: Login) {
  const state = logins.stateOf(login)
  const open = state === 'waiting' || state === 'connected'
  return {
    app: appName(login.clientId),
    gets: saysFor(login.scopes),
    numberStaysHere: !login.scopes.includes('citizen_number'),
    state,
    attempt: login.attempt,
    reason: logins.reasonOf(login),
    ...(open
      ? {
          matchingCode: login.matchingCode,
          invitationUrl: login.invitationUrl,
          // An invitation is long, so the code is dense: SVG stays sharp at any size
          qr: `data:image/svg+xml,${encodeURIComponent(await QRCode.toString(login.invitationUrl!, { type: 'svg', margin: 2, errorCorrectionLevel: 'L' }))}`,
          expiresAt: login.expiresAt,
        }
      : {}),
  }
}

const openLogin = (req: Request, again = false) => {
  const { uid, clientId, scopes } = (req as LoginRequest).interaction
  return logins.open({ interaction: uid, clientId, scopes, again })
}

app.get('/login/:uid/state', thisBrowser, async (req, res) => {
  sweep()
  res.json(await view(await logins.follow(await openLogin(req))))
})

app.post('/login/:uid/again', thisBrowser, async (req, res) => {
  res.json(await view(await openLogin(req, true)))
})

app.post('/login/:uid/complete', thisBrowser, async (req, res) => {
  const current = await openLogin(req)
  const login = await logins.complete(current.interaction, current.attempt)
  if (!login) {
    res.status(409).json({ error: 'not_signed_in' })
    return
  }
  res.json({ location: await finish(req, res, { id: login._id, clientId: login.clientId, scopes: login.scopes }) })
})

app.post('/login/:uid/cancel', thisBrowser, async (req, res) => {
  res.json({ location: await cancel(req, res) })
})

const nextApp = next({ dev: process.env.NODE_ENV === 'development' })
await nextApp.prepare()
const handle = nextApp.getRequestHandler()
app.all('/{*splat}', (req, res) => handle(req, res))

app.use((error: Error, _req: Request, res: Response, _next: NextFunction) => {
  console.error('request failed:', error.message)
  if (!res.headersSent) res.status(500).json({ error: 'server_error' })
})

const server = app.listen(config.port, () => console.log(`Utopia ID on ${config.publicUrl} (listening on :${config.port})`))

const shutdown = async () => {
  server.close()
  await wallet.close?.().catch(() => undefined)
  await mongo.close().catch(() => undefined)
  process.exit(0)
}
process.on('SIGTERM', shutdown)
process.on('SIGINT', shutdown)
