// Driver registry — the single entry point for creating driver sessions.
// Adding a new engine = implementing DatabaseDriver + registering here.

import type {
  DatabaseDriverRegistry,
  DriverConnectOptions,
  DriverFactory,
  DriverSession
} from './DatabaseDriver'
import { PostgresDriverSession } from './PostgresDriver'
import { MysqlDriverSession } from './MysqlDriver'
import { SqliteDriverSession } from './SqliteDriver'
import { DatabaseError } from './errors'
import { createSshTunnel, type TunnelHandle } from './ssh'
import type { ConnectionTestResult, DatabaseEngine, DbConnection } from '@shared/models/connection'

const SESSIONS: Record<DatabaseEngine, (c: DbConnection, password: string | null, tunnel?: TunnelHandle) => DriverSession> = {
  postgresql: (c, password, tunnel) => new PostgresDriverSession(c, password, tunnel),
  mysql: (c, password, tunnel) => new MysqlDriverSession(c, password, tunnel),
  // a file: no password and no tunnel
  sqlite: (c) => new SqliteDriverSession(c)
}

export const driverRegistry: DatabaseDriverRegistry = {
  forEngine(engine: DatabaseEngine): DriverFactory {
    const create = SESSIONS[engine]
    if (!create) throw new Error(`Unsupported engine: ${String(engine)}`)
    return {
      engine,
      async test(options: DriverConnectOptions): Promise<ConnectionTestResult> {
        const password = await options.secretProvider()
        const tunnel = engine !== 'sqlite' && options.connection.config.ssh?.enabled
          ? await createTunnelSafe(options)
          : undefined
        const session = create(options.connection, password ?? null, tunnel)
        try {
          const probe = await session.probe()
          if (probe.ok) {
            return {
              ok: true,
              latencyMs: probe.latencyMs,
              serverVersion: probe.serverVersion,
              connectedDatabase: options.connection.config.database
            }
          }
          return { ok: false, error: probe.error }
        } finally {
          await session.dispose()
        }
      },
      async connect(options: DriverConnectOptions): Promise<DriverSession> {
        const password = await options.secretProvider()
        const tunnel = engine !== 'sqlite' && options.connection.config.ssh?.enabled
          ? await createTunnelSafe(options)
          : undefined
        const session = create(options.connection, password ?? null, tunnel)
        const probe = await session.probe()
        if (!probe.ok) {
          await session.dispose()
          throw new DatabaseError(probe.error ?? { message: 'Connection failed.' })
        }
        return session
      }
    }
  }
}

async function createTunnelSafe(options: DriverConnectOptions) {
  const sshConfig = options.connection.config.ssh!
  return createSshTunnel(
    sshConfig,
    options.connection.config.host,
    options.connection.config.port,
    options.secretProvider
  )
}