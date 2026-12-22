// The OpenID provider over HTTP, with the FAKE wallet and verifier.
import assert from 'node:assert/strict'
import { after, before, describe, test } from 'node:test'

import { createRemoteJWKSet, jwtVerify } from 'jose'
import { MongoClient } from 'mongodb'

import { Browser, client, MONGO, respond, type Service, startService, stateOf } from './helpers'

const ADA = { citizen_number: 'UT-12345678', given_name: 'Ada', family_name: 'Utopian', birth_date: '1990-02-03' }
const BOB = { citizen_number: 'UT-87654321', given_name: 'Bob', family_name: 'Utopian', birth_date: '1980-01-01' }

let service: Service
before(async () => {
  service = await startService({ port: 4171 })
})
after(() => service?.end())

describe('discovery', () => {
  test('publishes what is supported, at PUBLIC_URL whatever Host says', async () => {
    const response = await fetch(`${service.url}/.well-known/openid-configuration`, { headers: { 'x-forwarded-host': 'evil.example' } })
    const doc = await response.json()
    assert.equal(doc.issuer, service.url)
    assert.equal(doc.token_endpoint, `${service.url}/token`)
    assert.deepEqual(doc.code_challenge_methods_supported, ['S256'])
    assert.deepEqual(doc.subject_types_supported, ['pairwise'])
    assert.deepEqual(doc.id_token_signing_alg_values_supported, ['ES256'])
    assert.deepEqual(doc.response_types_supported, ['code'])
  })

  test('publishes every signing key and no private part', async () => {
    const { keys } = await (await fetch(`${service.url}/jwks`)).json()
    assert.equal(keys.length, 2)
    for (const key of keys) assert.equal(key.d, undefined)
  })
})

describe('signing in', () => {
  test('returns a signed ID token and exactly the claims asked for', async () => {
    const { back, tokens, claims } = await client(service).signIn('openid profile', { card: ADA })
    assert.equal(back.searchParams.get('state'), 'the-state')
    const { payload, protectedHeader } = await jwtVerify(tokens.id_token, createRemoteJWKSet(new URL(`${service.url}/jwks`)), {
      issuer: service.url,
      audience: 'app-one',
    })
    assert.equal(protectedHeader.alg, 'ES256')
    assert.equal(payload.nonce, 'the-nonce')
    assert.equal(payload.sub, claims.sub)
    assert.deepEqual(claims, { sub: claims.sub, given_name: 'Ada', family_name: 'Utopian' })
  })

  test('every scope returns its own claims, and one not asked for never does', async () => {
    const only = async (scope: string) => {
      const { claims, tokens } = await client(service).signIn(scope, { card: ADA })
      const idToken = JSON.parse(Buffer.from(tokens.id_token.split('.')[1], 'base64url').toString())
      for (const claim of ['given_name', 'family_name', 'birthdate', 'citizen_number', 'picture']) {
        if (!(claim in claims)) assert.equal(idToken[claim], undefined)
      }
      return Object.keys(claims).sort()
    }
    assert.deepEqual(await only('openid'), ['sub'])
    assert.deepEqual(await only('openid birthdate'), ['birthdate', 'sub'])
    assert.deepEqual(await only('openid citizen_number'), ['citizen_number', 'sub'])
    // Not offered, so ignored
    assert.deepEqual(await only('openid picture email offline_access'), ['sub'])
  })

  test('a scope the app is not registered for is refused', async () => {
    const response = await new Browser(service.url).fetch(client(service, 'app-two').authorizeUrl('openid citizen_number'))
    assert.equal(new URL(response.headers.get('location')!).searchParams.get('error'), 'invalid_scope')
  })

  test('two apps get different subjects for one citizen, even on one host', async () => {
    const one = await client(service, 'app-one').signIn('openid', { card: ADA })
    const two = await client(service, 'app-two').signIn('openid', { card: ADA })
    assert.match(one.claims.sub, /^[0-9a-f]{40}$/)
    assert.notEqual(one.claims.sub, two.claims.sub)
  })

  test('a new wallet is the same person; another citizen is not', async () => {
    const first = await client(service).signIn('openid', { card: ADA, holder: 'did:key:zOldPhone' })
    const second = await client(service).signIn('openid', { card: ADA, holder: 'did:key:zNewPhone' })
    const bob = await client(service).signIn('openid', { card: BOB, holder: 'did:key:zNewPhone' })
    assert.equal(first.claims.sub, second.claims.sub)
    assert.notEqual(first.claims.sub, bob.claims.sub)
  })

  test('the card is needed every time, and one browser can change citizen', async () => {
    const { browser, claims } = await client(service).signIn('openid', { card: ADA })
    const none = await browser.fetch(client(service).authorizeUrl('openid', { prompt: 'none' }))
    assert.equal(new URL(none.headers.get('location')!).searchParams.get('error'), 'login_required')
    const login = await client(service).begin(browser)
    assert.equal((await stateOf(browser, login)).state, 'waiting')
    const bob = await client(service).signIn('openid', { card: BOB }, browser)
    assert.notEqual(bob.claims.sub, claims.sub)
  })
})

