// *** FAKES, FOR TESTS AND LOCAL DEVELOPMENT ONLY ***
//
// A wallet that shows any card you type and a verifier that believes it. Loaded only when UTOPIA_ID_FAKES is set, which
// lib/config.ts refuses in production and on any host but localhost; this folder is also left out of the image.
import { randomUUID } from 'node:crypto'

import express, { type Express } from 'express'
import type { Db } from 'mongodb'

import type { PresentationQuery, Wallet, WalletHandlers } from '../../lib/wallet'
import type { Verifier } from '../../lib/verifier'

if (process.env.NODE_ENV !== 'development' && process.env.NODE_ENV !== 'test') {
  throw new Error('test/fakes was loaded outside development and tests')
}

export type FakeCard = Record<string, string>
export type FakePresentation = {
  FAKE: true
  holder: string
  challenge: string
  domain: string
  card: FakeCard
  standing: 'good' | 'revoked' | 'expired'
}

type Exchange = { _id: string; challenge: string; domain: string; query: PresentationQuery[]; connected?: boolean }

export const FAKE_CARD: FakeCard = {
  citizen_number: 'UT-12345678',
  given_name: 'Ada',
  family_name: 'Utopian',
  birth_date: '1990-02-03',
  portrait: 'data:image/jpeg;base64,FAKEPORTRAIT',
}

const html = (text: string) => text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)

export async function fakeWallet({ app, db, publicUrl, handlers }: { app: Express; db: Db; publicUrl: string; handlers: WalletHandlers }): Promise<Wallet> {
  const exchanges = db.collection<Exchange>('fake_exchanges')

  // POST { action: connect | present | decline, card?, standing?, holder? }
  app.post('/fake-wallet/:id', express.json(), async (req, res) => {
    const exchange = await exchanges.findOne({ _id: req.params.id })
    if (!exchange) {
      res.status(404).json({ error: 'no such exchange' })
      return
    }
    const { action, card = FAKE_CARD, standing = 'good', holder = 'did:key:zFAKE' } = req.body ?? {}
    if (action === 'connect') await exchanges.updateOne({ _id: exchange._id }, { $set: { connected: true } })
    else if (action === 'decline') await handlers.onResult({ id: exchange._id, declined: true })
    else {
      const shown = Object.fromEntries(
        exchange.query[0].reveal.map((pointer) => pointer.split('/').at(-1)!).flatMap((field) => (card[field] ? [[field, card[field]]] : [])),
      )
      const { challenge, domain } = exchange
      const presentation: FakePresentation = { FAKE: true, holder, challenge, domain, card: shown, standing }
      await handlers.onResult({ id: exchange._id, presentation, challenge, domain })
    }
    res.json({ done: action })
  })

  app.get('/fake-wallet/:id', async (req, res) => {
    const exchange = await exchanges.findOne({ _id: req.params.id })
    if (!exchange) {
      res.status(404).send('no such exchange')
      return
    }
    const button = (label: string, body: object) =>
      `<button onclick='fetch(location.href,{method:"POST",headers:{"content-type":"application/json"},body:${JSON.stringify(JSON.stringify(body))}}).then(()=>document.querySelector("output").textContent="done")'>${label}</button>`
    res.type('html').send(`<!doctype html><meta charset="utf-8"><title>FAKE wallet</title>
<body style="font:16px system-ui;max-width:32rem;margin:2rem auto"><h1>FAKE wallet</h1><p>For tests only.</p>
<p>${html(exchange.query[0].reason)}</p><ul>${exchange.query[0].reveal.map((p) => `<li>${html(p)}</li>`).join('')}</ul>
${button('Connect', { action: 'connect' })} ${button('Show card', { action: 'present' })}
${button('Show revoked card', { action: 'present', standing: 'revoked' })} ${button('Decline', { action: 'decline' })} <output></output>`)
  })

  return {
    isConnected: async (id) => Boolean((await exchanges.findOne({ _id: id }))?.connected),
    async requestPresentation({ query, domain }) {
      const exchange: Exchange = { _id: randomUUID(), challenge: randomUUID(), domain, query }
      await exchanges.insertOne(exchange)
      return { id: exchange._id, challenge: exchange.challenge, invitationUrl: `${publicUrl}/fake-wallet/${exchange._id}` }
    },
  }
}

export function fakeVerifier(): Verifier {
  return {
    async verifyPresentation({ presentation, challenge, domain, expectedTypes }) {
      const shown = presentation as FakePresentation
      const refuse = (stage: string, code: string) => ({ verified: false, credentials: [], errors: [{ stage, status: 'fail', code }] })
      if (shown?.FAKE !== true) return refuse('presentation', 'MALFORMED_PRESENTATION')
      if (shown.challenge !== challenge || shown.domain !== domain || expectedTypes.length !== 1) return refuse('presentation', 'CHALLENGE_MISMATCH')
      if (shown.standing === 'revoked') return refuse('status', 'CREDENTIAL_REVOKED')
      if (shown.standing === 'expired') return refuse('validity', 'CREDENTIAL_EXPIRED')
      return {
        verified: true,
        holder: shown.holder,
        presentation: { status: 'pass' },
        credentials: [{ verified: true, disclosed: { id: shown.holder, ...shown.card } }],
        errors: [],
      }
    },
  }
}
