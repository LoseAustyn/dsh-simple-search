#!/usr/bin/env node
/**
 * Reproducible check of the search routes' admission contract and fail-closed
 * owner guard.
 *
 * DSH WebServer admits every route with `auth: 'required'` before a handler
 * runs: Connection owns Host/Origin checks and credential verification, then
 * passes the admitted Peer to the handler. This script verifies what the plugin
 * still owns, over real Node HTTP on a throwaway loopback server:
 *
 *   - every registered route declares `auth: 'required'`, the registered route
 *     set matches the expected routes, and the plugin injects the services that
 *     admission depends on;
 *   - an admitted owner Peer searches and reads the version route;
 *   - a handler reached without an admitted Peer fails closed with 503;
 *   - non-owner Peers and non-GET requests are refused;
 *   - an admitted owner Peer still cannot escape the registered workspace.
 *
 * The `x-test-peer` request header is test-harness input selecting the Peer the
 * local dispatcher passes to the real handler; it is not a plugin feature.
 * Nothing here talks to the running DSH host, so it is safe to run at any time.
 *
 *   node scripts/verify-auth-fence.mjs
 *
 * Exit code 0 means every observed status matched the expectation printed
 * next to it.
 */

import http from 'node:http'
import fsp from 'node:fs/promises'
import os from 'node:os'
import nodePath from 'node:path'
import { apply, inject } from '../index.js'

const SEARCH_PATH = '/dsh-simple-search/search'
const VERSION_PATH = '/dsh-simple-search/version'
const CONVERSATION_PATH = '/dsh-simple-search/conversation'
const PEERS = {
  owner: { principal: { kind: 'owner' } },
  viewer: { principal: { kind: 'viewer' } },
}

/**
 * Mount the plugin's routes with one fake host context.
 * @param {Record<string, unknown>} services - the services `ctx.get` sees.
 * @returns {{routes: Map<string, Function>, registrations: object[]}} path → handler and route definitions.
 */
function mount(services) {
  const routes = new Map()
  const registrations = []
  apply({
    webServer: {
      register(route) {
        registrations.push(route)
        routes.set(route.path, route.handler)
        return () => routes.delete(route.path)
      },
    },
    effect(callback) {
      return callback()
    },
    get(name) {
      return services[name]
    },
  })
  return { routes, registrations }
}

/**
 * Serve the mounted handlers on an ephemeral loopback port. The dispatcher
 * selects the Peer the way WebServer would hand it to an admitted handler.
 * @param {Map<string, Function>} routes - captured handlers.
 * @returns {Promise<import('node:http').Server>} listening server.
 */
function listen(routes) {
  const server = http.createServer((req, res) => {
    const { pathname } = new URL(req.url ?? '/', 'http://127.0.0.1')
    const handler = routes.get(pathname)
    if (handler === undefined) {
      res.statusCode = 404
      res.end()
      return
    }
    const label = String(req.headers['x-test-peer'] ?? '')
    const peer = Object.hasOwn(PEERS, label) ? PEERS[label] : undefined
    Promise.resolve(handler(req, res, peer)).catch((error) => {
      res.statusCode = 500
      res.end(String(error))
    })
  })
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve(server))
  })
}

/**
 * One HTTP request.
 * @param {number} port - loopback port.
 * @param {string} method - HTTP method.
 * @param {string} path - request path with query.
 * @param {Record<string, string>} headers - request headers.
 * @returns {Promise<{status: number, body: string}>} raw response.
 */
function request(port, method, path, headers) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1', port, path, method, headers,
    }, (response) => {
      let body = ''
      response.setEncoding('utf8')
      response.on('data', (chunk) => { body += chunk })
      response.on('end', () => resolve({ status: response.statusCode, body }))
    })
    req.once('error', reject)
    req.end()
  })
}

/**
 * Run one scenario against a fresh server.
 * @param {string} root - workspace fixture.
 * @param {string} outside - directory outside every registered workspace.
 * @param {{label: string, method?: string, path: string, peer?: string, expected: number}} options - scenario.
 * @returns {Promise<{label: string, expected: number, actual: number, code: string}>} result row.
 */
