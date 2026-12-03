import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js'
import { afterEach, describe, expect, it } from 'vitest'
import { API_KEY_URL, PRICING_URL, createProxyServer, type ProxyOptions } from '../src/proxy.js'
import { VERSION } from '../src/version.js'
import { KEY, fakeRemote } from './fake-remote.js'

const open: Client[] = []
afterEach(async () => {
  await Promise.all(open.splice(0).map((client) => client.close()))
})

/** A stdio-side client wired to the proxy in memory. */
async function connect(options: ProxyOptions): Promise<Client> {
  const server = await createProxyServer(options)
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
  await server.connect(serverSide)
  const client = new Client({ name: 'test', version: '1.0.0' })
  await client.connect(clientSide)
  open.push(client)
  return client
}

/** The same remote without the proxy, to compare answers. */
async function direct(fetchFn: typeof fetch): Promise<Client> {
  const client = new Client({ name: 'direct', version: '1.0.0' })
  await client.connect(
    new StreamableHTTPClientTransport(new URL('https://twitterviewer.ai/mcp'), {
      fetch: async (input, init) => (init?.method === 'GET' ? new Response(null, { status: 405 }) : fetchFn(input, init)),
      requestInit: { headers: { authorization: `Bearer ${KEY}` } },
    }),
  )
  open.push(client)
  return client
}

describe('forwarding', () => {
  it('announces the remote server info, instructions and capabilities', async () => {
    const remote = fakeRemote()
    const client = await connect({ apiKey: KEY, fetch: remote.fetch })
    expect(client.getServerVersion()).toMatchObject({ name: 'fake-remote', title: 'Fake Remote', version: '9.9.9' })
    expect(client.getInstructions()).toBe('Remote instructions.')
    // listChanged is dropped: the proxy cannot receive notifications from a stateless remote.
    expect(client.getServerCapabilities()).toEqual({ tools: {}, resources: {}, prompts: {} })
  })

  it('lists exactly the tools the remote lists', async () => {
    const remote = fakeRemote()
    const [viaProxy, viaRemote] = await Promise.all([
      connect({ apiKey: KEY, fetch: remote.fetch }).then((c) => c.listTools()),
      direct(remote.fetch).then((c) => c.listTools()),
    ])
    expect(viaProxy.tools.map((tool) => tool.name)).toEqual(['echo', 'broke', 'slow'])
    expect(viaProxy).toEqual(viaRemote)
  })

  it('passes arguments and the whole result through', async () => {
    const remote = fakeRemote()
    const client = await connect({ apiKey: KEY, fetch: remote.fetch })
    const result = await client.callTool({ name: 'echo', arguments: { text: 'hello' } })
    expect(result).toEqual({
      content: [
        { type: 'text', text: 'hello' },
        { type: 'text', text: 'Credits: 1 used, 49 remaining.' },
      ],
      _meta: { 'example.com/trace': 'abc' },
    })
  })

  it('passes tool errors from the remote through', async () => {
    const client = await connect({ apiKey: KEY, fetch: fakeRemote().fetch })
    expect(await client.callTool({ name: 'broke' })).toEqual({ content: [{ type: 'text', text: 'Not enough credits.' }], isError: true })
  })

  it('forwards resources and prompts', async () => {
    const client = await connect({ apiKey: KEY, fetch: fakeRemote().fetch })
    expect((await client.listResources()).resources.map((r) => r.uri)).toEqual(['fake://guide'])
    expect((await client.readResource({ uri: 'fake://guide' })).contents).toEqual([{ uri: 'fake://guide', text: 'Guide text' }])
    expect((await client.listPrompts()).prompts.map((p) => p.name)).toEqual(['summarize'])
    expect((await client.getPrompt({ name: 'summarize' })).messages).toHaveLength(1)
  })

  it('keeps the code and message of a JSON-RPC error', async () => {
    const remote = fakeRemote()
    const [proxied, plain] = await Promise.all([connect({ apiKey: KEY, fetch: remote.fetch }), direct(remote.fetch)])
    const failure = (client: Client) => client.readResource({ uri: 'fake://missing' }).then(
      () => undefined,
      (error: McpError) => ({ code: error.code, message: error.message, data: error.data }),
    )
    const expected = await failure(plain)
    expect(expected?.code).toBe(ErrorCode.InvalidParams)
    expect(await failure(proxied)).toEqual(expected)
  })

  it('forwards progress notifications', async () => {
    const client = await connect({ apiKey: KEY, fetch: fakeRemote({ json: false }).fetch })
    const seen: number[] = []
    await client.callTool({ name: 'slow' }, undefined, { onprogress: (p) => seen.push(p.progress) })
    expect(seen).toEqual([1])
  })

  it('sends the key to {baseUrl}/mcp and never opens the GET stream on the remote', async () => {
    const remote = fakeRemote()
    const client = await connect({ apiKey: ` ${KEY}\n`, baseUrl: 'http://localhost:3400/', fetch: remote.fetch })
    await client.listTools()
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(remote.requests.length).toBeGreaterThan(0)
    for (const request of remote.requests) {
      expect(request.method).toBe('POST')
      expect(request.url).toBe('http://localhost:3400/mcp')
      expect(request.headers.get('authorization')).toBe(`Bearer ${KEY}`)
      expect(request.headers.get('user-agent')).toBe(`twitterviewer-mcp/${VERSION}`)
    }
  })

  it('defaults to https://twitterviewer.ai/mcp', async () => {
    const remote = fakeRemote()
    await connect({ apiKey: KEY, fetch: remote.fetch })
    expect(remote.requests[0]?.url).toBe('https://twitterviewer.ai/mcp')
  })
})

