// The verifier's POST /verify-presentation (utopia-world/docs/phase-4-contracts.md).

export type VerificationError = { stage?: string; status?: string; code?: string; message?: string }

export type VerificationReport = {
  verified: boolean
  holder?: string
  presentation?: VerificationError
  credentials?: { verified?: boolean; disclosed?: Record<string, unknown>; errors?: VerificationError[] }[]
  errors?: VerificationError[]
}

export interface Verifier {
  verifyPresentation(request: {
    presentation: unknown
    challenge: string
    domain: string
    expectedTypes: string[]
  }): Promise<VerificationReport>
}

export function httpVerifier(url: string, timeoutMs = 20_000): Verifier {
  return {
    async verifyPresentation(request) {
      const response = await fetch(`${url}/verify-presentation`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(request),
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
      })
      if (!response.ok) throw new Error(`the verifier answered ${response.status}`)
      return (await response.json()) as VerificationReport
    },
  }
}
