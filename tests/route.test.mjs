/**
 * Route-level tests for the host half: route admission declarations, owner
 * Peer enforcement, root resolution and the search envelope, driven through
 * `apply()` with a fake web server so no HTTP listener or browser session is
 * involved.
 */

import assert from 'node:assert/strict'
import fsp from 'node:fs/promises'
import os from 'node:os'
import nodePath from 'node:path'
import { after, before, describe, it } from 'node:test'
import { apply, inject } from '../index.js'

/** Admitted browser/API Peer shape the host hands to a protected route. */
const OWNER_PEER = { principal: { kind: 'owner' } }

/** Every protected route path with a representative request URL. */
const PROTECTED_ROUTES = [
  ['/dsh-simple-search/version', '/dsh-simple-search/version'],
  ['/dsh-simple-search/search', '/dsh-simple-search/search?q=needle'],
  ['/dsh-simple-search/conversation', '/dsh-simple-search/conversation?sessionId=session-route&q=needle'],
]

/**
 * Build a context sufficient for `apply`.
 * @param {Record<string, unknown>} services - service overrides.
 * @returns {{ctx: object, routes: Map<string, Function>, registrations: object[]}} fake context, captured handlers, and route definitions.
 */
function fakeContext(services) {
  const routes = new Map()
  const registrations = []
  const ctx = {
    webServer: {
      register(route) {
        registrations.push(route)
        routes.set(route.path, route.handler)
        return () => { routes.delete(route.path) }
      },
    },
    effect(callback) {
      return callback()
    },
    get(name) {
      return Object.hasOwn(services, name) ? services[name] : undefined
    },
  }
  return { ctx, routes, registrations }
}

/**
 * One fake HTTP exchange.
 * @param {Function} handler - route handler.
 * @param {string} url - request URL with query.
 * @param {Record<string, string>} headers - request headers.
 * @param {{method?: string, peer?: unknown}} [options] - request method and admitted Peer.
 * @returns {Promise<{status: number, body: any}>} parsed response.
 */
async function call(handler, url, headers = { host: '127.0.0.1:3080' }, options = {}) {
  const request = { url, method: options.method ?? 'GET', headers }
  const response = {
    statusCode: 0,
    headers: {},
    body: '',
    writableEnded: false,
    setHeader(name, value) { this.headers[name] = value },
    end(text) {
      this.body = text
      this.writableEnded = true
    },
  }
  const peer = Object.hasOwn(options, 'peer') ? options.peer : OWNER_PEER
  await handler(request, response, peer)
  return { status: response.statusCode, body: JSON.parse(response.body) }
}

