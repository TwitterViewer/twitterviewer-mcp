import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport, StreamableHTTPError } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { ErrorCode, McpError, ResultSchema, type ServerCapabilities } from '@modelcontextprotocol/sdk/types.js'
import { VERSION } from './version.js'

export const DEFAULT_BASE_URL = 'https://twitterviewer.ai'
export const API_KEY_URL = 'https://twitterviewer.ai/account/api'
export const PRICING_URL = 'https://twitterviewer.ai/pricing'

const CONNECT_TIMEOUT_MS = 10_000
/** Long profile conversions can take well over the SDK default of 60 seconds. */
const REQUEST_TIMEOUT_MS = 180_000

export interface ProxyOptions {
  /** Sent as `Authorization: Bearer <key>`. */
  apiKey?: string | undefined
  /** Site that hosts `/mcp`. Defaults to {@link DEFAULT_BASE_URL}. */
  baseUrl?: string | undefined
  /** Replaces the global `fetch`. */
  fetch?: typeof fetch
  connectTimeoutMs?: number
  requestTimeoutMs?: number
}

/**
 * Builds a local MCP server that forwards every request to the remote Streamable HTTP server.
 * Nothing about tools is defined here: names, descriptions, schemas and results all come from the remote.
 */
export async function createProxyServer(options: ProxyOptions = {}): Promise<Server> {
  const apiKey = options.apiKey?.trim() || undefined
  const url = new URL(`${(options.baseUrl?.trim() || DEFAULT_BASE_URL).replace(/\/+$/, '')}/mcp`)
  const baseFetch = options.fetch ?? fetch
  const connectTimeout = options.connectTimeoutMs ?? CONNECT_TIMEOUT_MS
  const requestTimeout = options.requestTimeoutMs ?? REQUEST_TIMEOUT_MS

  const open = async (): Promise<Client> => {
    const client = new Client({ name: 'twitterviewer-mcp', version: VERSION })
    const transport = new StreamableHTTPClientTransport(url, {
      requestInit: {
        headers: {
          'user-agent': `twitterviewer-mcp/${VERSION}`,
          ...(apiKey && { authorization: `Bearer ${apiKey}` }),
        },
      },
      // The remote is stateless and has no server-initiated stream. Answering the optional GET locally
      // keeps it from counting against the account's per-minute request limit.
      fetch: async (input, init) => (init?.method === 'GET' ? new Response(null, { status: 405 }) : baseFetch(input, init)),
    })
    await client.connect(transport, { timeout: connectTimeout })
    return client
  }

  let upstream: Promise<Client> | undefined
  const connect = (): Promise<Client> =>
    (upstream ??= open().catch((error: unknown) => {
      upstream = undefined
      throw error
    }))

  const explain = (error: unknown): string => describeFailure(error, { hasKey: apiKey !== undefined, url })

  // The handshake with the local client has to announce the remote's capabilities, so connect first.
  // A failure here is not fatal: the next request tries again and reports what is wrong.
  let remote: Client | undefined
  let problem: string | undefined
  try {
    remote = await connect()
  } catch (error) {
    problem = explain(error)
  }

  const instructions = remote ? remote.getInstructions() : problem
  const server = new Server(remote?.getServerVersion() ?? { name: 'twitterviewer', title: 'TwitterViewer', version: VERSION }, {
    capabilities: forwardableCapabilities(remote?.getServerCapabilities()),
    ...(instructions && { instructions }),
  })

  // `initialize` and `ping` are answered by the local server; everything else lands here.
  server.fallbackRequestHandler = async (request, extra) => {
    const progressToken = request.params?._meta?.progressToken
    try {
      const client = await connect()
      return await client.request({ method: request.method, params: request.params }, ResultSchema, {
        signal: extra.signal,
        timeout: requestTimeout,
        ...(progressToken !== undefined && {
          onprogress: (progress) => {
            void extra.sendNotification({ method: 'notifications/progress', params: { ...progress, progressToken } })
          },
        }),
      })
    } catch (error) {
      // A JSON-RPC error from the remote passes through with its code, message and data.
      if (error instanceof McpError && error.code !== ErrorCode.RequestTimeout && error.code !== ErrorCode.ConnectionClosed) {
        throw rpcError(error.code, error.message.replace(`MCP error ${error.code}: `, ''), error.data)
      }
      // Failed tool calls are returned as tool results so the model can read the reason.
      if (request.method === 'tools/call') return { content: [{ type: 'text', text: explain(error) }], isError: true }
      throw rpcError(ErrorCode.InternalError, explain(error))
    }
  }

  server.onclose = () => {
    void upstream?.then((client) => client.close()).catch(() => {})
  }

  return server
}

/** Drops what a request/response proxy cannot deliver: change notifications, subscriptions, logging and tasks. */
function forwardableCapabilities(remote: ServerCapabilities | undefined): ServerCapabilities {
  if (!remote) return { tools: {} }
  const { tools, resources, prompts, completions, experimental } = remote
  return {
    ...(tools && { tools: {} }),
    ...(resources && { resources: {} }),
    ...(prompts && { prompts: {} }),
    ...(completions && { completions }),
    ...(experimental && { experimental }),
  }
}

/** The SDK sends `code`, `message` and `data` of a thrown error as they are. `McpError` would prefix the message again. */
function rpcError(code: number, message: string, data?: unknown): Error {
  return Object.assign(new Error(message), { code, data })
}

function describeFailure(error: unknown, { hasKey, url }: { hasKey: boolean; url: URL }): string {
  if (error instanceof StreamableHTTPError) {
    if (error.code === 401) {
      return hasKey
        ? `TwitterViewer rejected the API key. Check TWITTERVIEWER_API_KEY or create a new key at ${API_KEY_URL} , then restart your MCP client.`
        : `TWITTERVIEWER_API_KEY is not set. Create an API key (needs Plus) at ${API_KEY_URL} , add it to this server's environment and restart your MCP client.`
    }
    const api = apiError(error.message)
    if (error.code === 402 && api?.details?.reason === 'PLUS_REQUIRED') {
      return `The account behind this API key does not have Plus, which the TwitterViewer MCP server requires. Subscribe at ${PRICING_URL} , then try again.`
    }
    if (error.code === 429) return `Too many requests. Retry in ${api?.retryAfterSec ?? 60} seconds.`
    return `The TwitterViewer MCP server returned an error (HTTP ${error.code})${api?.message ? `: ${api.message}` : '. Try again.'}`
  }
  if (error instanceof McpError && error.code === ErrorCode.RequestTimeout) {
    return 'The TwitterViewer MCP server did not answer in time. The request may still complete on the server, so check your credits before retrying.'
  }
  const cause = error instanceof Error ? ((error.cause as Error | undefined)?.message ?? error.message) : String(error)
  return `Could not reach ${url.href}: ${cause}`
}

interface ApiErrorBody {
  message?: string
  retryAfterSec?: number
  details?: { reason?: string }
}

/** The SDK puts the HTTP response body at the end of its error message. */
function apiError(message: string): ApiErrorBody | undefined {
  const start = message.indexOf('{')
  if (start < 0) return undefined
  try {
    return (JSON.parse(message.slice(start)) as { error?: ApiErrorBody }).error
  } catch {
    return undefined
  }
}
