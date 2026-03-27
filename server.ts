#!/usr/bin/env bun
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import {
  ListToolsRequestSchema,
  CallToolRequestSchema,
} from '@modelcontextprotocol/sdk/types.js'
import { z } from 'zod'
import { SignalCli, type SignalEnvelope } from './signal-cli.js'
import { AccessControl } from './access.js'

// --- Configuration from environment -----------------------------------------
const SIGNAL_ACCOUNT = process.env.SIGNAL_ACCOUNT
if (!SIGNAL_ACCOUNT) {
  console.error('SIGNAL_ACCOUNT environment variable is required (e.g. +1234567890)')
  process.exit(1)
}

const signalCli = new SignalCli({
  account: SIGNAL_ACCOUNT,
  cliPath: process.env.SIGNAL_CLI_PATH,
  mode: (process.env.SIGNAL_CLI_MODE as 'spawn' | 'tcp' | 'http') ?? 'spawn',
  tcpAddress: process.env.SIGNAL_CLI_TCP,
  httpAddress: process.env.SIGNAL_CLI_HTTP,
})

const access = new AccessControl(process.env.SIGNAL_STATE_DIR)

// Track the most recent allowed sender for permission relay replies
let lastAllowedSender: string | null = null

// --- MCP server -------------------------------------------------------------
const mcp = new Server(
  { name: 'signal', version: '0.1.0' },
  {
    capabilities: {
      experimental: {
        'claude/channel': {},
        'claude/channel/permission': {},
      },
      tools: {},
    },
    instructions: [
      'Messages from Signal arrive as <channel source="signal" sender="..." sender_name="...">.',
      'Reply using the reply tool, passing the sender from the tag.',
      'The sender is a phone number in international format (e.g. +1234567890).',
    ].join(' '),
  },
)

// --- Tools: reply, pair, allow ----------------------------------------------
mcp.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    {
      name: 'reply',
      description: 'Send a message back to a Signal user',
      inputSchema: {
        type: 'object' as const,
        properties: {
          sender: {
            type: 'string',
            description: 'Phone number to reply to (from the channel tag sender attribute)',
          },
          text: {
            type: 'string',
            description: 'The message to send',
          },
        },
        required: ['sender', 'text'],
      },
    },
    {
      name: 'pair',
      description: 'Complete a pending pairing by entering the code shown in Signal',
      inputSchema: {
        type: 'object' as const,
        properties: {
          code: {
            type: 'string',
            description: 'The 6-character pairing code',
          },
        },
        required: ['code'],
      },
    },
    {
      name: 'allow',
      description: 'Directly add a phone number to the Signal allowlist',
      inputSchema: {
        type: 'object' as const,
        properties: {
          number: {
            type: 'string',
            description: 'Phone number in international format (e.g. +1234567890)',
          },
        },
        required: ['number'],
      },
    },
  ],
}))

mcp.setRequestHandler(CallToolRequestSchema, async (req) => {
  const { name, arguments: args } = req.params

  if (name === 'reply') {
    const { sender, text } = args as { sender: string; text: string }
    try {
      await signalCli.sendMessage(sender, text)
      return { content: [{ type: 'text' as const, text: 'sent' }] }
    } catch (e) {
      return {
        content: [{ type: 'text' as const, text: `Failed to send: ${e}` }],
        isError: true,
      }
    }
  }

  if (name === 'pair') {
    const { code } = args as { code: string }
    const result = access.completePairing(code)
    if (result.success) {
      // Notify the paired sender
      try {
        await signalCli.sendMessage(
          result.sender!,
          'Pairing successful! Your messages will now be forwarded to Claude.',
        )
      } catch {
        // best effort
      }
      return {
        content: [
          {
            type: 'text' as const,
            text: `Paired successfully. Added ${result.sender} to allowlist.`,
          },
        ],
      }
    }
    return {
      content: [{ type: 'text' as const, text: result.error! }],
      isError: true,
    }
  }

  if (name === 'allow') {
    const { number } = args as { number: string }
    access.addSender(number)
    return {
      content: [
        { type: 'text' as const, text: `Added ${number} to allowlist.` },
      ],
    }
  }

  throw new Error(`Unknown tool: ${name}`)
})

// --- Permission relay -------------------------------------------------------
const PermissionRequestSchema = z.object({
  method: z.literal('notifications/claude/channel/permission_request'),
  params: z.object({
    request_id: z.string(),
    tool_name: z.string(),
    description: z.string(),
    input_preview: z.string(),
  }),
})

mcp.setNotificationHandler(PermissionRequestSchema, async ({ params }) => {
  // Send permission prompt to the most recent sender
  const target = lastAllowedSender
  if (!target) return

  const msg = [
    `🔐 Claude wants to run ${params.tool_name}:`,
    params.description,
    '',
    `Reply "yes ${params.request_id}" or "no ${params.request_id}"`,
  ].join('\n')

  try {
    await signalCli.sendMessage(target, msg)
  } catch (e) {
    console.error('Failed to relay permission prompt:', e)
  }
})

// --- Permission verdict regex -----------------------------------------------
const PERMISSION_REPLY_RE = /^\s*(y|yes|n|no)\s+([a-km-z]{5})\s*$/i

// --- Inbound: Signal → Claude -----------------------------------------------
function handleIncomingMessage(envelope: SignalEnvelope): void {
  const sender = envelope.sourceNumber ?? envelope.source
  if (!sender) return

  // Extract message text
  let text: string | null = null
  if (envelope.dataMessage?.message) {
    text = envelope.dataMessage.message
  } else if (envelope.syncMessage?.sentMessage?.message) {
    // Sync messages from our own account — skip these
    return
  }

  if (!text) return

  // Check if sender is allowed
  if (!access.isAllowed(sender)) {
    // Start pairing
    const code = access.startPairing(sender)
    signalCli
      .sendMessage(
        sender,
        `Pairing code: ${code}\n\nRun the pair tool with this code in Claude Code to authorize your number.`,
      )
      .catch((e) => console.error('Failed to send pairing code:', e))
    return
  }

  // Track last allowed sender for permission relay
  lastAllowedSender = sender

  // Check for permission verdict
  const verdict = PERMISSION_REPLY_RE.exec(text)
  if (verdict) {
    mcp
      .notification({
        method: 'notifications/claude/channel/permission',
        params: {
          request_id: verdict[2].toLowerCase(),
          behavior: verdict[1].toLowerCase().startsWith('y') ? 'allow' : 'deny',
        },
      })
      .catch((e) => console.error('Failed to send permission verdict:', e))
    return
  }

  // Forward to Claude
  mcp
    .notification({
      method: 'notifications/claude/channel',
      params: {
        content: text,
        meta: {
          sender,
          sender_name: envelope.sourceName ?? sender,
          timestamp: String(envelope.timestamp),
        },
      },
    })
    .catch((e) => console.error('Failed to forward message to Claude:', e))
}

// --- Start ------------------------------------------------------------------
signalCli.onMessage(handleIncomingMessage)

await mcp.connect(new StdioServerTransport())
await signalCli.start()
