import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

import { loadConfig, readClients } from '../lib/config'
import { changeKeys, writeKeys } from '../scripts/keys'
import { secret } from './helpers'

const dir = mkdtempSync(path.join(tmpdir(), 'utopia-id-config-'))
writeKeys(path.join(dir, 'keys.json'), changeKeys('new', []))
const app = { id: 'an-app', name: 'An App', redirectUris: ['https://app.example/cb'], scopes: ['openid'] }
writeFileSync(path.join(dir, 'clients.json'), JSON.stringify({ clients: [app] }))

const env = (change: Record<string, string | undefined> = {}) => ({
  NODE_ENV: 'production',
  PUBLIC_URL: 'https://id.utopia-world.dev',
  MONGODB_URI: 'mongodb://x',
  COOKIE_KEYS: secret(),
  SUBJECT_SECRET: secret(),
  SIGNING_KEYS_FILE: path.join(dir, 'keys.json'),
  CLIENTS_FILE: path.join(dir, 'clients.json'),
  CLIENT_SECRET_AN_APP: secret(),
  VERIFIER_URL: 'https://verify.utopia-world.dev',
  WALLET_KEY: secret(),
  ...change,
})

test('the fakes never start in production', () => {
  assert.equal(loadConfig(env()).fakes, false)
  // Production is anything that doesn't say otherwise
  for (const NODE_ENV of ['production', undefined, '', 'staging', 'Development']) {
    assert.throws(() => loadConfig(env({ NODE_ENV, UTOPIA_ID_FAKES: 'yes' })), /refusing to start/)
  }
  assert.throws(() => loadConfig(env({ NODE_ENV: 'development', UTOPIA_ID_FAKES: 'yes' })), /localhost/)
})

test('a missing setting stops the start and names itself', () => {
  for (const name of ['PUBLIC_URL', 'MONGODB_URI', 'COOKIE_KEYS', 'SUBJECT_SECRET', 'VERIFIER_URL', 'WALLET_KEY', 'CLIENT_SECRET_AN_APP']) {
    assert.throws(() => loadConfig(env({ [name]: undefined })), new RegExp(name))
  }
  assert.throws(() => loadConfig(env({ PUBLIC_URL: 'http://id.utopia-world.dev' })), /https/)
})

test('clients need exact https redirect URIs and known scopes', () => {
  const read = (change: object, NODE_ENV = 'production') =>
    readClients(JSON.stringify({ clients: [{ ...app, ...change }] }), { NODE_ENV, CLIENT_SECRET_AN_APP: secret() })
  assert.equal(read({}).length, 1)
  assert.throws(() => read({ redirectUris: ['https://*.example/cb'] }), /exact/)
  assert.throws(() => read({ redirectUris: ['http://localhost:1/cb'] }), /https/)
  assert.equal(read({ redirectUris: ['http://localhost:1/cb'] }, 'development').length, 1)
  assert.throws(() => read({ redirectUris: ['http://app.example/cb'] }, 'development'), /https/)
  assert.throws(() => read({ scopes: ['profile'] }), /openid/)
  assert.throws(() => read({ scopes: ['openid', 'picture'] }), /picture/)
  assert.throws(() => read({ secret: 'x' }), /secret/)
})

test('keys rotate: new is published, then signs, then stands alone', () => {
  const [a] = changeKeys('new', [])
  const both = changeKeys('new', [a])
  assert.equal(both[0].kid, a.kid)
  const promoted = changeKeys('promote', both)
  assert.deepEqual(promoted.map((k) => k.kid), [both[1].kid, a.kid])
  assert.deepEqual(changeKeys('retire', promoted).map((k) => k.kid), [both[1].kid])
})
