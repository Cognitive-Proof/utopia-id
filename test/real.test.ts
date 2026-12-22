// The REAL DIDComm kit, its headless wallet and the REAL verifier, from the sibling folders. Not real: the Citizenship
// Office is a small stand-in made with the kit, its certificate comes from a throwaway CA, the citizenship registry
// (TRQP) always says yes, and the published hosts are mapped to this machine. The card's context and shape are the
// Office's own files (utopia-citizenship/vocab).
import assert from 'node:assert/strict'
import type { ChildProcess } from 'node:child_process'
import { createHash, createPrivateKey, webcrypto } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import type { Server } from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { after, before, describe, test } from 'node:test'

import express from 'express'
import { MongoClient } from 'mongodb'
import { chromium } from 'playwright'

import { Browser, client, CLIENTS, dropDatabase, exampleClient, MONGO, secret, type Service, startExample, startService, stateOf } from './helpers'

const VERIFIER_DIR = path.resolve(process.env.VERIFIER_DIR ?? ['../credential-verifying-service-v2', '../credential-verifying-service'].find((d) => existsSync(`${d}/src/presentation.ts`)) ?? 'none')
const missing = [
  !existsSync('node_modules/@utopia/didcomm-kit/dist/wallet.js') && 'the DIDComm kit is not built (npm install in ../utopia-didcomm-kit)',
  !existsSync(`${VERIFIER_DIR}/node_modules`) && 'the verifier is not installed',
].filter(Boolean)

const [ID_PORT, APP_PORT, OFFICE_PORT, VERIFIER_PORT, FRONT_PORT] = [4175, 4176, 4177, 4178, 4179]
const CITIZENS = 'https://citizens.utopia-world.dev'
const ISSUER = 'did:web:citizens.utopia-world.dev'
const TYPE = `${CITIZENS}/credentials/CitizenCard/v1`
const CONTEXT = `${CITIZENS}/contexts/CitizenCard/v1.jsonld`
const LIST = `${CITIZENS}/status/1`
const OFFICE = `http://localhost:${OFFICE_PORT}`
const OFFICE_DB = 'utopia_id_test_office'
const APP_DB = 'utopia_id_test_real_example'
const PORTRAIT = `data:image/jpeg;base64,${Buffer.from('a portrait'.repeat(2000)).toString('base64')}`

