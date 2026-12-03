import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js'
import { z } from 'zod'

export const KEY = 'tv_live_test'

export interface FakeRemote {
  fetch: typeof fetch
  /** Every request that reached the remote. */
  requests: Array<{ method: string; url: string; headers: Headers; body: string }>
  /** When set, answers instead of the MCP server. Return undefined to fall through. */
  intercept?: (body: string) => Response | undefined
}

/** A stand-in for https://twitterviewer.ai/mcp: stateless Streamable HTTP behind Bearer auth, entirely in memory. */
export function fakeRemote({ json = true }: { json?: boolean } = {}): FakeRemote {
  const remote: FakeRemote = {
    requests: [],
    fetch: async (input, init) => {
      const request = new Request(input, init)
      const body = await request.clone().text()
      remote.requests.push({ method: request.method, url: request.url, headers: request.headers, body })
      const intercepted = remote.intercept?.(body)
      if (intercepted) return intercepted
      if (request.headers.get('authorization') !== `Bearer ${KEY}` && !isAnonymousDiscovery(request, body)) {
        return Response.json({ error: { code: 'UNAUTHORIZED', message: 'Invalid API key or access token.' } }, { status: 401 })
      }
      const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: json })
      await createServer().connect(transport)
      return transport.handleRequest(request)
    },
  }
  return remote
}

/** The site lets this proxy list tools without a key: its User-Agent, no Authorization, handshake or listing only. */
function isAnonymousDiscovery(request: Request, body: string): boolean {
  if (request.headers.has('authorization') || !request.headers.get('user-agent')?.startsWith('twitterviewer-mcp/')) return false
  const { method } = JSON.parse(body) as { method?: string }
  return ['initialize', 'notifications/initialized', 'tools/list', 'ping'].includes(method ?? '')
}

function createServer(): McpServer {
  const server = new McpServer({ name: 'fake-remote', version: '9.9.9', title: 'Fake Remote' }, { instructions: 'Remote instructions.' })

  server.registerTool(
    'echo',
    { title: 'Echo', description: 'Echoes the text.', inputSchema: { text: z.string() }, annotations: { readOnlyHint: true } },
    async ({ text }) => ({
      content: [
        { type: 'text' as const, text },
        { type: 'text' as const, text: 'Credits: 1 used, 49 remaining.' },
      ],
      _meta: { 'example.com/trace': 'abc' },
    }),
  )
  server.registerTool('broke', { description: 'Always reports a tool error.' }, async () => ({ content: [{ type: 'text' as const, text: 'Not enough credits.' }], isError: true }))
  server.registerTool('slow', { description: 'Reports progress, then answers.' }, async (extra) => {
    const progressToken = extra._meta?.progressToken
    if (progressToken !== undefined) await extra.sendNotification({ method: 'notifications/progress', params: { progressToken, progress: 1, total: 2 } })
    await new Promise((resolve) => setTimeout(resolve, 200))
    return { content: [{ type: 'text' as const, text: 'done' }] }
  })
  server.registerResource('guide', 'fake://guide', { description: 'A guide.' }, async (uri) => ({ contents: [{ uri: uri.href, text: 'Guide text' }] }))
  server.registerPrompt('summarize', { description: 'Summarize.' }, async () => ({ messages: [{ role: 'user' as const, content: { type: 'text' as const, text: 'Summarize this.' } }] }))
  return server
}