describe('simple-search routes', () => {
  let root
  let routes
  let registrations
  before(async () => {
    root = await fsp.mkdtemp(nodePath.join(os.tmpdir(), 'ss-route-'))
    await fsp.mkdir(nodePath.join(root, 'src'), { recursive: true })
    await fsp.writeFile(nodePath.join(root, 'src', 'a.ts'), 'alpha\nconst needle = 1\n')
    await fsp.writeFile(nodePath.join(root, 'needle.txt'), 'needle content\n')
    const { ctx, routes: captured, registrations: capturedRegistrations } = fakeContext({
      workspaceRegistry: { list: () => [{ path: root, updatedAt: new Date().toISOString() }] },
    })
    apply(ctx)
    routes = captured
    registrations = capturedRegistrations
  })
  after(async () => {
    await fsp.rm(root, { recursive: true, force: true })
  })

  it('answers the version route', async () => {
    const { status, body } = await call(routes.get('/dsh-simple-search/version'), '/dsh-simple-search/version')
    assert.equal(status, 200)
    assert.equal(body.ok, true)
    assert.equal(body.value.plugin, 'dsh-simple-search')
    assert.ok(body.value.capabilities.includes('search'))
  })

  it('reports the package version', async () => {
    const manifest = JSON.parse(await fsp.readFile(new URL('../package.json', import.meta.url), 'utf8'))
    const { status, body } = await call(routes.get('/dsh-simple-search/version'), '/dsh-simple-search/version')
    assert.equal(status, 200)
    assert.equal(body.value.version, manifest.version)
  })

  it('requires host admission for every route', () => {
    assert.ok(inject.includes('webServer'))
    assert.ok(inject.includes('connection'))
    assert.equal(registrations.length, 3)
    for (const route of registrations) {
      assert.equal(route.kind, 'exact')
      assert.equal(route.auth, 'required')
    }
    assert.deepEqual(registrations.map((route) => route.path).sort(), [
      '/dsh-simple-search/conversation',
      '/dsh-simple-search/search',
      '/dsh-simple-search/version',
    ])
  })

  it('searches the most recently updated workspace and reports the root', async () => {
    const { status, body } = await call(
      routes.get('/dsh-simple-search/search'),
      '/dsh-simple-search/search?q=needle&limit=5',
    )
    assert.equal(status, 200)
    assert.equal(body.ok, true)
    assert.equal(body.value.root, await fsp.realpath(root))
    assert.equal(body.value.textFileCount, 2)
    assert.equal(body.value.fileCount, 0)
    assert.ok(body.value.matches.some((hit) => hit.path === 'src/a.ts'
      && hit.line === 2 && hit.column === 7 && hit.text === 'const needle = 1'))
  })

  it('answers file-name mode without content matches', async () => {
    const { status, body } = await call(
      routes.get('/dsh-simple-search/search'),
      '/dsh-simple-search/search?q=needle&mode=files',
    )
    assert.equal(status, 200)
    assert.equal(body.value.mode, 'files')
    assert.deepEqual(body.value.files.map((file) => file.path), ['needle.txt'])
    assert.equal(body.value.matches.length, 0)
    assert.equal(body.value.matchCount, 0)
  })

  it('answers all mode with file names and content matches', async () => {
    const { status, body } = await call(
      routes.get('/dsh-simple-search/search'),
      '/dsh-simple-search/search?q=needle&mode=all',
    )
    assert.equal(status, 200)
    assert.equal(body.value.mode, 'all')
    assert.ok(body.value.files.some((file) => file.path === 'needle.txt'))
    assert.ok(body.value.matches.length >= 2)
    assert.ok(body.value.textFileCount >= 2)
  })

  it('refuses a root outside every registered workspace', async () => {
    const outside = await fsp.mkdtemp(nodePath.join(os.tmpdir(), 'ss-outside-'))
    try {
      const { status, body } = await call(
        routes.get('/dsh-simple-search/search'),
        `/dsh-simple-search/search?q=needle&root=${encodeURIComponent(outside)}`,
      )
      assert.equal(status, 403)
      assert.equal(body.error.code, 'denied')
    } finally {
      await fsp.rm(outside, { recursive: true, force: true })
    }
  })

  it('fails closed on missing Peer before checking method policy', async () => {
    const { ctx, routes: captured } = fakeContext({
      workspaceRegistry: { list: () => [{ path: root, updatedAt: new Date().toISOString() }] },
    })
    apply(ctx)
    // POST without a Peer must also get 503: admission is checked before the
    // method policy, so an unadmitted caller learns nothing about the route.
    for (const [path, url] of PROTECTED_ROUTES) {
      for (const method of ['GET', 'POST']) {
        for (const peer of [undefined, null]) {
          const { status, body } = await call(captured.get(path), url, undefined, { method, peer })
          assert.equal(status, 503, `${path} ${method} without Peer`)
          assert.equal(body.ok, false)
          assert.equal(body.error.code, 'auth-unavailable')
          assert.equal(body.value, undefined)
        }
      }
    }
  })

  it('refuses a Peer that is not the owner', async () => {
    const { ctx, routes: captured } = fakeContext({
      workspaceRegistry: { list: () => [{ path: root, updatedAt: new Date().toISOString() }] },
    })
    apply(ctx)
    for (const [path, url] of PROTECTED_ROUTES) {
      const { status, body } = await call(
        captured.get(path),
        url,
        undefined,
        { peer: { principal: { kind: 'viewer' } } },
      )
      assert.equal(status, 403, path)
      assert.equal(body.error.code, 'forbidden')
    }
  })

  it('rejects non-GET requests on the read-only routes', async () => {
    const { ctx, routes: captured } = fakeContext({
      workspaceRegistry: { list: () => [{ path: root, updatedAt: new Date().toISOString() }] },
    })
    apply(ctx)
    for (const [path, url] of PROTECTED_ROUTES) {
      const { status, body } = await call(
        captured.get(path),
        url,
        undefined,
        { method: 'POST' },
      )
      assert.equal(status, 403, path)
      assert.equal(body.error.code, 'forbidden')
    }
  })

  it('reports an empty query as an invalid pattern', async () => {
    const { status, body } = await call(routes.get('/dsh-simple-search/search'), '/dsh-simple-search/search?q=%20')
    assert.equal(status, 400)
    assert.equal(body.error.code, 'invalid-pattern')
  })

  it('reports an unreadable root as a bad root', async () => {
    const missing = nodePath.join(root, 'does-not-exist')
    const { status, body } = await call(
      routes.get('/dsh-simple-search/search'),
      `/dsh-simple-search/search?q=x&root=${encodeURIComponent(missing)}`,
    )
    assert.equal(status, 422)
    assert.equal(body.error.code, 'bad-root')
  })
})

