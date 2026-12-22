import type { Express } from 'express'
import type { Db } from 'mongodb'

import type { Wallet, WalletHandlers } from './wallet'

export async function kitWallet(_: { app: Express; db: Db; publicUrl: string; walletKey: string; handlers: WalletHandlers }): Promise<Wallet> {
  throw new Error('the DIDComm kit is not connected yet')
}
