# claude-code-signal

A Claude Code [channel plugin](https://code.claude.com/docs/en/channels) that bridges Signal messages to a running Claude Code session via [signal-cli](https://github.com/AsamK/signal-cli).

Send messages to Claude from Signal on your phone. Claude replies back through Signal.

## Prerequisites

- [Claude Code](https://code.claude.com) v2.1.80+, authenticated with claude.ai
- [Bun](https://bun.sh) runtime
- [signal-cli](https://github.com/AsamK/signal-cli) — native Linux build, no Java required

### Installing signal-cli (Linux native)

Download the native build — no Java needed:

```bash
VERSION=$(curl -Ls -o /dev/null -w %{url_effective} https://github.com/AsamK/signal-cli/releases/latest | sed -e 's/^.*\/v//')
curl -L -O "https://github.com/AsamK/signal-cli/releases/download/v${VERSION}/signal-cli-${VERSION}-Linux-native.tar.gz"
sudo tar xf "signal-cli-${VERSION}-Linux-native.tar.gz" -C /opt
sudo ln -sf /opt/signal-cli /usr/local/bin/
```

Verify: `signal-cli --version`

### Setting up a Signal account

Link to your existing Signal account (recommended):

```bash
signal-cli link -n "claude-code"
```

This prints a `tsdevice:` URI. Generate a QR code from it (e.g. `qrencode -t ANSI 'tsdevice:...'`) and scan it from your Signal app under Settings → Linked Devices.

Or register a new number:

```bash
signal-cli -a +1234567890 register
signal-cli -a +1234567890 verify CODE
```

## Setup

1. Clone and install dependencies:
   ```bash
   cd claude-code-signal
   bun install
   ```

2. Set your Signal account number:
   ```bash
   export SIGNAL_ACCOUNT=+1234567890
   ```

3. Start Claude Code with the channel:
   ```bash
   claude --dangerously-load-development-channels server:signal
   ```

4. Send a message from Signal to your registered number. You'll receive a pairing code.

5. In Claude Code, Claude will use the `pair` tool with your code, or you can ask it to pair you.

6. Once paired, your messages are forwarded to Claude and replies come back through Signal.

## Environment Variables

| Variable | Required | Default | Description |
|----------|----------|---------|-------------|
| `SIGNAL_ACCOUNT` | Yes | — | Phone number in international format |
| `SIGNAL_CLI_PATH` | No | `signal-cli` | Path to signal-cli binary |
| `SIGNAL_CLI_MODE` | No | `spawn` | Connection mode: `spawn`, `tcp`, or `http` |
| `SIGNAL_CLI_TCP` | No | `localhost:7583` | TCP address (when mode=tcp) |
| `SIGNAL_CLI_HTTP` | No | `localhost:7583` | HTTP address (when mode=http) |
| `SIGNAL_STATE_DIR` | No | `~/.claude/channels/signal/` | State directory for access control |

## Connection Modes

### Spawn (default)
The channel spawns `signal-cli jsonRpc` as a child process. Simplest setup — just set `SIGNAL_ACCOUNT`.

### TCP
Connect to a running `signal-cli daemon --tcp`:
```bash
signal-cli -a +1234567890 daemon --tcp=localhost:7583
```
```bash
SIGNAL_CLI_MODE=tcp SIGNAL_CLI_TCP=localhost:7583 SIGNAL_ACCOUNT=+1234567890 claude --dangerously-load-development-channels server:signal
```

### HTTP
Connect to a running `signal-cli daemon --http`:
```bash
signal-cli -a +1234567890 daemon --http=localhost:7583
```
```bash
SIGNAL_CLI_MODE=http SIGNAL_CLI_HTTP=localhost:7583 SIGNAL_ACCOUNT=+1234567890 claude --dangerously-load-development-channels server:signal
```

## Permission Relay

When Claude needs to run a tool that requires approval, the permission prompt is forwarded to you via Signal. Reply with `yes <code>` or `no <code>` to approve or deny remotely.

## Access Control

Only phone numbers on the allowlist can send messages to Claude. The allowlist is stored in `~/.claude/channels/signal/access.json`.

- **Pairing**: Unknown senders receive a pairing code. Use the `pair` tool in Claude Code.
- **Direct add**: Use the `allow` tool to add a number directly.