describe('conversation route', () => {
  /**
   * Events covering everything the route must include or exclude.
   * @returns {object[]} raw log events.
   */
  function conversationEvents() {
    return [
      { type: 'turn/start', seq: 0, time: 100, data: { turn: 1 } },
      { type: 'system/message', seq: 1, time: 500, data: { message: { role: 'system', content: [{ type: 'text', text: 'system needle' }] } } },
      { type: 'user/message', seq: 2, time: 1_000, data: { id: 'msg-route', content: [{ type: 'text', text: 'needle question' }], source: { kind: 'user' } } },
      { type: 'assistant/message', seq: 3, time: 2_000, data: { turn: 1, step: 1, message: { id: 'asst-route', role: 'assistant', content: [{ type: 'reasoning', text: 'hidden needle' }, { type: 'text', text: 'needle answer' }] } } },
      { type: 'tool/result', seq: 4, time: 3_000, data: { message: { role: 'tool', content: [{ type: 'text', text: 'needle tool' }] } } },
      { type: 'session/title', seq: 5, time: 4_000, data: { title: 'Route title', messageSeqs: [2], source: { kind: 'user' } } },
    ]
  }

  /**
   * Build one live SessionObservation fixture whose data exposes the
   * non-deprecated readEvents() range reader.
   * @param {object[]} events - events backing the observation.
   * @param {number} cursor - last observed seq.
   * @param {() => void} [onDispose] - lease release hook.
   * @returns {object} observation fixture.
   */
  function makeObservation(events, cursor, onDispose = () => {}) {
    return {
      source: 'live',
      header: { id: 'session-route', cwd: '/tmp/route' },
      inheritedEventCount: 0,
      cursor,
      data: {
        readEvents: async (fromSeq = 0, toSeqExclusive = events.length) => events.slice(fromSeq, toSeqExclusive),
      },
      [Symbol.dispose]() { onDispose() },
    }
  }

  /**
   * Mount the routes with a fake session-query service.
   * @param {{sessionQuery?: object}} [options] - service overrides.
   * @returns {{routes: Map<string, Function>, registrations: object[], calls: string[], observedOptions: object[], disposed: () => number}} context pieces.
   */
  function conversationContext(options = {}) {
    const calls = []
    const observedOptions = []
    let disposed = 0
    const observation = makeObservation(conversationEvents(), 5, () => { disposed += 1 })
    const sessionQuery = options.sessionQuery ?? {
      observeSession: async (sessionId, readOptions) => {
        calls.push(sessionId)
        observedOptions.push(readOptions)
        return observation
      },
    }
    const { ctx, routes, registrations } = fakeContext({ sessionQuery })
    apply(ctx)
    return { routes, registrations, calls, observedOptions, disposed: () => disposed }
  }

  it('returns only human prompts and assistant text for one session', async () => {
    const { routes, calls, disposed } = conversationContext()
    const { status, body } = await call(
      routes.get('/dsh-simple-search/conversation'),
      '/dsh-simple-search/conversation?sessionId=session-route&q=needle',
    )
    assert.equal(status, 200)
    assert.equal(body.ok, true)
    assert.equal(body.value.sessionId, 'session-route')
    assert.equal(body.value.title, 'Route title')
    assert.equal(body.value.cwd, '/tmp/route')
    assert.equal(body.value.messageCount, 2)
    assert.equal(body.value.matchCount, 2)
    assert.deepEqual(body.value.matches.map((hit) => hit.role), ['assistant', 'user'])
    assert.ok(body.value.matches.every((hit) => hit.snippet.includes('needle')))
    const assistantHit = body.value.matches.find((hit) => hit.role === 'assistant')
    assert.equal(assistantHit.turn, 1)
    assert.equal(assistantHit.step, 1)
    assert.equal(assistantHit.messageId, 'asst-route')
    const userHit = body.value.matches.find((hit) => hit.role === 'user')
    assert.equal(userHit.turn, 1)
    assert.equal(userHit.messageId, 'msg-route')
    assert.deepEqual(calls, ['session-route'])
    assert.equal(disposed(), 1)
  })

  it('re-extracts after the log cursor advances', async () => {
    const events = conversationEvents()
    let cursor = 5
    const sessionId = 'session-reextract'
    const { routes } = conversationContext({
      sessionQuery: {
        observeSession: async () => makeObservation(events, cursor),
      },
    })
    const url = `/dsh-simple-search/conversation?sessionId=${sessionId}&q=needle`
    const first = await call(routes.get('/dsh-simple-search/conversation'), url)
    assert.equal(first.body.value.matchCount, 2)
    events.push({
      type: 'user/message',
      seq: 6,
      time: 5_000,
      data: { id: 'msg-later', content: [{ type: 'text', text: 'later needle' }], source: { kind: 'user' } },
    })
    cursor = 6
    const second = await call(routes.get('/dsh-simple-search/conversation'), url)
    assert.equal(second.body.value.matchCount, 3)
    assert.equal(second.body.value.matches[0].role, 'user')
  })

  it('truncates at the requested match limit', async () => {
    const { routes } = conversationContext()
    const { status, body } = await call(
      routes.get('/dsh-simple-search/conversation'),
      '/dsh-simple-search/conversation?sessionId=session-route&q=needle&limit=1',
    )
    assert.equal(status, 200)
    assert.equal(body.value.matchCount, 1)
    assert.equal(body.value.truncated, true)
  })

  it('reports a missing session-query service as unavailable', async () => {
    const { ctx, routes } = fakeContext({})
    apply(ctx)
    const { status, body } = await call(
      routes.get('/dsh-simple-search/conversation'),
      '/dsh-simple-search/conversation?sessionId=session-route&q=needle',
    )
    assert.equal(status, 503)
    assert.equal(body.error.code, 'unavailable')
  })

  it('rejects a missing or malformed session id', async () => {
    const { routes } = conversationContext()
    for (const url of [
      '/dsh-simple-search/conversation?q=needle',
      '/dsh-simple-search/conversation?sessionId=bad%2Fid&q=needle',
    ]) {
      const { status, body } = await call(routes.get('/dsh-simple-search/conversation'), url)
      assert.equal(status, 422)
      assert.equal(body.error.code, 'bad-session')
    }
  })

  it('reports an empty query as an invalid pattern', async () => {
    const { routes } = conversationContext()
    const { status, body } = await call(
      routes.get('/dsh-simple-search/conversation'),
      '/dsh-simple-search/conversation?sessionId=session-route&q=%20',
    )
    assert.equal(status, 400)
    assert.equal(body.error.code, 'invalid-pattern')
  })

  it('reports a vanished session as not found', async () => {
    const missing = new Error('session is gone')
    missing.code = 'SESSION_QUERY_SESSION_NOT_FOUND'
    const { routes } = conversationContext({
      sessionQuery: { observeSession: async () => { throw missing } },
    })
    const { status, body } = await call(
      routes.get('/dsh-simple-search/conversation'),
      '/dsh-simple-search/conversation?sessionId=session-route&q=needle',
    )
    assert.equal(status, 404)
    assert.equal(body.error.code, 'not-found')
  })

  it('reports an observation timeout as a gateway timeout', async () => {
    const timeout = new Error('timed out')
    timeout.name = 'TimeoutError'
    const { routes } = conversationContext({
      sessionQuery: { observeSession: async () => { throw timeout } },
    })
    const { status, body } = await call(
      routes.get('/dsh-simple-search/conversation'),
      '/dsh-simple-search/conversation?sessionId=session-route&q=needle',
    )
    assert.equal(status, 504)
    assert.equal(body.error.code, 'timeout')
  })

  it('observes with projections disabled and an abort signal', async () => {
    const { routes, observedOptions } = conversationContext()
    const { status } = await call(
      routes.get('/dsh-simple-search/conversation'),
      '/dsh-simple-search/conversation?sessionId=session-route&q=needle',
    )
    assert.equal(status, 200)
    assert.equal(observedOptions.length, 1)
    assert.equal(observedOptions[0].projectionMode, 'none')
    assert.ok(observedOptions[0].signal instanceof AbortSignal)
  })

  it('reports an aborted observation as a gateway timeout', async () => {
    const aborted = new Error('observation was aborted')
    aborted.code = 'SESSION_QUERY_ABORTED'
    const { routes } = conversationContext({
      sessionQuery: { observeSession: async () => { throw aborted } },
    })
    const { status, body } = await call(
      routes.get('/dsh-simple-search/conversation'),
      '/dsh-simple-search/conversation?sessionId=session-route&q=needle',
    )
    assert.equal(status, 504)
    assert.equal(body.error.code, 'timeout')
  })

  it('reports a persistence failure as unavailable', async () => {
    const failed = new Error('no SessionData provider')
    failed.code = 'SESSION_QUERY_PERSISTENCE_FAILED'
    const { routes } = conversationContext({
      sessionQuery: { observeSession: async () => { throw failed } },
    })
    const { status, body } = await call(
      routes.get('/dsh-simple-search/conversation'),
      '/dsh-simple-search/conversation?sessionId=session-route&q=needle',
    )
    assert.equal(status, 503)
    assert.equal(body.error.code, 'unavailable')
  })

  it('maps an event-read failure and still releases the observation', async () => {
    let disposed = 0
    const failure = new Error('session data unavailable')
    failure.code = 'SESSION_QUERY_PERSISTENCE_FAILED'
    const { routes } = conversationContext({
      sessionQuery: {
        observeSession: async () => ({
          source: 'live',
          header: { id: 'session-route', cwd: '/tmp/route' },
          inheritedEventCount: 0,
          cursor: 5,
          data: { readEvents: async () => { throw failure } },
          [Symbol.dispose]() { disposed += 1 },
        }),
      },
    })
    const { status, body } = await call(
      routes.get('/dsh-simple-search/conversation'),
      '/dsh-simple-search/conversation?sessionId=session-read-failure&q=needle',
    )
    assert.equal(status, 503)
    assert.equal(body.error.code, 'unavailable')
    assert.equal(disposed, 1)
  })

  it('reports an observation without event data as unavailable', async () => {
    const { routes } = conversationContext({
      sessionQuery: {
        observeSession: async () => ({
          source: 'live',
          header: { id: 'session-route', cwd: '/tmp/route' },
          inheritedEventCount: 0,
          cursor: 5,
          [Symbol.dispose]() {},
        }),
      },
    })
    const { status, body } = await call(
      routes.get('/dsh-simple-search/conversation'),
      '/dsh-simple-search/conversation?sessionId=session-no-data&q=needle',
    )
    assert.equal(status, 503)
    assert.equal(body.error.code, 'unavailable')
  })

  it('releases the observation when matching throws', async () => {
    const { routes, disposed } = conversationContext()
    const { status, body } = await call(
      routes.get('/dsh-simple-search/conversation'),
      '/dsh-simple-search/conversation?sessionId=session-match-error&q=(&regex=1',
    )
    assert.equal(status, 400)
    assert.equal(body.error.code, 'invalid-pattern')
    assert.equal(disposed(), 1)
  })

  it('fails closed without an admitted owner Peer on the conversation route', async () => {
    const { routes } = conversationContext()
    const missing = await call(
      routes.get('/dsh-simple-search/conversation'),
      '/dsh-simple-search/conversation?sessionId=session-route&q=needle',
      undefined,
      { peer: undefined },
    )
    assert.equal(missing.status, 503)
    assert.equal(missing.body.error.code, 'auth-unavailable')
    const nonOwner = await call(
      routes.get('/dsh-simple-search/conversation'),
      '/dsh-simple-search/conversation?sessionId=session-route&q=needle',
      undefined,
      { peer: { principal: { kind: 'viewer' } } },
    )
    assert.equal(nonOwner.status, 403)
    assert.equal(nonOwner.body.error.code, 'forbidden')
  })

  it('registers the conversation route behind required admission', () => {
    const { routes, registrations } = conversationContext()
    const route = registrations.find((candidate) => candidate.path === '/dsh-simple-search/conversation')
    assert.equal(route.auth, 'required')
    assert.ok(routes.has('/dsh-simple-search/conversation'))
  })
})