async function scenario(root, outside, options) {
  const { routes } = mount({
    workspaceRegistry: { list: () => [{ path: root, updatedAt: new Date().toISOString() }] },
  })
  const server = await listen(routes)
  try {
    const { port } = server.address()
    const headers = {}
    if (options.peer !== undefined) headers['x-test-peer'] = options.peer
    const target = options.path.replace('{outside}', encodeURIComponent(outside))
    const { status, body } = await request(port, options.method ?? 'GET', target, headers)
    let code = 'ok'
    try {
      code = JSON.parse(body)?.error?.code ?? code
    } catch {
      code = 'unparsable'
    }
    return { label: options.label, expected: options.expected, actual: status, code }
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
}

const root = await fsp.mkdtemp(nodePath.join(os.tmpdir(), 'ss-auth-fence-'))
const outside = await fsp.mkdtemp(nodePath.join(os.tmpdir(), 'ss-auth-outside-'))
await fsp.writeFile(nodePath.join(root, 'notes.txt'), 'needle in the workspace\n')

const { registrations } = mount({})
const expectedRoutes = [VERSION_PATH, SEARCH_PATH, CONVERSATION_PATH]
const registeredPaths = registrations.map((route) => route.path)
const contract = []
if (!inject.includes('webServer')) contract.push('inject must require webServer')
if (!inject.includes('connection')) contract.push('inject must require connection')
if (new Set(registeredPaths).size !== registeredPaths.length) contract.push('duplicate route paths registered')
for (const path of expectedRoutes) {
  const route = registrations.find((candidate) => candidate.path === path)
  if (route === undefined) contract.push(`${path} is not registered`)
  else if (route.auth !== 'required') contract.push(`${path} must declare auth: "required"`)
}
for (const path of registeredPaths) {
  if (!expectedRoutes.includes(path)) contract.push(`${path} is not covered by this admission contract`)
}

console.log('dsh-simple-search route admission contract\n')
console.log(`route admission: ${registrations.length}/${expectedRoutes.length} expected routes registered; inject: ${inject.join(', ')}`)
if (contract.length > 0) {
  for (const problem of contract) console.log(`MISMATCH ${problem}`)
  await fsp.rm(root, { recursive: true, force: true })
  await fsp.rm(outside, { recursive: true, force: true })
  process.exitCode = 1
} else {
  console.log('route admission: every registered route declares auth: "required"; expected route set matched; connection and webServer are injected\n')

  /** @type {Array<{label: string, method?: string, path: string, peer?: string, expected: number}>} */
  const scenarios = [
    {
      label: 'admitted owner reads the version route',
      path: VERSION_PATH,
      peer: 'owner',
      expected: 200,
    },
    {
      label: 'admitted owner searches the registered workspace',
      path: `${SEARCH_PATH}?q=needle`,
      peer: 'owner',
      expected: 200,
    },
    {
      label: 'handler without an admitted Peer fails closed',
      path: `${SEARCH_PATH}?q=needle`,
      expected: 503,
    },
    {
      label: 'non-owner Peer is refused',
      path: `${SEARCH_PATH}?q=needle`,
      peer: 'viewer',
      expected: 403,
    },
    {
      label: 'non-GET request is refused on the read-only route',
      method: 'POST',
      path: `${SEARCH_PATH}?q=needle`,
      peer: 'owner',
      expected: 403,
    },
    {
      label: 'admitted owner cannot escape the workspace root',
      path: `${SEARCH_PATH}?q=needle&root={outside}`,
      peer: 'owner',
      expected: 403,
    },
  ]

  const rows = []
  for (const item of scenarios) rows.push(await scenario(root, outside, item))
  await fsp.rm(root, { recursive: true, force: true })
  await fsp.rm(outside, { recursive: true, force: true })

  const width = Math.max(...rows.map((row) => row.label.length))
  console.log(`${'scenario'.padEnd(width)}  expected  actual  error code`)
  for (const row of rows) {
    const verdict = row.actual === row.expected ? 'ok' : 'MISMATCH'
    console.log(`${row.label.padEnd(width)}  ${String(row.expected).padEnd(8)}  ${String(row.actual).padEnd(6)}  ${row.code}  ${verdict}`)
  }

  const failed = rows.filter((row) => row.actual !== row.expected)
  console.log(`\n${rows.length - failed.length}/${rows.length} scenarios matched`)
  process.exitCode = failed.length === 0 ? 0 : 1
}