describe('with the real kit and verifier', { skip: missing.length ? missing.join('; ') : false }, () => {
  // The two siblings are plain JavaScript to this test: their types aren't this repo's to check
  let kit: any, kitWallet: any
  let service: Service, app: ChildProcess, office: any, statusList: any, mongo: MongoClient
  const servers: Server[] = []
  const wallets: any[] = []
  const dir = mkdtempSync(path.join(tmpdir(), 'utopia-id-real-'))
  const contexts = { [CONTEXT]: JSON.parse(readFileSync('config/contexts/CitizenCard-v1.jsonld', 'utf8')) }
  const presented: any[] = []
  let beforeVerifying: () => Promise<unknown> = async () => undefined

  before(async () => {
    await dropDatabase(OFFICE_DB)
    await dropDatabase(APP_DB)
    kit = await import('@utopia/didcomm-kit' as string)
    kitWallet = await import('@utopia/didcomm-kit/wallet' as string)
    const pki = await import(`${VERIFIER_DIR}/scripts/pki.ts`)
    const { loadConfig } = await import(`${VERIFIER_DIR}/src/config.ts`)
    const { CredentialVerifier } = await import(`${VERIFIER_DIR}/src/pipeline.ts`)
    const { createApp } = await import(`${VERIFIER_DIR}/src/http.ts`)

    // The office: a P-256 key with a certificate from a throwaway root
    const alg = { name: 'ECDSA', namedCurve: 'P-256' }
    const keys = await webcrypto.subtle.generateKey(alg, true, ['sign', 'verify'])
    const root = await pki.makeRoot('CN=Test Utopia Root')
    const leaf = await pki.makeLeaf('CN=Citizenship Office', root, { keys, sanUri: CITIZENS })
    const jwk = await webcrypto.subtle.exportKey('jwk', keys.privateKey)
    const privateKeyPem = createPrivateKey({ key: jwk as never, format: 'jwk' }).export({ type: 'pkcs8', format: 'pem' })
    mongo = await new MongoClient(MONGO).connect()
    const officeApp = express()
    servers.push(officeApp.listen(OFFICE_PORT))
    office = await kit.createAgent({
      app: officeApp,
      publicUrl: OFFICE,
      db: mongo.db(OFFICE_DB),
      walletKey: secret(),
      label: 'Citizenship Office',
      contexts,
      issuer: { privateKeyPem, certificatesPem: `${leaf.cert.toString('pem')}\n${root.cert.toString('pem')}`, did: ISSUER },
      onState: { card: () => undefined },
    })
    statusList = kit.createStatusList({ db: mongo.db(OFFICE_DB), issuer: ISSUER, url: LIST, sign: (credential: object) => office.sign(credential) })
    officeApp.get('/status/1', async (_req, res) => res.json(await statusList.credential()))

    // The verifier, with that root as its trust list
    mkdirSync(path.join(dir, 'entries'))
    writeFileSync(path.join(dir, 'root.pem'), root.cert.toString('pem'))
    writeFileSync(
      path.join(dir, 'entries/root.yaml'),
      JSON.stringify({ name: 'Test', services: [{ cert: 'root.pem', status_history: [{ status: 'trusted', since: '2025-01-01T00:00:00Z' }] }] }),
    )
    const pinned = (file: string) => ({ file, sha256: createHash('sha256').update(readFileSync(file)).digest('hex') })
    const authority = 'did:web:citizenship-registry.utopia-world.dev'
    writeFileSync(
      path.join(dir, 'verifier.yaml'), // JSON is YAML
      JSON.stringify({
        trqp: { registries: [{ authority, endpoint: 'https://citizenship-registry.utopia-world.dev' }] },
        trustList: { mode: 'mock', mock: { entries: path.join(dir, 'entries'), baseDir: dir } },
        proof: { acceptedProofTypes: ['DataIntegrityProof'], acceptedCryptosuites: ['ecdsa-sd-2023'], clockSkewSeconds: 1 }, // not 0: a status list signed just now would be "not yet valid"
        contexts: [{ url: 'https://www.w3.org/ns/credentials/v2', ...pinned(`${VERIFIER_DIR}/config/contexts/credentials-v2.jsonld`) }],
        credentialTypes: [
          {
            id: TYPE,
            name: 'Citizen Card',
            authority,
            vcType: 'CitizenCardCredential',
            typeIri: `${CITIZENS}/vocab/CitizenCardCredential`,
            context: { url: CONTEXT, ...pinned(path.resolve('config/contexts/CitizenCard-v1.jsonld')) },
            shape: { ...pinned(path.resolve('test/fixtures/CitizenCard-v1-presentation.ttl')), shapeIri: `${CITIZENS}/vocab/CitizenCardShape` },
            trqp: { action: 'issue', resource: TYPE },
            requireStatus: true,
          },
        ],
      }),
    )
    const verifier = new CredentialVerifier(loadConfig(path.join(dir, 'verifier.yaml')), {
      fetch: (url: string, init: RequestInit) => fetch(url.replace(CITIZENS, OFFICE), init),
      httpPost: async (_url: string, body: object) => ({ status: 200, json: { ...body, authorized: true } }),
    })
    servers.push(createApp(verifier).listen(VERIFIER_PORT))
    // In front of it, to see what Utopia ID sends and to be slow when a test says so
    const front = express()
    front.post('/verify-presentation', express.json({ limit: '2mb' }), async (req, res) => {
      presented.push(req.body)
      await beforeVerifying()
      const answer = await fetch(`http://localhost:${VERIFIER_PORT}/verify-presentation`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(req.body),
      })
      res.status(answer.status).json(await answer.json())
    })
    servers.push(front.listen(FRONT_PORT))

    service = await startService({
      port: ID_PORT,
      clients: [...CLIENTS, exampleClient(APP_PORT)],
      env: { UTOPIA_ID_FAKES: '', VERIFIER_URL: `http://localhost:${FRONT_PORT}`, WALLET_KEY: secret() },
    })
    app = await startExample({ port: APP_PORT, dbName: APP_DB, service })
  })

  after(async () => {
    for (const wallet of wallets) await wallet.shutdown().catch(() => undefined)
    app?.kill()
    await service?.end()
    await office?.shutdown().catch(() => undefined)
    for (const server of servers) {
      server.closeAllConnections()
      server.close()
    }
    await mongo?.close()
    await dropDatabase(OFFICE_DB)
    await dropDatabase(APP_DB)
  })

  /** A wallet holding a card for this citizen number */
  async function citizen(number: string, { validUntil = '2031-12-21T23:59:59Z', says = true } = {}) {
    let reason = ''
    const wallet = await kitWallet.createWallet({
      dir: mkdtempSync(path.join(dir, 'wallet-')),
      contexts,
      hosts: { 'citizens.utopia-world.dev': OFFICE },
      onOffer: () => true,
      onRequest: (request: any) => {
        reason = request.disclosures[0].reason
        return says
      },
    })
    wallets.push(wallet)
    const { index, entry } = await statusList.allocate()
    const { invitationUrl } = await office.offerCredential({
      kind: 'card',
      credential: {
        '@context': ['https://www.w3.org/ns/credentials/v2', CONTEXT],
        type: ['VerifiableCredential', 'CitizenCardCredential'],
        issuer: ISSUER,
        validFrom: new Date(Date.now() - 60_000).toISOString().replace(/\.\d+/, ''),
        validUntil,
        credentialStatus: entry,
        credentialSubject: {
          citizen_number: number,
          given_name: 'Ada',
          family_name: 'Starling',
          birth_date: '1990-01-01',
          portrait: PORTRAIT,
          issue_date: '2026-12-22',
          expiry_date: '2031-12-21',
          issuing_authority: 'Utopia Citizenship Office',
          issuing_country: 'UT',
          self_declared: true,
        },
      },
    })
    assert.equal((await wallet.next(await wallet.connect(invitationUrl))).type, 'received')
    return {
      wallet,
      reason: () => reason,
      revoke: () => statusList.revoke(index),
      answer: async (invitation: string) => (await wallet.next(await wallet.connect(invitation))) as { type: string },
    }
  }

  const until = async (browser: Browser, login: string, state: string) => {
    for (let i = 0; i < 60; i++) {
      const view = await stateOf(browser, login)
      if (view.state === state) return view
      if (['refused', 'declined', 'expired', 'verified'].includes(view.state)) assert.fail(`${view.state}: ${view.reason}, not ${state}`)
      await new Promise((resolve) => setTimeout(resolve, 200))
    }
    return assert.fail(`never ${state}`)
  }

  async function signIn(who: Awaited<ReturnType<typeof citizen>>, scope = 'openid', id = 'app-one') {
    const oidc = client(service, id)
    const browser = new Browser(service.url)
    const login = await oidc.begin(browser, scope)
    const { invitationUrl, matchingCode } = await stateOf(browser, login)
    assert.equal((await who.answer(invitationUrl!)).type, 'presented')
    await until(browser, login, 'verified')
    assert.ok(who.reason().includes(matchingCode!), 'the wallet shows the matching code')
    const code = (await oidc.collect(browser, login)).searchParams.get('code')!
    const { access_token } = (await (await oidc.token(code)).json()) as { access_token: string }
    return oidc.userinfo(access_token)
  }

  test('the example app in a browser, with a card shown from the headless wallet', async () => {
    const ada = await citizen('UT-10000001')
    const chrome = await chromium.launch()
    try {
      const page = await chrome.newPage()
      page.setDefaultTimeout(15_000)
      await page.goto(`http://localhost:${APP_PORT}`)
      await page.getByRole('button', { name: 'Sign in with Utopia ID' }).click()
      await page.locator('[data-state=waiting]').waitFor()
      if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/login-real.png`, fullPage: true })
      await ada.answer((await page.getByRole('link', { name: 'Open in wallet' }).getAttribute('href'))!)
      await page.waitForURL(`http://localhost:${APP_PORT}/`)
      assert.equal(await page.getByTestId('name').textContent(), 'Ada Starling')
      assert.equal(await page.getByTestId('number').textContent(), 'UT-10000001')
    } finally {
      await chrome.close()
    }
  })

  test('only what was asked for reaches Utopia ID; a new wallet is the same citizen; apps differ', async () => {
    const first = await citizen('UT-10000002')
    const claims = await signIn(first, 'openid profile')
    assert.deepEqual(claims, { sub: claims.sub, given_name: 'Ada', family_name: 'Starling' })
    const subject = presented.at(-1).presentation.verifiableCredential[0].credentialSubject
    assert.deepEqual(Object.keys(subject).sort(), ['citizen_number', 'family_name', 'given_name', 'id'])

    const second = await citizen('UT-10000002')
    assert.notEqual(first.wallet.did, second.wallet.did)
    assert.equal((await signIn(second)).sub, claims.sub)
    assert.notEqual((await signIn(first, 'openid', 'app-two')).sub, claims.sub)
  })

  test('a presentation replayed to the verifier for another challenge is refused', async () => {
    const { presentation, domain, expectedTypes } = presented.at(-1)
    const response = await fetch(`http://localhost:${VERIFIER_PORT}/verify-presentation`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ presentation, domain, expectedTypes, challenge: 'another' }),
    })
    const report = await response.json()
    assert.equal(report.verified, false)
    assert.equal(report.presentation.code, 'CHALLENGE_MISMATCH')
  })

  test('declined in the wallet', async () => {
    const shy = await citizen('UT-10000003', { says: false })
    const browser = new Browser(service.url)
    const login = await client(service).begin(browser)
    await shy.answer((await stateOf(browser, login)).invitationUrl!)
    await until(browser, login, 'declined')
  })

  test('a card revoked since the last sign-in', async () => {
    const who = await citizen('UT-10000004')
    await signIn(who)
    await who.revoke()
    const browser = new Browser(service.url)
    const login = await client(service).begin(browser)
    await who.answer((await stateOf(browser, login)).invitationUrl!)
    assert.match((await until(browser, login, 'refused')).reason!, /has been revoked/)
  })

  test('a card that expires before it is checked', async () => {
    const expiry = Math.ceil(Date.now() / 1000) * 1000 + 5000
    const who = await citizen('UT-10000005', { validUntil: new Date(expiry).toISOString().replace(/\.\d+/, '') })
    // The wallet doesn't offer an expired card, so let this one lapse on its way to the verifier
    beforeVerifying = () => new Promise((resolve) => setTimeout(resolve, expiry - Date.now() + 2100))
    try {
      const browser = new Browser(service.url)
      const login = await client(service).begin(browser)
      await who.answer((await stateOf(browser, login)).invitationUrl!)
      assert.match((await until(browser, login, 'refused')).reason!, /has expired/)
    } finally {
      beforeVerifying = async () => undefined
    }
  })

  test('an hour later nothing is left of who signed in', async () => {
    const db = mongo.db(service.dbName)
    const everything = async () => {
      let all = ''
      for (const { name } of await db.listCollections().toArray()) all += JSON.stringify(await db.collection(name).find().toArray())
      return all
    }
    const now = await everything()
    assert.ok(!now.includes(PORTRAIT.slice(0, 60)), 'a portrait was never here')
    assert.ok(wallets.some(({ did }) => now.includes(did)))
    assert.ok((await db.collection('didcomm_records').countDocuments({ type: 'ConnectionRecord' })) > 0)
    const hours = (n: number) => new Date(Date.now() - n * 3600_000)
    await db.collection('didcomm_exchanges').updateMany({}, { $set: { createdAt: hours(2) } })
    await db.collection('logins').updateMany({}, { $set: { expiresAt: hours(2) } })
    await service.stop()
    await service.start() // sweeps
    await new Promise((resolve) => setTimeout(resolve, 1000))
    const later = await everything()
    for (const { did } of wallets) assert.ok(!later.includes(did))
    assert.ok(!later.includes('UT-1000000'))
    assert.equal(await db.collection('didcomm_records').countDocuments({ type: 'ConnectionRecord' }), 0)
  })

  test('Utopia ID killed and restarted between the QR code and the answer', async () => {
    const who = await citizen('UT-10000006')
    const oidc = client(service)
    const browser = new Browser(service.url)
    const login = await oidc.begin(browser)
    const { invitationUrl } = await stateOf(browser, login)
    await service.stop('SIGKILL')
    await service.start()
    await who.answer(invitationUrl!)
    await until(browser, login, 'verified')
    assert.ok((await oidc.collect(browser, login)).searchParams.get('code'))
  })
})
