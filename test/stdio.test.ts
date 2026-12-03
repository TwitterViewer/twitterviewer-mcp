import { execFileSync } from 'node:child_process'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { VERSION } from '../src/version.js'
import { KEY, fakeRemote } from './fake-remote.js'

const root = fileURLToPath(new URL('..', import.meta.url))
const bin = fileURLToPath(new URL('../dist/bin.js', import.meta.url))

/** The built executable, spoken to over real stdio, against a fake remote on localhost. */
describe('twitterviewer-mcp executable', () => {
  const remote = fakeRemote()
  let http: Server
  let baseUrl: string

  beforeAll(async () => {
    execFileSync('npm', ['run', 'build'], { cwd: root, stdio: 'ignore', shell: process.platform === 'win32' })
    http = createServer(async (req, res) => {
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(chunk as Buffer)
      const response = await remote.fetch(`${baseUrl}${req.url}`, {
        method: req.method ?? 'GET',
        headers: req.headers as Record<string, string>,
        ...(chunks.length && { body: Buffer.concat(chunks).toString() }),
      })
      res.writeHead(response.status, Object.fromEntries(response.headers))
      res.end(Buffer.from(await response.arrayBuffer()))
    })
    await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve))
    baseUrl = `http://127.0.0.1:${(http.address() as AddressInfo).port}`
  }, 60_000)

  afterAll(async () => {
    await new Promise((resolve) => http.close(resolve))
  })

  const start = async (env: Record<string, string>) => {
    const client = new Client({ name: 'test', version: '1.0.0' })
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [bin], env, stderr: 'ignore' }))
    return client
  }

  it('lists and calls remote tools', async () => {
    const client = await start({ TWITTERVIEWER_BASE_URL: baseUrl, TWITTERVIEWER_API_KEY: KEY })
    expect((await client.listTools()).tools.map((t) => t.name)).toContain('echo')
    const result = await client.callTool({ name: 'echo', arguments: { text: 'over stdio' } })
    expect(JSON.stringify(result.content)).toContain('over stdio')
    await client.close()
  })

  it('lists tools without a key and asks for one on a call', async () => {
    remote.requests.length = 0
    const client = await start({ TWITTERVIEWER_BASE_URL: baseUrl })
    expect((await client.listTools()).tools.map((t) => t.name)).toContain('echo')
    // What actually goes over HTTP: the site matches on this User-Agent.
    expect(remote.requests.map((r) => r.headers.get('user-agent'))).toEqual(Array(3).fill(`twitterviewer-mcp/${VERSION}`))
    const result = await client.callTool({ name: 'get_credits' })
    expect(result.isError).toBe(true)
    expect(JSON.stringify(result.content)).toContain('TWITTERVIEWER_API_KEY is not set')
    await client.ping()
    await client.close()
  })

  it('exits when stdin closes', () => {
    const initialize = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } }
    // fetch refuses port 9, so this fails at once and needs no fake remote while the test process is blocked.
    const output = execFileSync(process.execPath, [bin], {
      input: `${JSON.stringify(initialize)}\n`,
      env: { TWITTERVIEWER_BASE_URL: 'http://127.0.0.1:9' },
      stdio: ['pipe', 'pipe', 'ignore'],
      timeout: 15_000,
    }).toString()
    expect(JSON.parse(output.trim())).toMatchObject({ id: 1, result: { capabilities: { tools: {} } } })
  })

  it('prints its version', () => {
    expect(execFileSync(process.execPath, [bin, '--version']).toString().trim()).toBe(VERSION)
  })
})