describe('the page', () => {
  test('says who asks, what they get and the matching code', async () => {
    const browser = new Browser(service.url)
    const login = await client(service).begin(browser, 'openid profile')
    const view = await stateOf(browser, login)
    assert.equal(view.app, 'App One')
    assert.deepEqual(view.gets, ['An ID for you that only this app gets', 'Your given name', 'Your family name'])
    assert.match(view.matchingCode!, /^\d{4}$/)
    const wallet = await (await fetch(view.invitationUrl!)).text()
    assert.ok(wallet.includes(view.matchingCode!), 'the wallet shows the same code')
    assert.ok(!wallet.includes('birth_date') && !wallet.includes('portrait'), 'the wallet is not asked for more')
  })

  test('follows connected, declined and trying again', async () => {
    const browser = new Browser(service.url)
    const login = await client(service).begin(browser)
    const first = await stateOf(browser, login)
    await respond(first.invitationUrl!, { action: 'connect' })
    assert.equal((await stateOf(browser, login)).state, 'connected')
    await respond(first.invitationUrl!, { action: 'decline' })
    assert.equal((await stateOf(browser, login)).state, 'declined')
    await browser.fetch(`${login}/again`, { method: 'POST' })
    const second = await stateOf(browser, login)
    assert.equal(second.state, 'waiting')
    assert.notEqual(second.invitationUrl, first.invitationUrl)
    // The first request is over: answering it now changes nothing
    await respond(first.invitationUrl!, { action: 'present' })
    assert.equal((await stateOf(browser, login)).state, 'waiting')
  })

  test('cancelling goes back to the app with access_denied', async () => {
    const browser = new Browser(service.url)
    const login = await client(service).begin(browser)
    const { location } = await (await browser.fetch(`${login}/cancel`, { method: 'POST' })).json()
    const back = await browser.fetch(location)
    assert.equal(new URL(back.headers.get('location')!).searchParams.get('error'), 'access_denied')
  })
})

