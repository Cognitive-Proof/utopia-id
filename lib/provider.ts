// The OpenID provider: oidc-provider, with everything we don't use turned off.
import type { Db } from 'mongodb'
import Provider, { type Configuration, interactionPolicy } from 'oidc-provider'

import type { Config } from './config'
import { type Logins, SESSION_SECONDS, subjectFor } from './logins'
import { oidcStore } from './oidc-store'
import { claimsFor, knownScopes, SCOPES } from './scopes'

/** How long the login page may stay open, over any number of attempts */
const INTERACTION_SECONDS = 3600

const escape = (text: string) => text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)

export function createProvider(config: Config, db: Db, logins: Logins) {
  const store = oidcStore(db)

  // Every sign-in needs the card again: a session from an earlier one never counts
  const policy = interactionPolicy.base()
  policy.get('login')!.checks.add(
    new interactionPolicy.Check('card_every_time', 'the Citizen Card must be presented', (ctx) => !ctx.oidc.result?.login),
  )

  const configuration: Configuration = {
    adapter: store.Adapter,
    clients: config.clients.map((client) => ({
      client_id: client.id,
      client_name: client.name,
      client_secret: client.secret,
      redirect_uris: client.redirectUris,
      scope: client.scopes.join(' '),
      grant_types: ['authorization_code'],
      response_types: ['code'],
      subject_type: 'pairwise',
      token_endpoint_auth_method: 'client_secret_post',
      id_token_signed_response_alg: 'ES256',
    })),
    jwks: { keys: config.signingKeys },
    cookies: {
      keys: config.cookieKeys,
      names: { interaction: 'utopia_id_login', resume: 'utopia_id_resume', session: 'utopia_id_session' },
      short: { httpOnly: true, sameSite: 'lax', signed: true },
      long: { httpOnly: true, sameSite: 'lax', signed: true },
    },
    scopes: Object.keys(SCOPES),
    claims: Object.fromEntries(
      Object.entries(SCOPES).map(([scope, { claims }]) => [scope, scope === 'openid' ? ['sub'] : Object.keys(claims)]),
    ),
    responseTypes: ['code'],
    subjectTypes: ['pairwise'],
    clientAuthMethods: ['client_secret_post'],
    enabledJWA: { idTokenSigningAlgValues: ['ES256'] },
    pkce: { required: () => true },
    features: {
      devInteractions: { enabled: false },
      rpInitiatedLogout: { enabled: false }, // nothing to log out of: there is no Utopia ID session
      resourceIndicators: { enabled: false },
    },
    routes: { authorization: '/authorize', token: '/token', userinfo: '/userinfo', jwks: '/jwks' },
    interactions: { policy, url: (_ctx, interaction) => `/login/${interaction.uid}` },
    ttl: {
      Interaction: INTERACTION_SECONDS,
      AuthorizationCode: 60,
      AccessToken: SESSION_SECONDS - 60,
      IdToken: SESSION_SECONDS,
      Grant: SESSION_SECONDS,
      Session: SESSION_SECONDS,
    },
    expiresWithSession: () => false,
    issueRefreshToken: () => false,
    // An "account" is one login: what the card showed, until the login expires
    async findAccount(_ctx, id) {
      const login = await logins.signedIn(id)
      if (!login?.card) return undefined
      return { accountId: id, claims: async () => ({ sub: id, ...claimsFor(login.scopes, login.card!) }) }
    },
    async pairwiseIdentifier(_ctx, id, client) {
      const login = await logins.signedIn(id)
      if (!login?.card?.citizen_number || login.clientId !== client.clientId) throw new Error('no such login')
      return subjectFor(config.subjectSecret, login.card.citizen_number, client.clientId)
    },
    renderError(ctx, out) {
      ctx.type = 'html'
      ctx.body = `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>Utopia ID</title><body style="font:16px/1.5 system-ui;max-width:34rem;margin:4rem auto;padding:0 1rem">
<h1>This sign-in can't continue</h1><p>${escape(out.error_description ?? out.error)}</p>
<p>Go back to the app and start again.</p><p><small>${escape(out.error)}</small></p></body></html>`
    },
  }

  const provider = new Provider(config.publicUrl, configuration)
  provider.proxy = true // server.ts sets the forwarded headers from PUBLIC_URL, whatever the client sent
  provider.on('server_error', (_ctx, error) => console.error('server error:', error.message))

  // The library needs a session to finish a sign-in. Once it has, drop it.
  provider.use(async (ctx, next) => {
    await next()
    const session = ctx.oidc?.session
    if (session?.accountId) {
      await session.destroy()
      ctx.cookies.set(provider.cookieName('session'), null, { httpOnly: true, sameSite: 'lax', signed: true, overwrite: true })
    }
  })

  /** The login this browser started, or undefined in any other browser: the cookie names the interaction and is signed. */
  async function interactionOf(req: import('express').Request, res: import('express').Response) {
    try {
      const interaction = await provider.interactionDetails(req, res)
      if (interaction.uid !== req.params.uid || interaction.prompt.name !== 'login') return undefined
      return {
        uid: interaction.uid,
        clientId: String(interaction.params.client_id),
        scopes: knownScopes(interaction.params.scope as string | undefined),
      }
    } catch {
      return undefined
    }
  }

  /** Tells the library who signed in and what they agreed to show. Returns where the browser goes next. */
  async function finish(req: import('express').Request, res: import('express').Response, login: { id: string; clientId: string; scopes: string[] }) {
    const grant = new provider.Grant({ accountId: login.id, clientId: login.clientId })
    grant.addOIDCScope(login.scopes.join(' '))
    const grantId = await grant.save()
    return provider.interactionResult(
      req,
      res,
      { login: { accountId: login.id, remember: false, amr: ['pop'] }, consent: { grantId } },
      { mergeWithLastSubmission: false },
    )
  }

  const cancel = (req: import('express').Request, res: import('express').Response) =>
    provider.interactionResult(req, res, { error: 'access_denied', error_description: 'The sign-in was cancelled' }, { mergeWithLastSubmission: false })

  return { provider, store, interactionOf, finish, cancel }
}
