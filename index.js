/**
 * Host half of the simple-search bundle: three read-only routes the browser
 * half calls.
 *
 *  GET /dsh-simple-search/version       — self-check: which code is loaded.
 *  GET /dsh-simple-search/search        — full-text search over one workspace.
 *  GET /dsh-simple-search/conversation  — human-visible text of one Session.
 *
 * The conversation route reads a Session through the host's `sessionQuery`
 * service and searches only direct human prompts and assistant text; reasoning
 * blocks and tool traffic stay out. Session *title* search is client-side over
 * the in-page Session list, which already spans every workspace, so it needs
 * no host route.
 *
 * The search root is resolved from, in order: the calling Session's committed
 * working directory, an explicit `root` param that must sit inside a
 * registered Workspace or the Session's directory, and finally the most
 * recently updated registered Workspace. A request that names no usable
 * directory is refused instead of silently searching the host's own cwd.
 *
 * Every route declares DSH WebServer `auth: 'required'`, so the host's
 * Connection service checks Host/Origin, refuses cross-site requests, and
 * authenticates the caller before a handler runs. The admitted Peer
 * is then checked for the owner principal; a handler reached without a Peer
 * answers 503 `auth-unavailable` instead of serving workspace text. All routes
 * are read-only GET endpoints.
 */

import fsp from 'node:fs/promises'
import { createRequire } from 'node:module'
import nodePath from 'node:path'
import { conversationDocuments, matchConversation } from './conversation.js'
import { SearchError, isWithin, searchWorkspace } from './search.js'

/** Plugin identity for diagnostics. */
export const name = 'dsh-simple-search'
const require = createRequire(import.meta.url)
/** Version reported by the self-check; `package.json` is the only source. */
const VERSION = require('./package.json').version
const ROUTE_VERSION = '/dsh-simple-search/version'
const ROUTE_SEARCH = '/dsh-simple-search/search'
const ROUTE_CONVERSATION = '/dsh-simple-search/conversation'
/** Refusal when the deployment cannot authenticate the caller at all. */
const AUTH_UNAVAILABLE = 503
/** Wall-clock budget for observing one Session log. */
const CONVERSATION_TIMEOUT_MS = 8_000
/** Maximum searchable queries kept for the conversation extraction cache. */
const CONVERSATION_CACHE_SIZE = 3
/**
 * Extraction cache keyed by Session id and the log cursor it was built from.
 * The cursor is the last observed seq, which identifies the observed prefix
 * because Session logs are append-only. Re-observing an unchanged live Session
 * is cheap, but re-extracting every message on each keystroke is not; the
 * cursor invalidates the entry on append.
 * @type {Map<string, {cursor: number, extracted: object}>}
 */
const conversationCache = new Map()

/** Session ids are opaque but bounded: `session-<uuid>` or a bare uuid. */
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/

/**
 * Services required before mounting. `webServer` supplies route registration.
 * `connection` is an intentional implicit dependency: WebServer's `required`
 * route admission depends on Connection's authorization listener, so removing
 * it would leave protected routes unservable. The plugin does not read
 * `ctx.get('connection')` directly; do not drop it as unused.
 */
export const inject = ['webServer', 'connection']

const ok = (res, value) => sendJson(res, 200, { ok: true, value })
const fail = (res, status, code, message) => sendJson(res, status, { ok: false, error: { code, message } })

function sendJson(res, status, body) {
  if (res.writableEnded === true) return
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.end(JSON.stringify(body))
}

/**
 * Resolve a real directory.
 * @param {string} candidate - absolute path.
 * @returns {Promise<string|null>} the realpath, or null when it is not a directory.
 */
async function realDirectory(candidate) {
  try {
    const stat = await fsp.stat(candidate)
    if (!stat.isDirectory()) return null
    return await fsp.realpath(candidate)
  } catch {
    return null
  }
}

/**
 * Session working directory from the host's committed working directory,
 * falling back to the stored session header.
 * @param {import('@deepseek-ai/cordis').Context} ctx - host context.
 * @param {string} sessionId - validated session id.
 * @returns {Promise<string|null>} the directory, or null when unknown.
 */
async function sessionDirectory(ctx, sessionId) {
  const sessions = ctx.get('sessions')
  const session = sessions?.get?.(sessionId)
  if (session === undefined) return null
  const working = ctx.get('workingDirectory')
  const committed = working?.get?.(session)
  const candidate = typeof committed === 'string' && committed !== '' ? committed : session?.header?.cwd
  if (typeof candidate !== 'string' || candidate === '') return null
  return await realDirectory(candidate)
}

/**
 * Registered workspace directories, most recently updated first.
 * @param {import('@deepseek-ai/cordis').Context} ctx - host context.
 * @returns {Promise<string[]>} realpaths.
 */
async function workspaceDirectories(ctx) {
  const registry = ctx.get('workspaceRegistry')
  const rows = registry?.list?.() ?? []
  const ranked = [...rows].sort((left, right) => {
    const leftTime = Date.parse(left?.updatedAt ?? left?.createdAt ?? '') || 0
    const rightTime = Date.parse(right?.updatedAt ?? right?.createdAt ?? '') || 0
    return rightTime - leftTime
  })
  const directories = []
  for (const row of ranked) {
    if (typeof row?.path !== 'string' || row.path === '') continue
    const real = await realDirectory(row.path)
    if (real !== null) directories.push(real)
  }
  return directories
}

