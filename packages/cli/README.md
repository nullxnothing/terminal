# Terminal

A Solana memecoin terminal for the trenches, with your own `claude` or `codex` login as the analyst, and a read-only MCP server so your agent sees the same screener, token dossiers, holder, rug and LARP checks, candles and trades.

Website: https://theterminal.tech

Terminal is not published to a package registry yet. Run it from source (Node 22.18+, no build step):

```sh
git clone https://github.com/nullxnothing/terminal.git && cd terminal
npm install
npm run terminal -- doctor    # checks Node, the terminal, the optional claude/codex CLI and every data source
npm run terminal              # start
```

Try it on sample data: `npm run terminal -- --fixtures`.

## Use it from Claude or Codex

| Client | One line |
|---|---|
| Claude Code (hosted connector) | `claude mcp add --transport http terminal https://theterminal.tech/mcp` |
| Claude Desktop, Cursor, Codex and others (local) | `npm run terminal -- mcp install claude-desktop --node` (or `cursor`, `codex`, `generic`) |

`npm run terminal -- mcp doctor` checks the connection. The MCP server has no tool that can build, sign or send a transaction.

## Status

Pre-1.0 and early. Trading is simulated (paper) by default and live trading is experimental; a real trade is signed by your own wallet and its keys never enter Terminal. Not financial advice.

The `dexterm` command still works and runs Terminal.

Source, install scripts and the full safety model: https://github.com/nullxnothing/terminal. License: AGPL-3.0-only.
