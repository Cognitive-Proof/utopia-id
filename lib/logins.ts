// One document per attempt to sign in. Everything about a pending login is here, so a restart, or another instance,
// picks up where the last one stopped. Every step is one atomic update of one document.
//
//   starting → waiting → connected → checking → verified → completed
//                 └──────────┴→ declined     └→ refused
import { createHmac, randomInt } from 'node:crypto'

import type { Collection, Db } from 'mongodb'

import { type CardField, fieldsFor } from './scopes'
import type { PresentationResult, Wallet } from './wallet'
import type { VerificationReport, Verifier } from './verifier'

export type LoginState = 'starting' | 'waiting' | 'connected' | 'checking' | 'verified' | 'completed' | 'declined' | 'refused' | 'expired'

export type Login = {
  /** <interaction>.<attempt>. Also oidc-provider's account id for this one login; never leaves the service */
  _id: string
  interaction: string
  attempt: number
  clientId: string
  scopes: string[]
  state: Exclude<LoginState, 'expired'>
  stateAt: Date
  /** Why it was refused, in words for the citizen */
  reason?: string
  matchingCode: string
  exchangeId?: string
  invitationUrl?: string
  challenge?: string
  /** Only the fields the app's scopes need, and the citizen number. Gone when the document expires. */
  card?: Partial<Record<CardField, string>>
  expiresAt: Date
}

type Options = {
  db: Db
  verifier: Verifier
  domain: string
  citizenCardType: string
  requestSeconds: number
  appName(clientId: string): string
}

const STARTING_MS = 20_000 // a start that takes longer was interrupted
const CHECKING_MS = 60_000 // and so was a check
const COMPLETE_SECONDS = 120 // from verified until the browser must have picked it up
/** From sign-in until the citizen's data is deleted: as long as the code and the access token can be used */
export const SESSION_SECONDS = 600

const INTERRUPTED = 'The check was interrupted. Try again.'

const seconds = (n: number) => new Date(Date.now() + n * 1000)
const isDuplicate = (error: unknown) => (error as { code?: number }).code === 11000

