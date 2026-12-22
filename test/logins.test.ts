// The login steps against MongoDB, with a wallet and a verifier made up in the test.
import assert from 'node:assert/strict'
import { after, before, beforeEach, test } from 'node:test'

import { type Db, MongoClient } from 'mongodb'

import { createLogins, type Logins } from '../lib/logins'
import type { VerificationReport } from '../lib/verifier'
import { MONGO } from './helpers'

const TYPE = 'https://citizens.utopia-world.dev/credentials/CitizenCard/v1'
const good = (disclosed: Record<string, unknown> = { citizen_number: 'UT-12345678' }): VerificationReport => ({
  verified: true,
  holder: 'did:key:z1',
  credentials: [{ verified: true, disclosed }],
  errors: [],
})

let mongo: MongoClient
let db: Db
let report: () => VerificationReport | Promise<VerificationReport>
let asked: { challenge: string; domain: string; expectedTypes: string[] }[]
let n = 0
let nextChallenge: string | undefined

function make(requestSeconds = 600): Logins {
  const logins = createLogins({
    db,
    domain: 'id.utopia-world.dev',
    citizenCardType: TYPE,
    requestSeconds,
    appName: () => 'App',
    verifier: {
      async verifyPresentation(request) {
        asked.push(request)
        return report()
      },
    },
  })
  logins.useWallet({
    isConnected: async () => false,
    async requestPresentation() {
      n++
      return { id: `exchange-${n}`, invitationUrl: 'https://x', challenge: nextChallenge ?? `challenge-${n}` }
    },
  })
  return logins
}

const open = (logins: Logins, scopes = ['openid']) => logins.open({ interaction: `i-${++n}`, clientId: 'app', scopes })
const answer = (id: string, challenge: string, domain = 'id.utopia-world.dev') => ({ id, presentation: {}, challenge, domain })
const now = async (logins: Logins, interaction: string) => {
  const login = await logins.open({ interaction, clientId: 'app', scopes: ['openid'] })
  return { state: logins.stateOf(login), reason: logins.reasonOf(login), login }
}

before(async () => {
  mongo = await new MongoClient(MONGO).connect()
  db = mongo.db('utopia_id_test_logins')
})
beforeEach(async () => {
  await db.dropDatabase()
  report = () => good()
  asked = []
  nextChallenge = undefined
})
after(async () => {
  await db.dropDatabase()
  await mongo.close()
})

test('accepts a verified card, checked for our domain and type', async () => {
  const logins = make()
  const login = await open(logins)
  await logins.onResult(answer(login.exchangeId!, login.challenge!))
  assert.equal((await now(logins, login.interaction)).state, 'verified')
  assert.deepEqual(asked, [{ presentation: {}, challenge: login.challenge, domain: 'id.utopia-world.dev', expectedTypes: [TYPE] }])
})

test('refuses on anything but verified: true', async () => {
  const logins = make()
  for (const [i, answered] of [
    { ...good(), verified: false },
    { ...good(), verified: 'true' },
    { ...good(), verified: undefined },
    {},
    null,
    { ...good(), credentials: [] },
    { ...good(), credentials: [...good().credentials!, ...good().credentials!] },
    { ...good(), holder: undefined },
    good({}),
    good({ citizen_number: 12345678 }),
    good({ citizen_number: 'UT-1' }),
  ].entries()) {
    report = () => answered as VerificationReport
    const login = await open(logins)
    await logins.onResult(answer(login.exchangeId!, login.challenge!))
    const after = await now(logins, login.interaction)
    assert.equal(after.state, 'refused', JSON.stringify(answered))
    assert.ok(after.reason)
    assert.equal(await logins.complete(login.interaction, 1), null)
  }
})

