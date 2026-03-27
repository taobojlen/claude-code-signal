import { spawn, type Subprocess } from 'bun'

export interface SignalEnvelope {
  source: string
  sourceNumber?: string
  sourceUuid?: string
  sourceName?: string
  sourceDevice?: number
  timestamp: number
  dataMessage?: {
    timestamp: number
    message: string | null
    expiresInSeconds?: number
    viewOnce?: boolean
    attachments?: Array<{
      contentType: string
      filename?: string
      id?: string
      size?: number
    }>
  }
  syncMessage?: {
    sentMessage?: {
      destination?: string
      destinationNumber?: string
      timestamp: number
      message: string | null
    }
  }
}

export type MessageCallback = (envelope: SignalEnvelope) => void

interface PendingRequest {
  resolve: (result: unknown) => void
  reject: (error: Error) => void
}

interface JsonRpcRequest {
  jsonrpc: '2.0'
  method: string
  params?: Record<string, unknown>
  id: string
}

interface JsonRpcResponse {
  jsonrpc: '2.0'
  result?: unknown
  error?: { code: number; message: string; data?: unknown }
  id?: string
}

interface JsonRpcNotification {
  jsonrpc: '2.0'
  method: string
  params: Record<string, unknown>
}

export interface SignalCliOptions {
  account: string
  cliPath?: string
  mode?: 'spawn' | 'tcp' | 'http'
  tcpAddress?: string
  httpAddress?: string
}

export class SignalCli {
  private account: string
  private cliPath: string
  private mode: string
  private tcpAddress?: string
  private httpAddress?: string

  private proc: Subprocess | null = null
  private nextId = 1
  private pending = new Map<string, PendingRequest>()
  private messageCallbacks: MessageCallback[] = []
  private lineBuffer = ''

  constructor(opts: SignalCliOptions) {
    this.account = opts.account
    this.cliPath = opts.cliPath ?? 'signal-cli'
    this.mode = opts.mode ?? 'spawn'
    this.tcpAddress = opts.tcpAddress
    this.httpAddress = opts.httpAddress
  }

  async start(): Promise<void> {
    if (this.mode === 'http') {
      // HTTP mode: signal-cli daemon already running, just verify connectivity
      const addr = this.httpAddress ?? 'localhost:7583'
      const res = await fetch(`http://${addr}/api/v1/check`)
      if (!res.ok) throw new Error(`signal-cli HTTP daemon not reachable at ${addr}`)
      this.startHttpEventStream(addr)
      return
    }

    if (this.mode === 'tcp') {
      await this.connectTcp()
      return
    }

    // Spawn mode
    this.proc = spawn({
      cmd: [this.cliPath, '-a', this.account, 'jsonRpc'],
      stdin: 'pipe',
      stdout: 'pipe',
      stderr: 'pipe',
    })

    this.readLines(this.proc.stdout as ReadableStream<Uint8Array>)
  }

  private async connectTcp(): Promise<void> {
    const addr = this.tcpAddress ?? 'localhost:7583'
    const [host, portStr] = addr.split(':')
    const port = parseInt(portStr, 10)

    const socket = await Bun.connect({
      hostname: host,
      port,
      socket: {
        data: (_socket, data) => {
          this.processData(new TextDecoder().decode(data))
        },
        error: (_socket, err) => {
          console.error('signal-cli TCP error:', err)
        },
        close: () => {
          console.error('signal-cli TCP connection closed')
        },
      },
    })

    // Override writeRequest for TCP
    this._writeRaw = (line: string) => {
      socket.write(line + '\n')
    }
  }

  private _writeRaw: ((line: string) => void) | null = null

  private writeRequest(req: JsonRpcRequest): void {
    const line = JSON.stringify(req)
    if (this._writeRaw) {
      this._writeRaw(line)
      return
    }
    const stdin = this.proc?.stdin
    if (!stdin || typeof stdin === 'number') throw new Error('signal-cli not started')
    stdin.write(line + '\n')
  }