/**
 * Resolve which directory one request searches.
 * @param {import('@deepseek-ai/cordis').Context} ctx - host context.
 * @param {URLSearchParams} params - request query.
 * @returns {Promise<{root: string, sessionId: string|null}>} the directory and the session it came from.
 */
async function resolveRoot(ctx, params) {
  const requestedSession = params.get('sessionId') ?? ''
  /** @type {string|null} */
  let sessionRoot = null
  let sessionId = null
  if (SESSION_ID.test(requestedSession)) {
    sessionRoot = await sessionDirectory(ctx, requestedSession)
    if (sessionRoot !== null) sessionId = requestedSession
  }

  const requestedRoot = params.get('root') ?? ''
  if (requestedRoot !== '') {
    const real = await realDirectory(nodePath.resolve(requestedRoot))
    if (real === null) throw new SearchError('bad-root', `目录不存在：${requestedRoot}`)
    const allowed = []
    if (sessionRoot !== null) allowed.push(sessionRoot)
    allowed.push(...await workspaceDirectories(ctx))
    if (!allowed.some((directory) => isWithin(real, directory))) {
      throw new SearchError('denied', '只能搜索已注册工作区内的目录')
    }
    return { root: real, sessionId }
  }

  if (sessionRoot !== null) return { root: sessionRoot, sessionId }

  const workspaces = await workspaceDirectories(ctx)
  if (workspaces.length > 0) return { root: workspaces[0], sessionId }

  throw new SearchError('bad-root', '没有可搜索的工作区：请先打开一个工作区')
}

/**
 * Answer one search request.
 * @param {import('@deepseek-ai/cordis').Context} ctx - host context.
 * @param {import('node:http').IncomingMessage} req - request.
 * @param {import('node:http').ServerResponse} res - response.
 */
async function handleSearch(ctx, req, res) {
  const url = new URL(req.url ?? '/', 'http://localhost')
  const query = url.searchParams.get('q') ?? ''
  if (query.trim() === '') {
    fail(res, 400, 'invalid-pattern', '搜索关键词不能为空')
    return
  }
  const limit = Number(url.searchParams.get('limit') ?? '') || undefined
  const requestedMode = url.searchParams.get('mode') ?? ''
  const mode = requestedMode === 'files' || requestedMode === 'all' ? requestedMode : 'text'
  const { root, sessionId } = await resolveRoot(ctx, url.searchParams)
  if (typeof root !== 'string' || root === '') {
    throw new SearchError('bad-root', '无法确定搜索目录')
  }
  const result = await searchWorkspace({
    root,
    query,
    mode,
    regex: url.searchParams.get('regex') === '1',
    caseSensitive: url.searchParams.get('case') === '1',
    limit: Number.isInteger(limit) && limit > 0 ? Math.min(limit, 400) : undefined,
  })
  const textFiles = new Set(result.matches.map((hit) => hit.path))
  ok(res, {
    root,
    sessionId,
    mode: result.mode,
    engine: result.engine,
    files: result.files,
    matches: result.matches,
    matchCount: result.matches.length,
    fileCount: result.files.length,
    textFileCount: textFiles.size,
    scanned: result.scanned,
    truncated: result.truncated === true,
    elapsedMs: result.elapsedMs,
  })
}

/**
 * Remember one extracted conversation, evicting the oldest entry.
 * @param {string} sessionId - validated Session id.
 * @param {number} cursor - log cursor the extraction was built from.
 * @param {object} extracted - `conversationDocuments` output.
 */
function rememberConversation(sessionId, cursor, extracted) {
  conversationCache.delete(sessionId)
  conversationCache.set(sessionId, { cursor, extracted })
  while (conversationCache.size > CONVERSATION_CACHE_SIZE) {
    conversationCache.delete(conversationCache.keys().next().value)
  }
}

/**
 * Map an observation failure onto a stable route error.
 * @param {unknown} error - thrown by `sessionQuery.observeSession` or `observation.data.readEvents`.
 * @returns {SearchError} route error.
 */
function conversationFailure(error) {
  const code = error?.code
  if (error?.name === 'TimeoutError' || error?.name === 'AbortError' || code === 'SESSION_QUERY_ABORTED') {
    return new SearchError('timeout', '读取会话超时，请稍后再试')
  }
  if (code === 'SESSION_QUERY_SESSION_NOT_FOUND') {
    return new SearchError('not-found', '会话不存在或尚未落盘')
  }
  if (code === 'SESSION_QUERY_PERSISTENCE_FAILED') {
    return new SearchError('unavailable', '宿主会话存储不可用，暂时无法搜索会话内容')
  }
  return new SearchError('internal', String(error?.message ?? error))
}

