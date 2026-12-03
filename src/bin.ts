#!/usr/bin/env node
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { API_KEY_URL, DEFAULT_BASE_URL, createProxyServer } from './proxy.js'
import { VERSION } from './version.js'

const HELP = `twitterviewer-mcp ${VERSION}

Local stdio MCP server that forwards to the hosted TwitterViewer MCP server.
It is meant to be started by an MCP client, for example with: npx -y twitterviewer-mcp

Environment:
  TWITTERVIEWER_API_KEY    API key (needs Plus), from ${API_KEY_URL}
  TWITTERVIEWER_BASE_URL   Site that hosts /mcp (default ${DEFAULT_BASE_URL})

Options:
  -h, --help       Show this help
  -v, --version    Show the version
`

async function main(args: string[]): Promise<void> {
  if (args.includes('-h') || args.includes('--help')) return void process.stdout.write(HELP)
  if (args.includes('-v') || args.includes('--version')) return void process.stdout.write(`${VERSION}\n`)

  // stdout carries the protocol; anything for humans goes to stderr.
  const apiKey = process.env.TWITTERVIEWER_API_KEY
  if (!apiKey?.trim()) console.error(`twitterviewer-mcp: TWITTERVIEWER_API_KEY is not set. Create a key (needs Plus) at ${API_KEY_URL}`)
  const server = await createProxyServer({ apiKey, baseUrl: process.env.TWITTERVIEWER_BASE_URL })
  server.onerror = (error) => console.error(`twitterviewer-mcp: ${error.message}`)
  await server.connect(new StdioServerTransport())
}

main(process.argv.slice(2)).catch((error: unknown) => {
  console.error(`twitterviewer-mcp: ${error instanceof Error ? error.message : String(error)}`)
  process.exitCode = 1
})