  private async readLines(stdout: ReadableStream<Uint8Array>): Promise<void> {
    const reader = stdout.getReader()
    const decoder = new TextDecoder()
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        this.processData(decoder.decode(value, { stream: true }))
      }
    } catch {
      // stream closed
    }
  }

  private processData(chunk: string): void {
    this.lineBuffer += chunk
    const lines = this.lineBuffer.split('\n')
    this.lineBuffer = lines.pop() ?? ''

    for (const line of lines) {
      const trimmed = line.trim()
      if (!trimmed) continue
      try {
        this.handleJsonRpc(JSON.parse(trimmed))
      } catch {
        // ignore unparseable lines
      }
    }
  }

  private handleJsonRpc(msg: JsonRpcResponse | JsonRpcNotification): void {
    // Response to a request we made
    if ('id' in msg && msg.id != null) {
      const pending = this.pending.get(String(msg.id))
      if (pending) {
        this.pending.delete(String(msg.id))
        const resp = msg as JsonRpcResponse
        if (resp.error) {
          pending.reject(new Error(`signal-cli error: ${resp.error.message}`))
        } else {
          pending.resolve(resp.result)
        }
      }
      return
    }

    // Notification (incoming message)
    const notif = msg as JsonRpcNotification
    if (notif.method === 'receive' && notif.params) {
      const params = notif.params as Record<string, unknown>
      const result = params.result as Record<string, unknown> | undefined
      const envelope = (params.envelope ?? result?.envelope) as SignalEnvelope | undefined
      if (envelope) {
        for (const cb of this.messageCallbacks) {
          try {
            cb(envelope)
          } catch (e) {
            console.error('Message callback error:', e)
          }
        }
      }
    }
  }

  private async startHttpEventStream(addr: string): Promise<void> {
    const res = await fetch(`http://${addr}/api/v1/events`)
    if (!res.body) throw new Error('No SSE body from signal-cli HTTP daemon')
    const reader = res.body.getReader()
    const decoder = new TextDecoder()
    let buf = ''

    ;(async () => {
      try {
        while (true) {
          const { done, value } = await reader.read()
          if (done) break
          buf += decoder.decode(value, { stream: true })
          const events = buf.split('\n\n')
          buf = events.pop() ?? ''
          for (const event of events) {
            const dataLine = event
              .split('\n')
              .find((l) => l.startsWith('data:'))
            if (!dataLine) continue
            try {
              const data = JSON.parse(dataLine.slice(5).trim())
              const envelope = data.envelope as SignalEnvelope | undefined
              if (envelope) {
                for (const cb of this.messageCallbacks) {
                  try {
                    cb(envelope)
                  } catch (e) {
                    console.error('Message callback error:', e)
                  }
                }
              }
            } catch {
              // ignore
            }
          }
        }
      } catch {
        // stream ended
      }
    })()
  }

  async rpc(method: string, params?: Record<string, unknown>): Promise<unknown> {
    if (this.mode === 'http') {
      const addr = this.httpAddress ?? 'localhost:7583'
      const body: JsonRpcRequest = {
        jsonrpc: '2.0',
        method,
        params: { ...params, account: this.account },
        id: String(this.nextId++),
      }
      const res = await fetch(`http://${addr}/api/v1/rpc`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })
      const json = (await res.json()) as JsonRpcResponse
      if (json.error) throw new Error(`signal-cli error: ${json.error.message}`)
      return json.result
    }

    const id = String(this.nextId++)
    const req: JsonRpcRequest = { jsonrpc: '2.0', method, id, params }

    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      this.writeRequest(req)
      // Timeout after 30s
      setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id)
          reject(new Error(`signal-cli RPC timeout: ${method}`))
        }
      }, 30_000)
    })
  }

  async sendMessage(
    recipient: string,
    message: string,
    attachments?: string[],
  ): Promise<unknown> {
    const params: Record<string, unknown> = { recipient, message }
    if (attachments?.length) params.attachments = attachments
    return this.rpc('send', params)
  }

  onMessage(callback: MessageCallback): void {
    this.messageCallbacks.push(callback)
  }

  async stop(): Promise<void> {
    if (this.proc) {
      this.proc.kill()
      this.proc = null
    }
  }
}