describe('failures', () => {
  it.each([undefined, '', '  '])('lists the remote tools without a key (%j) and asks for one only on a call', async (apiKey) => {
    const remote = fakeRemote()
    const client = await connect({ apiKey, fetch: remote.fetch })
    expect(client.getInstructions()).toBe('Remote instructions.')
    expect(await client.listTools()).toEqual(await (await direct(remote.fetch)).listTools())
    const result = await client.callTool({ name: 'echo', arguments: { text: 'x' } })
    expect(result.isError).toBe(true)
    expect(result.content).toEqual([{ type: 'text', text: expect.stringContaining('TWITTERVIEWER_API_KEY is not set') }])
    expect(JSON.stringify(result.content)).toContain(API_KEY_URL)
  })

  it('sends no Authorization header without a key', async () => {
    const remote = fakeRemote()
    const client = await connect({ fetch: remote.fetch })
    await client.listTools()
    await client.callTool({ name: 'echo', arguments: { text: 'x' } })
    expect(remote.requests.map((r) => (JSON.parse(r.body) as { method: string }).method)).toEqual([
      'initialize',
      'notifications/initialized',
      'tools/list',
      'tools/call',
    ])
    for (const request of remote.requests) {
      expect(request.headers.has('authorization')).toBe(false)
      expect(request.headers.get('user-agent')).toBe(`twitterviewer-mcp/${VERSION}`)
    }
  })

  it('says a key is needed when the remote refuses anything else without one', async () => {
    const client = await connect({ fetch: fakeRemote().fetch })
    await expect(client.listResources()).rejects.toThrow(API_KEY_URL)
  })

  it('explains the rate limit when listing tools', async () => {
    const remote = fakeRemote()
    const client = await connect({ fetch: remote.fetch })
    remote.intercept = () => Response.json({ error: { code: 'RATE_LIMITED', message: 'Too many requests', retryAfterSec: 30 } }, { status: 429 })
    await expect(client.listTools()).rejects.toThrow('Retry in 30 seconds.')
  })

  it('says the key was rejected', async () => {
    const client = await connect({ apiKey: 'tv_live_wrong', fetch: fakeRemote().fetch })
    const result = await client.callTool({ name: 'echo', arguments: { text: 'x' } })
    expect(result.isError).toBe(true)
    expect(JSON.stringify(result.content)).toContain('rejected the API key')
    await expect(client.listTools()).rejects.toThrow('rejected the API key')
  })

  it.each([
    [429, { error: { code: 'RATE_LIMITED', message: 'Too many requests', retryAfterSec: 17 } }, 'Too many requests. Retry in 17 seconds.'],
    [500, { error: { code: 'INTERNAL', message: 'Unexpected server error' } }, 'HTTP 500): Unexpected server error'],
    [502, 'Bad gateway', 'HTTP 502). Try again.'],
  ])('explains HTTP %i', async (status, body, text) => {
    const remote = fakeRemote()
    const client = await connect({ apiKey: KEY, fetch: remote.fetch })
    remote.intercept = () => (typeof body === 'string' ? new Response(body, { status }) : Response.json(body, { status }))
    const result = await client.callTool({ name: 'echo', arguments: { text: 'x' } })
    expect(result.isError).toBe(true)
    expect(JSON.stringify(result.content)).toContain(text)
  })

  it('says Plus is required, not credits, when the account has no Plus plan', async () => {
    const remote = fakeRemote()
    // The site answers every request of such a key this way, the handshake included.
    remote.intercept = () =>
      Response.json({ error: { code: 'LIMIT_REACHED', message: 'API keys, the MCP server and the CLI are part of Plus.', details: { reason: 'PLUS_REQUIRED' } } }, { status: 402 })
    const client = await connect({ apiKey: KEY, fetch: remote.fetch })
    expect(client.getInstructions()).toContain('does not have Plus')
    const result = await client.callTool({ name: 'echo', arguments: { text: 'x' } })
    expect(result.isError).toBe(true)
    const text = JSON.stringify(result.content)
    expect(text).toContain('does not have Plus')
    expect(text).toContain(PRICING_URL)
    expect(text).not.toMatch(/credit/i)
    await expect(client.listTools()).rejects.toThrow('does not have Plus')

    remote.intercept = undefined // subscribed: works without restarting
    expect((await client.callTool({ name: 'echo', arguments: { text: 'back' } })).isError).toBeUndefined()
  })

  it('recovers when the remote was unreachable at startup', async () => {
    const remote = fakeRemote()
    let down = true
    const client = await connect({
      apiKey: KEY,
      fetch: async (input, init) => {
        if (down) throw new TypeError('fetch failed', { cause: new Error('getaddrinfo ENOTFOUND twitterviewer.ai') })
        return remote.fetch(input, init)
      },
    })
    const failed = await client.callTool({ name: 'echo', arguments: { text: 'x' } })
    expect(JSON.stringify(failed.content)).toContain('Could not reach https://twitterviewer.ai/mcp: getaddrinfo ENOTFOUND')
    down = false
    expect((await client.listTools()).tools).toHaveLength(3)
    expect((await client.callTool({ name: 'echo', arguments: { text: 'back' } })).isError).toBeUndefined()
  })

  it('reports a timeout as a tool error', async () => {
    const client = await connect({ apiKey: KEY, fetch: fakeRemote().fetch, requestTimeoutMs: 50 })
    const result = await client.callTool({ name: 'slow' })
    expect(result.isError).toBe(true)
    expect(JSON.stringify(result.content)).toContain('did not answer in time')
  })

  it('rejects a base URL that is not a URL', async () => {
    await expect(createProxyServer({ baseUrl: 'not a url' })).rejects.toThrow()
  })
})