export function createLogins(options: Options) {
  const logins: Collection<Login> = options.db.collection<Login>('logins')
  // Challenges that have been answered, kept longer than any request lives: each one counts once
  const used = options.db.collection<{ _id: string; expiresAt: Date }>('used_challenges')
  let wallet: Wallet

  const move = (filter: object, set: Partial<Login>, unset?: Record<string, ''>) =>
    logins.findOneAndUpdate(
      { ...filter, expiresAt: { $gt: new Date() } },
      { $set: { ...set, stateAt: new Date() }, ...(unset ? { $unset: unset } : {}) },
      { returnDocument: 'after' },
    )

  async function begin(login: Login): Promise<Login> {
    const app = options.appName(login.clientId)
    const request = await wallet.requestPresentation({
      domain: options.domain,
      query: [
        {
          type: options.citizenCardType,
          reveal: fieldsFor(login.scopes).map((field) => `/credentialSubject/${field}`),
          reason: `Sign in to ${app} with Utopia ID. Only continue if your browser shows the code ${login.matchingCode}.`,
        },
      ],
    })
    const waiting = await move(
      { _id: login._id, state: 'starting', stateAt: login.stateAt },
      {
        state: 'waiting',
        exchangeId: request.id,
        invitationUrl: request.invitationUrl,
        challenge: request.challenge,
        expiresAt: seconds(options.requestSeconds),
      },
    )
    return waiting ?? (await latest(login.interaction))!
  }

  const latest = (interaction: string) => logins.findOne({ interaction }, { sort: { attempt: -1 } })

  /** The current attempt for this browser's interaction, starting the first one, or `again` a new one, if needed. */
  async function open(request: { interaction: string; clientId: string; scopes: string[]; again?: boolean }): Promise<Login> {
    const current = await latest(request.interaction)
    if (current) {
      const state = stateOf(current)
      if (state === 'starting' && Date.now() - current.stateAt.getTime() > STARTING_MS) {
        // The instance that was starting it stopped: take over
        const taken = await move({ _id: current._id, state: 'starting', stateAt: current.stateAt }, { state: 'starting' })
        return taken ? begin(taken) : (await latest(request.interaction))!
      }
      const over = state === 'declined' || state === 'refused' || state === 'expired'
      if (!request.again || !over) return current
    }
    const attempt = (current?.attempt ?? 0) + 1
    const login: Login = {
      _id: `${request.interaction}.${attempt}`,
      interaction: request.interaction,
      attempt,
      clientId: request.clientId,
      scopes: request.scopes,
      state: 'starting',
      stateAt: new Date(),
      matchingCode: String(randomInt(10_000)).padStart(4, '0'),
      expiresAt: seconds(options.requestSeconds),
    }
    try {
      await logins.insertOne(login)
    } catch (error) {
      if (isDuplicate(error)) return (await latest(request.interaction))! // two tabs at once: one attempt
      throw error
    }
    try {
      return await begin(login)
    } catch (error) {
      console.error('could not ask for a presentation:', (error as Error).message)
      return (await refuse(login._id, 'starting', 'Utopia ID could not reach the wallet service. Try again.')) ?? login
    }
  }

  const refuse = (_id: string, state: Login['state'], reason: string) => move({ _id, state }, { state: 'refused', reason }, { card: '' })

  /** For the page: a waiting login moves on once a wallet has taken the invitation */
  async function follow(login: Login): Promise<Login> {
    if (stateOf(login) !== 'waiting' || !(await wallet.isConnected(login.exchangeId!))) return login
    return (await move({ _id: login._id, state: 'waiting' }, { state: 'connected' })) ?? (await latest(login.interaction))!
  }

  async function onResult(result: PresentationResult) {
    const answerable = { exchangeId: result.id, state: { $in: ['waiting', 'connected'] } }
    if ('declined' in result) {
      await move(answerable, { state: 'declined' })
      return
    }
    if ('failed' in result) {
      await move(answerable, { state: 'refused', reason: 'Your wallet could not answer the request.' })
      return
    }
    // Unknown, already answered, or expired: nothing matches, and nothing happens
    const login = await move(answerable, { state: 'checking' })
    if (!login) {
      console.warn('ignored a presentation: its request is unknown, already answered or expired')
      return
    }
    try {
      const outcome = await check(login, result)
      if ('reason' in outcome) await refuse(login._id, 'checking', outcome.reason)
      else await move({ _id: login._id, state: 'checking' }, { state: 'verified', card: outcome.card, expiresAt: seconds(COMPLETE_SECONDS) })
    } catch (error) {
      console.error('could not check a presentation:', (error as Error).message)
      await refuse(login._id, 'checking', 'Your card could not be checked right now. Try again in a few minutes.')
    }
  }

  async function check(
    login: Login,
    result: Extract<PresentationResult, { challenge: string }>,
  ): Promise<{ card: Login['card'] } | { reason: string }> {
    const mismatch = { reason: 'The answer from your wallet does not belong to this request.' }
    if (!login.challenge || result.challenge !== login.challenge) return mismatch
    if (result.domain !== options.domain) return mismatch
    try {
      await used.insertOne({ _id: result.challenge, expiresAt: seconds(options.requestSeconds * 6) })
    } catch (error) {
      if (isDuplicate(error)) return { reason: 'This answer has been used before.' }
      throw error
    }
    const report = await options.verifier.verifyPresentation({
      presentation: result.presentation,
      challenge: result.challenge,
      domain: options.domain, // ours, whatever the answer said
      expectedTypes: [options.citizenCardType],
    })
    if (report?.verified !== true) return { reason: explain(report) }
    // One card: with two, it would be unclear whose number counts
    const credentials = report.credentials ?? []
    if (credentials.length !== 1 || !report.holder) return { reason: 'Show one Citizen Card.' }
    const disclosed = credentials[0].disclosed ?? {}
    const card: Login['card'] = {}
    for (const field of fieldsFor(login.scopes)) {
      const value = disclosed[field]
      if (typeof value !== 'string' || !value) return { reason: `Your wallet did not show your ${field.replace(/_/g, ' ')}.` }
      card[field] = value
    }
    if (!/^UT-\d{8}$/.test(card.citizen_number!)) return { reason: 'The citizen number on this card is not valid.' }
    return { card }
  }

  /** Hands a verified login to the browser that started it. Safe to repeat until that browser has gone back to the app. */
  const complete = (interaction: string, attempt: number) =>
    move({ _id: `${interaction}.${attempt}`, state: { $in: ['verified', 'completed'] } }, { state: 'completed', expiresAt: seconds(SESSION_SECONDS) })

  /** What the browser is told: a stopped check or a lapsed request shows as what it is */
  function stateOf(login: Login): LoginState {
    if (login.state === 'checking' && Date.now() - login.stateAt.getTime() > CHECKING_MS) return 'refused'
    if (login.expiresAt <= new Date() && !['declined', 'refused'].includes(login.state)) return 'expired'
    return login.state
  }

  return {
    follow,
    onResult,
    open,
    complete,
    stateOf,
    reasonOf: (login: Login) => login.reason ?? (stateOf(login) === 'refused' ? INTERRUPTED : undefined),
    signedIn: (id: string) => logins.findOne({ _id: id, state: 'completed', expiresAt: { $gt: new Date() } }),
    useWallet: (w: Wallet) => {
      wallet = w
    },
    async createIndexes() {
      await logins.createIndex({ interaction: 1, attempt: -1 })
      await logins.createIndex({ exchangeId: 1 })
    },
    sweep: async () => {
      // Expired attempts stay a little longer without any card data, so the page can say "expired"
      const now = new Date()
      await logins.updateMany({ expiresAt: { $lt: now }, card: { $exists: true } }, { $unset: { card: '' } })
      await logins.deleteMany({ expiresAt: { $lt: new Date(now.getTime() - 3600_000) } })
      await used.deleteMany({ expiresAt: { $lt: now } })
    },
  }
}

export type Logins = ReturnType<typeof createLogins>

/** A verifier's refusal in words for the citizen. The codes go to the log, never the card's contents. */
export function explain(report: VerificationReport | undefined): string {
  const errors = [
    report?.presentation,
    ...(report?.errors ?? []),
    ...(report?.credentials ?? []).flatMap((credential) => credential.errors ?? []),
  ].filter((error) => error !== undefined && error.status !== 'skipped' && (error.code || (error.status && error.status !== 'pass')))
  const codes = errors.map((error) => error!.code ?? error!.status)
  console.warn('presentation refused:', codes.join(', ') || 'no code')
  if (codes.includes('CREDENTIAL_REVOKED')) return 'This Citizen Card has been revoked.'
  if (codes.includes('CREDENTIAL_EXPIRED')) return 'This Citizen Card has expired.'
  if (codes.includes('ISSUER_NOT_AUTHORIZED')) return 'This card was not issued by an office allowed to issue Citizen Cards.'
  if (errors.length && errors.every((error) => error!.status === 'indeterminate')) {
    return 'Your card could not be checked right now. Try again in a few minutes.'
  }
  return 'This Citizen Card could not be verified.'
}

/** The citizen's subject at one app: always the same there, unrelated anywhere else, and lowercase so it survives in an email. */
export const subjectFor = (secret: string, citizenNumber: string, clientId: string) =>
  createHmac('sha256', secret).update(`${citizenNumber}\n${clientId}`).digest('hex').slice(0, 40)
