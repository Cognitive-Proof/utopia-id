// What Utopia ID needs from a wallet connection. Shaped like the DIDComm kit's requestPresentation
// (utopia-world/docs/phase-4-contracts.md), so the kit and the fake are interchangeable.

export type PresentationQuery = { type: string; reveal: string[]; reason: string }

export type PresentationResult =
  | { id: string; presentation: unknown; challenge: string; domain: string; connectionId?: string }
  | { id: string; declined: true }
  | { id: string; failed: string }

/** Registered once at startup: results can arrive after a restart, or at another instance. */
export type WalletHandlers = {
  /** May be called more than once with the same result */
  onResult(result: PresentationResult): Promise<void>
}

export interface Wallet {
  requestPresentation(request: { query: PresentationQuery[]; domain: string }): Promise<{
    id: string
    invitationUrl: string
    /** The answer must carry exactly this */
    challenge: string
  }>
  /** Whether a wallet has taken this invitation: the kit keeps that in the database but doesn't announce it */
  isConnected(id: string): Promise<boolean>
  /** Deletes what is kept about requests made before this time: who answered, and the connection to their wallet */
  forgetBefore?(time: Date): Promise<void>
  close?(): Promise<void>
}
