// The one table that says what each scope returns to the app and what it makes the wallet reveal.

export type CardField = 'citizen_number' | 'given_name' | 'family_name' | 'birth_date'

type Scope = {
  /** OpenID claim → the Citizen Card field it comes from */
  claims: Record<string, CardField>
  /** What the login page says the app will get */
  says: string[]
}

// `picture` is in the contract but not here: serving it needs a stored portrait, which Utopia ID doesn't keep (README).
export const SCOPES: Record<string, Scope> = {
  openid: { claims: {}, says: ['An ID for you that only this app gets'] },
  profile: { claims: { given_name: 'given_name', family_name: 'family_name' }, says: ['Your given name', 'Your family name'] },
  birthdate: { claims: { birthdate: 'birth_date' }, says: ['Your date of birth'] },
  citizen_number: { claims: { citizen_number: 'citizen_number' }, says: ['Your citizen number'] },
}

export const knownScopes = (scope: string | undefined): string[] =>
  Object.keys(SCOPES).filter((name) => (scope ?? '').split(' ').includes(name))

/** The card fields to ask the wallet for: the citizen number always (it is who you are), then what the scopes need. */
export function fieldsFor(scopes: string[]): CardField[] {
  return [...new Set<CardField>(['citizen_number', ...scopes.flatMap((s) => Object.values(SCOPES[s]?.claims ?? {}))])]
}

export function claimsFor(scopes: string[], card: Partial<Record<CardField, string>>): Record<string, string> {
  const claims: Record<string, string> = {}
  for (const scope of scopes) {
    for (const [claim, field] of Object.entries(SCOPES[scope]?.claims ?? {})) {
      const value = card[field]
      if (value !== undefined) claims[claim] = value
    }
  }
  return claims
}

export const saysFor = (scopes: string[]): string[] => scopes.flatMap((s) => SCOPES[s]?.says ?? [])
