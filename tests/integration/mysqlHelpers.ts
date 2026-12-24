// MySQL integration-test infrastructure: a real MySQL 8.4
// (docker: scripts/dev-mysql.sh up, or `npm run db:mysql:up`).

import mysql from 'mysql2/promise'
import type { DbConnection } from '@shared/models/connection'
import { driverRegistry } from '@main/database/driverRegistry'
import type { DriverSession } from '@main/database/DatabaseDriver'

export const MYSQL_URL = process.env.ODG_TEST_MYSQL_URL ?? 'mysql://odg:odg@127.0.0.1:33069/odg_test'

const u = new URL(MYSQL_URL)
export const MY = {
  host: u.hostname,
  port: Number(u.port || 3306),
  database: u.pathname.replace(/^\//, ''),
  user: decodeURIComponent(u.username),
  password: decodeURIComponent(u.password)
}

let availability: Promise<boolean> | null = null

/** Resolves once per process: is a real MySQL reachable? */
export function mysqlAvailable(): Promise<boolean> {
  availability ??= (async () => {
    try {
      const c = await mysql.createConnection({ ...MY, connectTimeout: 3000, allowPublicKeyRetrieval: true })
      await c.end()
      return true
    } catch (err) {
      // CI sets REQUIRE_MYSQL so a broken database service fails the run
      if (process.env.REQUIRE_MYSQL) {
        throw new Error(`REQUIRE_MYSQL is set but MySQL is unreachable at ${MY.host}:${MY.port}: ${String(err)}`)
      }
      return false
    }
  })()
  return availability
}

/** a plain connection for setting up and checking, outside the app's driver */
export function adminConnection(): Promise<mysql.Connection> {
  // a fresh server has not cached the password: without TLS the login needs its key
  return mysql.createConnection({ ...MY, allowPublicKeyRetrieval: true, multipleStatements: true, supportBigNumbers: true, bigNumberStrings: true, dateStrings: true })
}

export function makeMysqlConnection(overrides: Partial<DbConnection> = {}): DbConnection {
  return {
    id: 'it-my-' + Math.random().toString(36).slice(2, 8),
    name: 'Integration MySQL',
    driver: 'mysql',
    config: {
      host: MY.host,
      port: MY.port,
      database: MY.database,
      username: MY.user,
      ssl: { mode: 'disable' },
      connectTimeoutMs: 5000,
      poolSize: 4
    },
    accessMode: 'read-write',
    production: false,
    color: 'blue',
    tags: ['integration'],
    groupId: null,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    ...overrides
  }
}

export async function connectMysql(overrides: Partial<DbConnection> = {}): Promise<DriverSession> {
  return driverRegistry.forEngine('mysql').connect({
    connection: makeMysqlConnection(overrides),
    secretProvider: async () => MY.password
  })
}