test('an unreachable verifier or status list is a refusal that says to try later', async () => {
  const logins = make()
  report = () => {
    throw new Error('down')
  }
  const down = await open(logins)
  await logins.onResult(answer(down.exchangeId!, down.challenge!))
  assert.match((await now(logins, down.interaction)).reason!, /right now/)

  report = () => ({ verified: false, credentials: [{ errors: [{ stage: 'status', status: 'indeterminate', code: 'STATUS_LIST_UNREACHABLE' }] }] })
  const unknown = await open(logins)
  await logins.onResult(answer(unknown.exchangeId!, unknown.challenge!))
  assert.match((await now(logins, unknown.interaction)).reason!, /right now/)
})

test('a presentation replayed into a later login is refused before the verifier is asked', async () => {
  nextChallenge = 'same' // even if the wallet connection were to repeat a challenge
  const logins = make()
  const first = await open(logins)
  await logins.onResult(answer(first.exchangeId!, first.challenge!))
  const second = await open(logins)
  await logins.onResult(answer(second.exchangeId!, second.challenge!))
  assert.match((await now(logins, second.interaction)).reason!, /used before/)
  assert.equal(asked.length, 1)
})

test('a challenge we did not ask for, or another domain, is refused', async () => {
  const logins = make()
  const wrong = await open(logins)
  await logins.onResult(answer(wrong.exchangeId!, 'made-up'))
  assert.equal((await now(logins, wrong.interaction)).state, 'refused')
  const elsewhere = await open(logins)
  await logins.onResult(answer(elsewhere.exchangeId!, elsewhere.challenge!, 'store.utopia-world.dev'))
  assert.equal((await now(logins, elsewhere.interaction)).state, 'refused')
  assert.equal(asked.length, 0)
})

test('an unknown exchange and an expired request change nothing', async () => {
  const logins = make(1)
  await logins.onResult(answer('nobody', 'c'))
  const login = await open(logins)
  await new Promise((resolve) => setTimeout(resolve, 1100))
  await logins.onResult(answer(login.exchangeId!, login.challenge!))
  assert.equal((await now(logins, login.interaction)).state, 'expired')
  assert.equal(asked.length, 0)
})

test('the same answer delivered many times at once is checked once', async () => {
  const logins = make()
  const login = await open(logins)
  await Promise.all(Array.from({ length: 10 }, () => logins.onResult(answer(login.exchangeId!, login.challenge!))))
  assert.equal(asked.length, 1)
  assert.equal((await now(logins, login.interaction)).state, 'verified')
})

test('two tabs opening one login make one request', async () => {
  const logins = make()
  const all = await Promise.all(Array.from({ length: 6 }, () => logins.open({ interaction: 'tabs', clientId: 'app', scopes: ['openid'] })))
  assert.equal(new Set(all.map((login) => login._id)).size, 1)
  assert.equal(await db.collection('logins').countDocuments(), 1)
})

test('keeps only the needed fields, and deletes them when the login ends', async () => {
  const logins = make()
  report = () => good({ citizen_number: 'UT-12345678', given_name: 'Ada', portrait: 'data:' })
  const login = await open(logins)
  await logins.onResult(answer(login.exchangeId!, login.challenge!))
  assert.deepEqual((await now(logins, login.interaction)).login.card, { citizen_number: 'UT-12345678' })
  await db.collection('logins').updateMany({}, { $set: { expiresAt: new Date(Date.now() - 1000) } })
  assert.equal(await logins.complete(login.interaction, 1), null)
  await logins.sweep()
  assert.equal(await db.collection('logins').countDocuments({ card: { $exists: true } }), 0)
})

test('a check cut short by a restart shows as interrupted and can be tried again', async () => {
  const logins = make()
  const login = await open(logins)
  await db.collection('logins').updateOne({ exchangeId: login.exchangeId }, { $set: { state: 'checking', stateAt: new Date(Date.now() - 61_000) } })
  const stuck = await now(logins, login.interaction)
  assert.equal(stuck.state, 'refused')
  assert.match(stuck.reason!, /interrupted/)
  const again = await logins.open({ interaction: login.interaction, clientId: 'app', scopes: ['openid'], again: true })
  assert.equal(again.state, 'waiting')
  assert.equal(again.attempt, 2)
})
