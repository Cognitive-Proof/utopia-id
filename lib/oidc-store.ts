// oidc-provider's records in MongoDB, one document each. Single-document operations only: no transactions needed.
//
// Expired documents are treated as gone when read. The TTL index (or the sweep) only cleans up after that.
import type { Collection, Db } from 'mongodb'
import { type Adapter, type AdapterPayload, errors } from 'oidc-provider'

type Stored = { _id: string; model: string; id: string; payload: AdapterPayload; consumed?: number; expiresAt?: Date }

export function oidcStore(db: Db) {
  const records: Collection<Stored> = db.collection<Stored>('oidc')
  const live = () => ({ $or: [{ expiresAt: { $exists: false } }, { expiresAt: { $gt: new Date() } }] })
  const read = (doc: Stored | null) => (doc ? { ...doc.payload, ...(doc.consumed ? { consumed: doc.consumed } : {}) } : undefined)

  class MongoStore implements Adapter {
    constructor(private readonly model: string) {}

    private key(id: string) {
      return `${this.model}:${id}`
    }

    async upsert(id: string, payload: AdapterPayload, expiresIn?: number) {
      await records.replaceOne(
        { _id: this.key(id) },
        { model: this.model, id, payload, ...(expiresIn ? { expiresAt: new Date(Date.now() + expiresIn * 1000) } : {}) } as Stored,
        { upsert: true },
      )
    }

    async find(id: string) {
      return read(await records.findOne({ _id: this.key(id), ...live() }))
    }

    async findByUid(uid: string) {
      return read(await records.findOne({ model: this.model, 'payload.uid': uid, ...live() }))
    }

    async findByUserCode() {
      return undefined // the device flow is off
    }

    // Two requests with the same code can both have read it as unused; only one of them gets past this
    async consume(id: string) {
      const { matchedCount } = await records.updateOne(
        { _id: this.key(id), consumed: { $exists: false } },
        { $set: { consumed: Math.floor(Date.now() / 1000) } },
      )
      if (!matchedCount) throw new errors.InvalidGrant('already consumed')
    }

    async destroy(id: string) {
      await records.deleteOne({ _id: this.key(id) })
    }

    async revokeByGrantId(grantId: string) {
      await records.deleteMany({ 'payload.grantId': grantId })
    }
  }

  return {
    Adapter: MongoStore,
    async createIndexes() {
      await records.createIndex({ 'payload.grantId': 1 })
      await records.createIndex({ 'payload.uid': 1 })
    },
    sweep: () => records.deleteMany({ expiresAt: { $lt: new Date() } }),
  }
}
