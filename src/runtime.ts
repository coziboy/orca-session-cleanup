// Calls Orca's local runtime RPC directly, the way the `orca` CLI does: one JSON line with the
// auth token from `orca-runtime.json` over the runtime's unix socket. This is an internal,
// unversioned API. It is used only for what the CLI and plugin API cannot do yet:
// `agentSession.close` (close a chat) and `worktree.sleep` (sleep a workspace).
import { readFileSync } from 'node:fs'
import { createConnection } from 'node:net'
import { randomUUID } from 'node:crypto'

const METADATA = `${process.env.HOME}/Library/Application Support/orca/orca-runtime.json`

export type RpcCaller = (method: string, params: Record<string, unknown>) => Promise<any>

export const callRuntime: RpcCaller = (method, params) =>
  new Promise((resolve, reject) => {
    let meta: any
    try {
      meta = JSON.parse(readFileSync(process.env.ORCA_RUNTIME_METADATA || METADATA, 'utf8'))
    } catch (e) {
      return reject(new Error(`cannot read Orca runtime metadata: ${(e as Error).message}`))
    }
    const transport = (meta.transports ?? []).find((t: any) => t.kind === 'unix')
    if (!transport || !meta.authToken) return reject(new Error('Orca runtime metadata has no unix socket or token'))

    const socket = createConnection(transport.endpoint)
    let buf = ''
    let done = false
    const finish = (err: Error | null, value?: unknown) => {
      if (done) return
      done = true
      clearTimeout(timer)
      socket.destroy()
      err ? reject(err) : resolve(value)
    }
    const timer = setTimeout(() => finish(new Error(`${method}: timed out`)), 30_000)
    socket.setEncoding('utf8')
    socket.on('error', (e) => finish(e))
    socket.on('close', () => finish(new Error(`${method}: connection closed before a reply`)))
    socket.on('data', (chunk) => {
      buf += chunk
      const nl = buf.indexOf('\n')
      if (nl < 0) return
      let reply: any
      try {
        reply = JSON.parse(buf.slice(0, nl))
      } catch {
        return finish(new Error(`${method}: bad reply`))
      }
      if (reply.ok === false) return finish(new Error(`${method}: ${JSON.stringify(reply.error ?? reply)}`))
      finish(null, reply.result)
    })
    socket.write(`${JSON.stringify({ id: randomUUID(), authToken: meta.authToken, method, params })}\n`)
  })
