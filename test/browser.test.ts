// The example app (Next.js + Better Auth) and Utopia ID in Chromium, with the FAKE wallet and verifier.
// Needs `npm run build:all` first.
import assert from 'node:assert/strict'
import { spawn, type ChildProcess } from 'node:child_process'
import { after, before, test } from 'node:test'

import { type Browser as Chromium, chromium, type Page } from 'playwright'

import { dropDatabase, MONGO, respond, secret, type Service, startService } from './helpers'

const APP = 'http://localhost:4173'
const APP_DB = 'utopia_id_test_example'
let service: Service
let app: ChildProcess
let chrome: Chromium
let visitors = 0

before(async () => {
  await dropDatabase(APP_DB)
  service = await startService({
    port: 4172,
    clients: [
      { id: 'example-app', name: 'Example App', redirectUris: [`${APP}/api/auth/callback/utopia-id`], scopes: ['openid', 'profile', 'citizen_number'] },
    ],
  })
  app = spawn(process.execPath, ['node_modules/next/dist/bin/next', 'start', '--port', '4173'], {
    cwd: 'examples/better-auth-client',
    stdio: 'inherit',
    env: {
      ...process.env,
      NODE_ENV: 'production',
      PUBLIC_URL: APP,
      MONGODB_URI: `${MONGO}/${APP_DB}`,
      BETTER_AUTH_SECRET: secret(),
      UTOPIA_ID_URL: service.url,
      UTOPIA_ID_CLIENT_ID: 'example-app',
      UTOPIA_ID_CLIENT_SECRET: service.secretOf('example-app'),
    },
  })
  for (let i = 0; i < 100 && !(await fetch(APP).then((r) => r.ok, () => false)); i++) await new Promise((r) => setTimeout(r, 200))
  chrome = await chromium.launch()
})

after(async () => {
  await chrome?.close()
  app?.kill()
  await service?.end()
  await dropDatabase(APP_DB)
})

async function openLogin(): Promise<{ page: Page; invitation: string }> {
  // Each from its own address: Better Auth allows 3 sign-ins in 10 seconds from one
  const context = await chrome.newContext()
  await context.route(`${APP}/api/auth/**`, (route) =>
    route.continue({ headers: { ...route.request().headers(), 'x-forwarded-for': `203.0.113.${++visitors}` } }),
  )
  const page = await context.newPage()
  page.setDefaultTimeout(10_000)
  await page.goto(APP)
  await page.getByRole('button', { name: 'Sign in with Utopia ID' }).click()
  await page.locator('[data-state=waiting]').waitFor()
  return { page, invitation: (await page.getByRole('link', { name: 'Open in wallet' }).getAttribute('href'))! }
}

test('the whole flow: the page, the wallet, back in the app as the citizen', async () => {
  const { page, invitation } = await openLogin()
  await page.getByRole('heading', { name: 'Sign in to Example App' }).waitFor()
  assert.deepEqual(await page.getByTestId('gets').locator('li').allTextContents(), [
    'An ID for you that only this app gets',
    'Your given name',
    'Your family name',
    'Your citizen number',
  ])
  assert.match((await page.getByTestId('matching-code').textContent())!, /^\d{4}$/)
  if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/login.png`, fullPage: true })
  await respond(invitation, { action: 'connect' })
  await page.locator('[data-state=connected]').waitFor()
  await respond(invitation, { action: 'present' })
  await page.waitForURL(`${APP}/`)
  assert.equal(await page.getByTestId('name').textContent(), 'Ada Utopian')
  assert.equal(await page.getByTestId('number').textContent(), 'UT-12345678')
  const email = await page.getByTestId('email').textContent()
  assert.match(email!, /^[0-9a-f]{40}@id\.utopia-world\.dev$/)

  // The number is what the card said; the user can't change it
  const change = await page.request.post(`${APP}/api/auth/update-user`, { data: { citizenNumber: 'UT-00000000' }, headers: { origin: APP } })
  assert.equal(change.status(), 404)

  // Out and in again, with a new wallet and a new name: the same account, up to date
  await page.getByRole('button', { name: 'Sign out' }).click()
  await page.getByRole('button', { name: 'Sign in with Utopia ID' }).click()
  await page.locator('[data-state=waiting]').waitFor()
  const again = (await page.getByRole('link', { name: 'Open in wallet' }).getAttribute('href'))!
  await respond(again, {
    action: 'present',
    holder: 'did:key:zNewPhone',
    card: { citizen_number: 'UT-12345678', given_name: 'Ada', family_name: 'Newname' },
  })
  await page.waitForURL(`${APP}/`)
  assert.equal(await page.getByTestId('email').textContent(), email)
  assert.equal(await page.getByTestId('name').textContent(), 'Ada Newname')
})

test('Utopia ID killed and restarted in the middle of a login', async () => {
  const { page, invitation } = await openLogin()
  await respond(invitation, { action: 'connect' })
  await page.locator('[data-state=connected]').waitFor()
  await service.stop('SIGKILL')
  await page.getByText('No connection to Utopia ID').waitFor()
  await service.start()
  await respond(invitation, { action: 'present' })
  await page.waitForURL(`${APP}/`)
  assert.match((await page.getByTestId('name').textContent())!, /^Ada/)
})

test('a copied login address opens nothing in another browser', async () => {
  const { page, invitation } = await openLogin()
  const other = await (await chrome.newContext()).newPage()
  await other.goto(page.url())
  await other.getByRole('heading', { name: 'This sign-in belongs to another browser' }).waitFor()
  await respond(invitation, { action: 'present' })
  await page.waitForURL(`${APP}/`)
  await other.goto(APP)
  await other.getByRole('button', { name: 'Sign in with Utopia ID' }).waitFor()
})

test('revoked: says why, and trying again with a good card works', async () => {
  const { page, invitation } = await openLogin()
  await respond(invitation, { action: 'present', standing: 'revoked' })
  await page.getByText('This Citizen Card has been revoked.').waitFor()
  await page.getByRole('button', { name: 'Try again' }).click()
  await page.locator('[data-state=waiting]').waitFor()
  await respond((await page.getByRole('link', { name: 'Open in wallet' }).getAttribute('href'))!, { action: 'present' })
  await page.waitForURL(`${APP}/`)
})

test('declined, then cancelled: back in the app, not signed in', async () => {
  const { page, invitation } = await openLogin()
  await respond(invitation, { action: 'decline' })
  await page.locator('[data-state=declined]').waitFor()
  await page.getByRole('button', { name: /Cancel and go back/ }).click()
  await page.getByRole('alert').filter({ hasText: 'access_denied' }).waitFor()
})
