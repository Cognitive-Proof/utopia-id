import { headers } from 'next/headers'

import { auth } from '@/lib/auth'

import { SignIn, SignOut } from './buttons'

export default async function Home({ searchParams }: { searchParams: Promise<{ error?: string }> }) {
  const session = await auth.api.getSession({ headers: await headers() })
  const { error } = await searchParams
  return (
    <main>
      <h1>Example App</h1>
      {error && <p role="alert">You are not signed in ({error}).</p>}
      {session ? (
        <>
          <p>
            Signed in as <strong data-testid="name">{session.user.name}</strong>, citizen{' '}
            <span data-testid="number">{session.user.citizenNumber}</span>.
          </p>
          <p data-testid="email">{session.user.email}</p>
          <SignOut />
        </>
      ) : (
        <SignIn />
      )}
    </main>
  )
}