describe('refusals', () => {
  test('missing PKCE, and plain PKCE', async () => {
    const without = await new Browser(service.url).fetch(
      client(service).authorizeUrl('openid', { code_challenge: undefined, code_challenge_method: undefined }),
    )
    assert.equal(new URL(without.headers.get('location')!).searchParams.get('error'), 'invalid_request')
    const plain = await new Browser(service.url).fetch(client(service).authorizeUrl('openid', { code_challenge_method: 'plain' }))
    assert.equal(new URL(plain.headers.get('location')!).searchParams.get('error'), 'invalid_request')
  })

  test('an altered redirect URI: shown here, never redirected to', async () => {
    for (const uri of [
      'https://one.example/callback/',
      'https://one.example/callback?next=1',
      'https://evil.example/callback',
      'http://one.example/callback',
      'https://ONE.example/callback',
    ]) {
      const response = await new Browser(service.url).fetch(client(service).authorizeUrl('openid', { redirect_uri: uri }))
      assert.equal(response.status, 400, uri)
      assert.equal(response.headers.get('location'), null, uri)
    }
  })

  test('a wrong verifier, a missing one, another redirect URI, a wrong secret, another app', async () => {
    const app = client(service)
    const code = async () => {
      const browser = new Browser(service.url)
      const login = await app.begin(browser)
      await respond((await stateOf(browser, login)).invitationUrl!, { action: 'present' })
      return (await app.collect(browser, login)).searchParams.get('code')!
    }
    for (const change of [
      { code_verifier: 'x'.repeat(43) },
      { code_verifier: undefined },
      { redirect_uri: 'https://one.example/two' },
      { client_secret: 'wrong' },
      { client_id: 'app-two', client_secret: service.secretOf('app-two') },
    ]) {
      const response = await app.token(await code(), change)
      assert.ok(response.status === 400 || response.status === 401, JSON.stringify(change))
      assert.equal((await response.json()).access_token, undefined)
    }
  })

  test('a replayed code, which also ends the first token', async () => {
    const app = client(service)
    const { code, tokens } = await app.signIn('openid')
    const again = await app.token(code)
    assert.equal(again.status, 400)
    assert.equal((await again.json()).error, 'invalid_grant')
    assert.equal((await app.userinfo(tokens.access_token)).error, 'invalid_token')
  })

  test('one code sent many times at once is exchanged at most once', async () => {
    const app = client(service)
    const browser = new Browser(service.url)
    const login = await app.begin(browser)
    await respond((await stateOf(browser, login)).invitationUrl!, { action: 'present' })
    const code = (await app.collect(browser, login)).searchParams.get('code')!
    const answers = await Promise.all(Array.from({ length: 8 }, () => app.token(code)))
    assert.ok(answers.filter((r) => r.ok).length <= 1)
  })

  test('revoked and expired cards, with the reason', async () => {
    for (const [standing, words] of [
      ['revoked', /has been revoked/],
      ['expired', /has expired/],
    ] as const) {
      const browser = new Browser(service.url)
      const login = await client(service).begin(browser)
      await respond((await stateOf(browser, login)).invitationUrl!, { action: 'present', standing })
      const view = await stateOf(browser, login)
      assert.equal(view.state, 'refused')
      assert.match(view.reason!, words)
      assert.equal((await browser.fetch(`${login}/complete`, { method: 'POST' })).status, 409)
    }
  })

  test('a replayed presentation: the same request answered twice signs in once', async () => {
    const app = client(service)
    const browser = new Browser(service.url)
    const login = await app.begin(browser)
    const { invitationUrl } = await stateOf(browser, login)
    await respond(invitationUrl!, { action: 'present', card: ADA })
    await respond(invitationUrl!, { action: 'present', card: BOB })
    const code = (await app.collect(browser, login)).searchParams.get('code')!
    const { access_token } = await (await app.token(code)).json()
    assert.equal((await app.userinfo(access_token)).sub, (await app.signIn('openid', { card: ADA })).claims.sub)
  })
})

describe('only the browser that started it', () => {
  test('another browser with the link sees nothing and finishes nothing', async () => {
    const app = client(service)
    const mine = new Browser(service.url)
    const other = new Browser(service.url)
    await app.begin(other) // it has a login of its own
    const login = await app.begin(mine)
    const { invitationUrl } = await stateOf(mine, login)
    await respond(invitationUrl!, { action: 'present' })
    for (const step of ['state', 'complete', 'again', 'cancel']) {
      const response = await other.fetch(`${login}/${step}`, { method: step === 'state' ? 'GET' : 'POST' })
      assert.equal(response.status, 403, step)
    }
    assert.equal((await stateOf(mine, login)).state, 'verified')
    // Another site can't make my browser finish either
    const forged = await mine.fetch(`${login}/complete`, { method: 'POST', headers: { origin: 'https://evil.example' } })
    assert.equal(forged.status, 403)
  })
})

test('stores no portrait, and only the fields the app asked for', async () => {
  const portrait = 'data:image/jpeg;base64,SECRETPORTRAIT'
  await client(service).signIn('openid', { card: { ...ADA, given_name: 'Zebedee', portrait } })
  const mongo = await new MongoClient(MONGO).connect()
  const db = mongo.db(service.dbName)
  let everything = ''
  for (const { name } of await db.listCollections().toArray()) everything += JSON.stringify(await db.collection(name).find().toArray())
  await mongo.close()
  assert.ok(everything.includes(ADA.citizen_number))
  assert.ok(!everything.includes('SECRETPORTRAIT'))
  assert.ok(!everything.includes('Zebedee'))
})
