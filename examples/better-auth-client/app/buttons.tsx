'use client'

import { createAuthClient } from 'better-auth/react'

const authClient = createAuthClient()

export const SignIn = () => (
  <button onClick={() => authClient.signIn.social({ provider: 'utopia-id', callbackURL: '/', errorCallbackURL: '/' })}>
    Sign in with Utopia ID
  </button>
)

export const SignOut = () => <button onClick={() => authClient.signOut().then(() => window.location.reload())}>Sign out</button>
