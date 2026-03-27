import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs'
import { join } from 'path'
import { homedir } from 'os'

interface PendingPairing {
  code: string
  sender: string
  expires: number
}

interface AccessState {
  allowlist: string[]
  pendingPairings: PendingPairing[]
}

const PAIRING_TTL_MS = 5 * 60 * 1000 // 5 minutes
const CODE_LENGTH = 6
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789' // no ambiguous chars

export class AccessControl {
  private state: AccessState
  private stateDir: string
  private statePath: string

  constructor(stateDir?: string) {
    this.stateDir = stateDir ?? join(homedir(), '.claude', 'channels', 'signal')
    this.statePath = join(this.stateDir, 'access.json')
    this.state = this.load()
  }

  private load(): AccessState {
    try {
      if (existsSync(this.statePath)) {
        return JSON.parse(readFileSync(this.statePath, 'utf-8'))
      }
    } catch {
      // corrupted file, start fresh
    }
    return { allowlist: [], pendingPairings: [] }
  }

  private save(): void {
    mkdirSync(this.stateDir, { recursive: true })
    writeFileSync(this.statePath, JSON.stringify(this.state, null, 2))
  }

  private pruneExpired(): void {
    const now = Date.now()
    this.state.pendingPairings = this.state.pendingPairings.filter(
      (p) => p.expires > now,
    )
  }

  private generateCode(): string {
    let code = ''
    for (let i = 0; i < CODE_LENGTH; i++) {
      code += CODE_CHARS[Math.floor(Math.random() * CODE_CHARS.length)]
    }
    return code
  }

  isAllowed(sender: string): boolean {
    return this.state.allowlist.includes(sender)
  }

  startPairing(sender: string): string {
    this.pruneExpired()
    // Remove any existing pairing for this sender
    this.state.pendingPairings = this.state.pendingPairings.filter(
      (p) => p.sender !== sender,
    )
    const code = this.generateCode()
    this.state.pendingPairings.push({
      code,
      sender,
      expires: Date.now() + PAIRING_TTL_MS,
    })
    this.save()
    return code
  }

  completePairing(code: string): { success: boolean; sender?: string; error?: string } {
    this.pruneExpired()
    const idx = this.state.pendingPairings.findIndex(
      (p) => p.code.toUpperCase() === code.toUpperCase(),
    )
    if (idx === -1) {
      return { success: false, error: 'Invalid or expired pairing code' }
    }
    const pairing = this.state.pendingPairings[idx]
    this.state.pendingPairings.splice(idx, 1)
    if (!this.state.allowlist.includes(pairing.sender)) {
      this.state.allowlist.push(pairing.sender)
    }
    this.save()
    return { success: true, sender: pairing.sender }
  }

  addSender(number: string): void {
    if (!this.state.allowlist.includes(number)) {
      this.state.allowlist.push(number)
      this.save()
    }
  }

  removeSender(number: string): void {
    this.state.allowlist = this.state.allowlist.filter((n) => n !== number)
    this.save()
  }

  listAllowed(): string[] {
    return [...this.state.allowlist]
  }
}
