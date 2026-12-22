// The keys that sign ID tokens, in a file: the first signs, all are published.
//
//   npm run keys -- new <file>      make the file with one key, or add a new key last (published, not yet signing)
//   npm run keys -- promote <file>  the last key signs from now on
//   npm run keys -- retire <file>   keep only the signing key
import { createHash, generateKeyPairSync } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import path from 'node:path'

type Key = Record<string, string>

export function newKey(): Key {
  const jwk = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ format: 'jwk' }) as Key
  // RFC 7638 thumbprint
  const kid = createHash('sha256').update(JSON.stringify({ crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y })).digest('base64url')
  return { ...jwk, kid, use: 'sig', alg: 'ES256' }
}

export function changeKeys(action: string, keys: Key[]): Key[] {
  if (action === 'new') return [...keys, newKey()]
  if (!keys.length) throw new Error('there are no keys yet: use new')
  if (action === 'promote') return [keys.at(-1)!, ...keys.slice(0, -1)]
  if (action === 'retire') return [keys[0]]
  throw new Error('use new, promote or retire')
}

export function writeKeys(file: string, keys: Key[]) {
  mkdirSync(path.dirname(file), { recursive: true })
  const next = `${file}.next`
  writeFileSync(next, `${JSON.stringify({ keys }, null, 2)}\n`, { mode: 0o600 })
  renameSync(next, file)
  chmodSync(file, 0o600)
}

if (process.argv[1]?.endsWith('keys.ts')) {
  const [action, file] = process.argv.slice(2)
  if (!action || !file) throw new Error('usage: npm run keys -- new|promote|retire <file>')
  const keys = changeKeys(action, existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')).keys : [])
  writeKeys(file, keys)
  console.log(keys.map((key, i) => `${key.kid}${i ? '' : '  (signs)'}`).join('\n'))
}
