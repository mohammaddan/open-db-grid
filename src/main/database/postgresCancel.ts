// Query cancellation through the protocol's CancelRequest message.
//
// Unlike SELECT pg_cancel_backend(…) this needs no database session: it takes
// no connection slot, so it also works when the server is already full.

import { connect } from 'node:net'

const CANCEL_REQUEST_CODE = 80877102

/** what pg keeps from the server's BackendKeyData message */
interface BackendKey {
  processID?: number | null
  secretKey?: number | null
}

/**
 * Asks the server to cancel whatever `client` is running. Resolves once the
 * server closed the request (the signal is sent by then); rejects when it could
 * not be delivered.
 */
export function cancelRunningQuery(
  client: unknown,
  host: string,
  port: number,
  timeoutMs = 5_000
): Promise<void> {
  const { processID, secretKey } = client as BackendKey
  if (processID == null || secretKey == null) {
    return Promise.reject(new Error('The server sent no cancellation key for this connection.'))
  }
  const message = Buffer.alloc(16)
  message.writeInt32BE(16, 0)
  message.writeInt32BE(CANCEL_REQUEST_CODE, 4)
  message.writeInt32BE(processID, 8)
  message.writeInt32BE(secretKey, 12)

  return new Promise((resolve, reject) => {
    // a host starting with "/" is a unix socket directory, as in libpq
    const socket = host.startsWith('/') ? connect(`${host}/.s.PGSQL.${port}`) : connect(port, host)
    let sent = false
    socket.setTimeout(timeoutMs, () => socket.destroy(new Error('The cancellation request timed out.')))
    socket.once('connect', () => {
      socket.write(message, () => {
        sent = true
      })
    })
    socket.on('error', (err: NodeJS.ErrnoException) => {
      // some servers reset instead of closing after they handled the request
      if (sent && err.code === 'ECONNRESET') resolve()
      else reject(err)
    })
    socket.once('close', () => resolve())
    socket.resume()
  })
}
