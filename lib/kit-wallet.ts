// The real wallet connection: DIDComm v2 with @cognitive-proof/didcomm-kit. The kit keeps each request in MongoDB and reports
// the answer to the handler registered here at startup, so an answer that arrives after a restart still counts.
import { readFileSync } from 'node:fs'

import { createAgent } from '@cognitive-proof/didcomm-kit'
import type { Express } from 'express'
import type { Db } from 'mongodb'

import type { Wallet, WalletHandlers } from './wallet'

const KIND = 'login'
const TAKEN = ['connected', 'requested']

export async function kitWallet({
  app,
  db,
  publicUrl,
  walletKey,
  citizenCardType,
  handlers,
}: {
  app: Express
  db: Db
  publicUrl: string
  walletKey: string
  citizenCardType: string
  handlers: WalletHandlers
}): Promise<Wallet> {
  // …/credentials/CitizenCard/v1 has its context at …/contexts/CitizenCard/v1.jsonld. Pinned: a changed context is a new version.
  const context = `${citizenCardType.replace('/credentials/', '/contexts/')}.jsonld`
  const agent = await createAgent({
    app,
    publicUrl,
    db,
    walletKey,
    // Until the wallets in use know the names of didcomm-kit 0.2
    formatNames: 'utopia',
    label: 'Utopia ID',
    contexts: { [context]: JSON.parse(readFileSync('config/contexts/CitizenCard-v1.jsonld', 'utf8')) },
    onResult: {
      [KIND]: (result) =>
        handlers.onResult(
          result.declined
            ? result.error
              ? { id: result.id, failed: result.error }
              : { id: result.id, declined: true }
            : { id: result.id, presentation: result.presentation, challenge: result.challenge, domain: result.domain, connectionId: result.connectionId },
        ),
    },
  })
  return {
    async requestPresentation({ query, domain }) {
      const { id, invitationUrl, challenge } = await agent.requestPresentation({ kind: KIND, query, domain, goal: 'Sign in with Utopia ID' })
      return { id, invitationUrl, challenge }
    },
    async isConnected(id) {
      const exchange = await agent.getExchange(id)
      return exchange !== null && TAKEN.includes(exchange.state)
    },
    // The kit drops the card data itself, but keeps the holder's DID and the connection for as long as the database lasts
    async forgetBefore(time) {
      const exchanges = db.collection<{ _id: string; kind: string; createdAt: Date; connectionId?: string; outOfBandId?: string }>('didcomm_exchanges')
      for await (const { _id, connectionId, outOfBandId } of exchanges.find({ kind: KIND, createdAt: { $lt: time } }).limit(200)) {
        const { connections, oob } = agent.credo.didcomm
        if (connectionId && (await connections.findById(connectionId))) await connections.deleteById(connectionId)
        if (outOfBandId && (await oob.findById(outOfBandId))) await oob.deleteById(outOfBandId)
        await exchanges.deleteOne({ _id })
      }
    },
    close: () => agent.shutdown(),
  }
}
