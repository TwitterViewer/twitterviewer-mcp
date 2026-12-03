import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { describe, expect, it } from 'vitest'
import { createProxyServer } from '../src/proxy.js'

const baseUrl = process.env.TWITTERVIEWER_BASE_URL
const apiKey = process.env.TWITTERVIEWER_API_KEY

/** Runs against a real server, for example a local site at http://localhost:3400. Uses only calls that cost no credits (the key needs Plus). */
describe.skipIf(!baseUrl || !apiKey)('integration', () => {
  it('lists the remote tools and reads the credit balance', async () => {
    const server = await createProxyServer({ baseUrl, apiKey })
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
    await server.connect(serverSide)
    const client = new Client({ name: 'integration', version: '1.0.0' })
    await client.connect(clientSide)

    const { tools } = await client.listTools()
    expect(tools.map((t) => t.name).sort()).toEqual(['convert_x_url', 'get_credits', 'get_x_replies'])

    const result = await client.callTool({ name: 'get_credits' })
    expect(result.isError).toBeFalsy()
    expect(JSON.stringify(result.content)).toContain('Credits remaining')
    await client.close()
  }, 60_000)

  it('lists the tools without a key', async () => {
    const server = await createProxyServer({ baseUrl })
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
    await server.connect(serverSide)
    const client = new Client({ name: 'integration', version: '1.0.0' })
    await client.connect(clientSide)
    expect((await client.listTools()).tools).toHaveLength(3)
    await client.close()
  }, 60_000)
})
