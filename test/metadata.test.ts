import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { VERSION } from '../src/version.js'

const read = (file: string) => JSON.parse(readFileSync(new URL(`../${file}`, import.meta.url), 'utf8'))
const pkg = read('package.json')
const server = read('server.json')

/** The registry checks these against the published npm package, so they must not drift. */
describe('directory metadata', () => {
  it('uses one version everywhere', () => {
    expect([VERSION, server.version, server.packages[0].version]).toEqual([pkg.version, pkg.version, pkg.version])
  })

  it('matches the npm package to the registry entry', () => {
    expect(server.name).toBe(pkg.mcpName)
    expect(server.packages[0]).toMatchObject({ registryType: 'npm', identifier: pkg.name, transport: { type: 'stdio' } })
    expect(server.packages[0].environmentVariables[0]).toMatchObject({ name: 'TWITTERVIEWER_API_KEY', isSecret: true, isRequired: true })
    expect(server.remotes).toEqual([{ type: 'streamable-http', url: 'https://twitterviewer.ai/mcp' }])
  })

  it('fits the registry description limit', () => {
    expect(server.description.length).toBeLessThanOrEqual(100)
  })
})
