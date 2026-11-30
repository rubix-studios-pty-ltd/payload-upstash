import { type KVAdapter, type KVAdapterResult, type KVStoreValue } from 'payload'
import { Redis } from '@upstash/redis'

/**
 * Rule used to determine the time-to-live (TTL) for keys matching a prefix.
 */
export type TTLRule = {
  /**
   * Logical key prefix matched before the Redis namespace is applied.
   */
  prefix: string

  /**
   * Time-to-live in seconds, passed directly to Redis as the `ex` option.
   *
   * Positive values must be safe integers.
   * Zero and negative values disable expiration.
   */
  ttl: number
}

/**
 * Collection of TTL rules evaluated in order to resolve per-key expiration.
 * The first matching rule takes precedence.
 */
export type TTLConfig = TTLRule[]

export class UpstashKVAdapter implements KVAdapter {
  private readonly prefix: string
  private readonly redis: Redis
  private readonly pattern: string

  private readonly resolveTTL?: (key: string) => number | undefined

  constructor(keyPrefix: string, redis: Redis, ttlConfig?: TTLConfig) {
    if (!keyPrefix) {
      throw new Error('A Redis key prefix is required')
    }

    this.redis = redis
    this.prefix = keyPrefix
    this.pattern = `${keyPrefix.replace(/[\\*?[\]]/g, '\\$&')}*`

    if (ttlConfig) {
      const rules = ttlConfig.map(({ prefix, ttl }) => {
        if (typeof prefix !== 'string') {
          throw new Error('Redis TTL rule prefix must be a string')
        }

        if (
          ttl !== undefined &&
          (!Number.isFinite(ttl) || (ttl > 0 && !Number.isSafeInteger(ttl)))
        ) {
          throw new Error(`Invalid Redis TTL for prefix "${prefix}"`)
        }

        return { prefix, ttl }
      })

      this.resolveTTL = (key: string) => {
        for (const rule of rules) {
          if (key.startsWith(rule.prefix)) {
            return rule.ttl
          }
        }

        return undefined
      }
    }
  }

  private key(key: string) {
    return `${this.prefix}${key}`
  }

  private async *scan(): AsyncGenerator<string[]> {
    let cursor = '0'

    do {
      const [next, results] = await this.redis.scan(cursor, {
        match: this.pattern,
        count: 1000,
      })

      yield results.filter((key) => key.startsWith(this.prefix))

      cursor = next
    } while (cursor !== '0')
  }

  async clear(): Promise<void> {
    for await (const keys of this.scan()) {
      for (let index = 0; index < keys.length; index += 100) {
        await this.redis.del(...keys.slice(index, index + 100))
      }
    }
  }

  async delete(key: string): Promise<void> {
    await this.redis.del(this.key(key))
  }

  async get<T extends KVStoreValue>(key: string): Promise<null | T> {
    const value = await this.redis.get<T>(this.key(key))
    return value ?? null
  }

  async getdel<T extends KVStoreValue>(key: string): Promise<null | T> {
    const value = await this.redis.getdel<T>(this.key(key))
    return value ?? null
  }

  async has(key: string): Promise<boolean> {
    const exists = await this.redis.exists(this.key(key))
    return exists === 1
  }

  async keys(): Promise<string[]> {
    const keys = new Set<string>()

    for await (const batch of this.scan()) {
      for (const key of batch) {
        keys.add(key.slice(this.prefix.length))
      }
    }

    return [...keys]
  }

  async mget<T extends KVStoreValue>(keys: readonly string[]): Promise<Array<null | T>> {
    if (keys.length === 0) {
      return []
    }

    const values = await this.redis.mget<T[]>(keys.map((key) => this.key(key)))

    return values.map((value) => value ?? null)
  }

  async set(key: string, data: KVStoreValue): Promise<void> {
    const upstashKey = this.key(key)
    const ttl = this.resolveTTL?.(key)

    if (ttl !== undefined && ttl > 0) {
      await this.redis.set(upstashKey, data, { ex: ttl })
    } else {
      await this.redis.set(upstashKey, data)
    }
  }
}

export type UpstashKVAdapterOptions = {
  /**
   * Optional prefix for Redis keys.
   *
   * @default 'payload-kv:'
   */
  keyPrefix?: string

  /**
   * Upstash REST token.
   */
  token?: string

  /**
   * Optional TTL configuration.
   */
  ttl?: TTLConfig

  /**
   * Upstash REST URL.
   */
  url?: string
}

export const upstashKVAdapter = (options: UpstashKVAdapterOptions = {}): KVAdapterResult => {
  const token = options.token ?? process.env.UPSTASH_TOKEN
  const url = options.url ?? process.env.UPSTASH_URL

  if (!token || !url) {
    throw new Error('Upstash Redis URL and token are required')
  }

  const redis = new Redis({ token, url })
  const keyPrefix = options.keyPrefix ?? 'payload-kv:'

  return {
    init: () => new UpstashKVAdapter(keyPrefix, redis, options.ttl),
  }
}
