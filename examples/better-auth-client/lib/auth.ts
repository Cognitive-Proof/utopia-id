import { betterAuth } from 'better-auth'
import { mongodbAdapter } from 'better-auth/adapters/mongodb'
import { genericOAuth } from 'better-auth/plugins'
import { MongoClient } from 'mongodb'

const env = (name: string) => {
  const value = process.env[name]
  // `next build` loads this file without the app's settings
  if (!value && process.env.NEXT_PHASE !== 'phase-production-build') throw new Error(`${name} is not set`)
  return value ?? 'http://build.invalid'
}

const mongoUri = process.env.MONGODB_URI ?? 'mongodb://build.invalid/none'

export const auth = betterAuth({
  baseURL: env('PUBLIC_URL'),
  secret: env('BETTER_AUTH_SECRET'),
  database: mongodbAdapter(new MongoClient(mongoUri).db()),
  // Better Auth only lets a provider fill a field that is open to input. /update-user is the one route here where a
  // user could then type another citizen's number, so it is off.
  user: { additionalFields: { citizenNumber: { type: 'string', required: false, input: true } } },
  disabledPaths: ['/update-user'],
  plugins: [
    genericOAuth({
      config: [
        {
          providerId: 'utopia-id',
          discoveryUrl: `${env('UTOPIA_ID_URL')}/.well-known/openid-configuration`,
          clientId: env('UTOPIA_ID_CLIENT_ID'),
          clientSecret: env('UTOPIA_ID_CLIENT_SECRET'),
          scopes: ['openid', 'profile', 'citizen_number'],
          pkce: true,
          requireIdTokenVerification: true,
          overrideUserInfo: true,
          mapProfileToUser: (profile) => ({
            // The Citizen Card has no email and Better Auth needs one. Never send to it.
            email: `${profile.sub}@id.utopia-world.dev`,
            emailVerified: false,
            name: `${profile.given_name} ${profile.family_name}`,
            citizenNumber: profile.citizen_number,
          }),
        },
      ],
    }),
  ],
})