/**
 * Answer one current-Session content search.
 *
 * The response contains only human prompts and assistant text blocks; the
 * extraction is cached per log cursor so typing does not re-walk the whole log.
 * @param {import('@deepseek-ai/cordis').Context} ctx - host context.
 * @param {import('node:http').IncomingMessage} req - request.
 * @param {import('node:http').ServerResponse} res - response.
 */
async function handleConversation(ctx, req, res) {
  const url = new URL(req.url ?? '/', 'http://localhost')
  const query = (url.searchParams.get('q') ?? '').trim()
  if (query === '') throw new SearchError('invalid-pattern', '搜索关键词不能为空')
  if (query.length > 300) throw new SearchError('invalid-pattern', '搜索关键词不能超过 300 个字符')
  const sessionId = url.searchParams.get('sessionId') ?? ''
  if (!SESSION_ID.test(sessionId)) throw new SearchError('bad-session', '缺少或非法的会话 ID')

  const sessionQuery = ctx.get('sessionQuery')
  if (sessionQuery === undefined || sessionQuery === null
    || typeof sessionQuery.observeSession !== 'function') {
    throw new SearchError('unavailable', '宿主未提供会话查询服务，暂时无法搜索会话内容')
  }

  const startedAt = Date.now()
  let observation
  try {
    observation = await sessionQuery.observeSession(sessionId, {
      projectionMode: 'none',
      signal: AbortSignal.timeout(CONVERSATION_TIMEOUT_MS),
    })
  } catch (error) {
    throw conversationFailure(error)
  }
  if (observation === undefined || observation === null) {
    throw new SearchError('not-found', '会话不存在')
  }

  try {
    const cursor = Number(observation.cursor ?? -1)
    const cached = conversationCache.get(sessionId)
    let extracted
    if (cached !== undefined && cached.cursor === cursor) {
      extracted = cached.extracted
    } else {
      const data = observation.data
      if (data === undefined || data === null || typeof data.readEvents !== 'function') {
        throw new SearchError('unavailable', '宿主会话观察不支持事件读取')
      }
      let events
      try {
        events = await data.readEvents(0, cursor + 1)
      } catch (error) {
        throw conversationFailure(error)
      }
      extracted = conversationDocuments(events)
      rememberConversation(sessionId, cursor, extracted)
    }
    const result = matchConversation(extracted, {
      query,
      regex: url.searchParams.get('regex') === '1',
      caseSensitive: url.searchParams.get('case') === '1',
      limit: Number(url.searchParams.get('limit') ?? '') || undefined,
    })
    ok(res, {
      sessionId,
      title: result.title,
      cwd: typeof observation.header?.cwd === 'string' ? observation.header.cwd : '',
      messageCount: result.messageCount,
      matchCount: result.matches.length,
      matches: result.matches,
      scanned: result.scanned,
      truncated: result.truncated === true,
      elapsedMs: Date.now() - startedAt,
    })
  } finally {
    if (typeof observation[Symbol.dispose] === 'function') observation[Symbol.dispose]()
  }
}

/**
 * Mount the routes.
 * @param {import('@deepseek-ai/cordis').Context} ctx - host context.
 */
export function apply(ctx) {
  const guard = (handler) => async (req, res, peer) => {
    // WebServer admission runs before this handler. These checks are the
    // fail-closed backstop for a misconfigured route or a direct handler call.
    // Peer/owner checks come first so an unadmitted caller learns nothing about
    // route behavior, including the method policy.
    if (peer === undefined || peer === null) {
      fail(res, AUTH_UNAVAILABLE, 'auth-unavailable', '宿主认证不可用，已拒绝访问')
      return
    }
    if (peer.principal?.kind !== 'owner') {
      fail(res, 403, 'forbidden', '只有所有者可以访问搜索路由')
      return
    }
    if (String(req.method ?? 'GET').toUpperCase() !== 'GET') {
      fail(res, 403, 'forbidden', '只读路由仅支持 GET 请求')
      return
    }
    try {
      await handler(req, res)
    } catch (error) {
      if (error instanceof SearchError) {
        const status = error.code === 'invalid-pattern' ? 400
          : error.code === 'denied' ? 403
            : error.code === 'not-found' ? 404
              : error.code === 'bad-root' || error.code === 'bad-session' ? 422
                : error.code === 'unavailable' || error.code === 'auth-unavailable' ? 503
                  : error.code === 'timeout' ? 504
                    : 500
        fail(res, status, error.code, error.message)
        return
      }
      fail(res, 500, 'internal', String(error?.message ?? error))
    }
  }

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: ROUTE_VERSION,
    auth: 'required',
    handler: guard((req, res) => {
      ok(res, {
        plugin: name,
        version: VERSION,
        capabilities: ['search', 'rg', 'walk', 'conversation'],
        pid: process.pid,
      })
    }),
  }), 'dsh-simple-search: version route')

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: ROUTE_SEARCH,
    auth: 'required',
    handler: guard((req, res) => handleSearch(ctx, req, res)),
  }), 'dsh-simple-search: search route')

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: ROUTE_CONVERSATION,
    auth: 'required',
    handler: guard((req, res) => handleConversation(ctx, req, res)),
  }), 'dsh-simple-search: conversation route')
}
