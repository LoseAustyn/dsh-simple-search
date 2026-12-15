# 安全说明

`dsh-simple-search` 的服务端路由会将工作区文件内容与会话消息返回给浏览器，因此鉴权、目录边界与会话访问约束属于硬性安全边界，而非体验优化。

## 威胁模型

- **攻击面**：DSH WebServer 上的只读路由 `/dsh-simple-search/{version,search,conversation}`。
- **潜在调用方**：合法的 DSH 页面或持有 owner 凭据的客户端、本机其他进程、被诱导访问本地端口的第三方网页、DNS rebinding 页面。
- **保护资产**：工作区文件内容与路径、会话消息正文、工作区与会话元数据。
- **非目标场景**：远程多租户、公网直接暴露、跨操作系统用户隔离（不在当前插件契约范围内）。

## 信任链路

```text
浏览器页面 / owner 凭据持有者
  │  Host / Origin / sec-fetch-site / 登录凭据
  ▼
DSH WebServer 路由准入（三条路由均声明 auth: 'required'）
  │  webserver/authorize → Connection
  │    · 来源校验：Host 为本机 loopback、绑定地址或 trustedHosts；拒绝跨站
  │    · 凭据校验：默认由 Token Authentication Provider 验证登录凭据
  │    · 拒绝时由宿主直接返回 401 / 403 / 503 纯文本，不进入 handler
  ▼
index.js handler 防线
  │  · 仅接受 GET（只读）
  │  · 必须收到宿主准入的 Peer，且 principal.kind === 'owner'
  │  · 缺少 Peer 返回 503 auth-unavailable；非 owner 返回 403 forbidden
  ▼
resolveRoot → searchWorkspace            sessionId 白名单 → sessionQuery.observeSession
  │  目录必须落在会话或已注册工作区内        │  仅通过宿主接口只读读取，防越权访问
  ▼                                        ▼
只读响应（文件内容）                       只读响应（用户提问 + 助手正文）
```

Host/Origin 来源校验与凭据认证由 DSH WebServer 与 Connection 统一负责，插件不再重复实现同源拦截，也不维护 `trustedHosts`。插件 `inject` 同时声明 `webServer` 与 `connection`；缺少 `connection` 时插件不会挂载，绝不降级放行。

## 拒绝策略矩阵

### 宿主路由准入（在 handler 之前）

| 触发条件 | HTTP 状态码 | 响应 | 处理方式 |
|---|---|---|---|
| 未携带有效登录凭据 | 401 | 纯文本 | 宿主拒绝，不进入 handler |
| Host 不受信、跨站、异源 `Origin` 或 `Origin: null` | 403 | 纯文本 | Connection 来源校验拒绝 |
| 认证凭据校验异常且无可用结果 | 503 | 纯文本 | 宿主拒绝，不降级放行 |
| 未挂载 `connection` | — | 路由不注册 | 插件因 `inject` 依赖不挂载，绝不降级放行 |
| `required` 路由到达 WebServer 但无授权决策 | 503 | 纯文本 | 宿主拒绝，不进入 handler |

宿主的准入拒绝响应带 `Cache-Control: no-store`，不属于插件 JSON 协议；客户端 `callHost` 会将无法解析的响应报告为 `HTTP <status>`。

### 插件 handler 防线（fail-closed 兜底）

| 触发条件 | HTTP 状态码 | `code` | 处理方式 |
|---|---|---|---|
| handler 未收到准入 Peer（含 `undefined` / `null`） | 503 | `auth-unavailable` | 拒绝，绝不降级放行 |
| Peer 的 `principal.kind !== 'owner'` | 403 | `forbidden` | 拒绝非 owner（如只读分享/远程查看者） |
| 非 GET 请求 | 403 | `forbidden` | 只读路由拒绝写入方法 |

owner 判定独立于来源与凭据校验：即使某条路径绕过或误配了宿主准入，只要 handler 拿不到 owner Peer，就不会返回工作区或会话内容。

handler 的校验顺序固定为 Peer 存在性 → owner 身份 → GET 方法。未准入的 POST 请求同样先返回 `503 auth-unavailable`，不会暴露只读路由的方法策略；只有已准入的 owner 使用非 GET 方法时才返回 `403 forbidden`。

## 搜索目录边界

1. **会话目录**：`sessionId` 通过白名单正则校验后，读取 `sessions.get(id)` → `workingDirectory.get(session)`，缺失时回退到 `session.header.cwd`，且 `realpath` 必须指向真实目录。
2. **显式 `root`**：经 `path.resolve` 与 `realpath` 解析后，必须落在会话目录或任一已注册工作区的 `realpath` 内部。
3. **默认目录**：取 `workspaceRegistry.list()` 中最近更新的已注册工作区。
4. **兜底行为**：以上均不可用时返回 `422 bad-root`，绝不回退到服务端 `process.cwd()`。

路径归属函数 `isWithin` 按路径段边界比较，而非字符串前缀。显式 `root` 虽先经 `path.resolve`，但后续仍受已注册工作区边界校验约束；前端实际只传绝对路径。

## 会话内容访问规则

1. `sessionId` 必须符合白名单正则（字母数字开头，长度 ≤200，仅含字母数字、`.`、`_`、`-`），否则返回 `422 bad-session`。
2. 仅通过宿主的 `sessionQuery.observeSession` 读取会话，并通过非弃用的 `observation.data.readEvents(0, cursor + 1)` 读取观察快照；不拼接路径，也不直接打开 `~/.dsh/sessions` 下的文件。
3. 只提取 `user/message` 中 `source.kind === 'user'` 的文本与 `assistant/message` 的 `text` 块；思考过程（`reasoning`）、工具调用/结果、系统/开发者消息与合成上下文一律过滤，不进入响应体。
4. 单次读取受 8 秒超时限制；最多扫描 5,000 条消息、保留 2,000,000 字符、返回 200 条命中，触顶时置 `truncated: true`。
5. 提取结果缓存最多保留 3 个会话，以观察 `cursor` 为键，仅驻留进程内存，不落盘也不跨进程共享。
6. 会话不存在返回 `404 not-found`；宿主缺少 `sessionQuery` 或会话存储/`sessionData` 不可用返回 `503 unavailable`；以上情况均不回退到直接读盘。
7. 消息跳转完全在浏览器端执行：只读查询 Chat 的 `data-chat-anchor-key` 并调用公开的 `session.loadThrough(seq)`，不修改 Chat 的 DOM 或状态；找不到锚点时仅复制文本。`turn`/`step`/`messageId` 原本就随会话事件下发到页面，不增加新的信息暴露面。

**会话标题**搜索同样在浏览器端完成，只读 `ctx.sessions.list` 的本地快照，不发额外网络请求。打开会话调用 `ctx.get('uiWorkspace').openSession(id)`，缺少该服务时仅复制会话 ID。

## 只读与资源上限

- 三条路由严格只读，仅接受 GET，不具备写文件、改工作区或执行命令的能力。
- `MAX_MATCHES`、`MAX_MATCHES_PER_FILE`、`MAX_LINE_CHARS`、`MAX_FILE_BYTES`、`MAX_VISITED`、`SEARCH_TIMEOUT_MS` 由 `search.js` 统一维护。
- `MAX_CONVERSATION_*` 由 `conversation.js` 维护，`CONVERSATION_TIMEOUT_MS` 由 `index.js` 维护。
- 触发超时或预算上限时返回 `truncated: true`，杜绝无界扫描。
- 响应体包含 `root` 绝对路径与会话 `cwd`（供页面展示和打开文件），不要将响应转发给不受信任的第三方。

## 已知限制

- 路由准入与凭据校验完全依托 DSH WebServer + Connection，插件不实现独立 token 机制。默认 Token Provider 签发的页面与 API 凭据都代表 owner Peer；若部署使用其他凭据提供者，插件只能依据 `principal.kind` 做 owner 判定，不能区分浏览器页面与 API 调用。
- 未内置请求速率限制，同机同用户进程理论上可高频调用。
- 不对搜索结果做敏感信息脱敏，返回的是工作区与会话原文。
- 会话内容搜索强依赖宿主 `sessionQuery` 服务、`sessionData` provider 与观察对象的事件读取能力，缺失时返回 `503`，不降级读盘。
- 会话事件读取已改用非弃用的 `observation.data.readEvents()` 范围读取；插件不再依赖已弃用的 `SessionObservation.events`。
- 无法防范用户主动将登录凭据泄露给第三方等终端侧风险。
- 非回环或反向代理部署下的 Host 校验权威完全取决于 DSH `connection` 的 `trustedHosts` 与绑定配置。
- 插件只读取本地 `workingDirectory.get(session)`；使用 SSH 执行主机时，搜索根目录不会指向远程主机上的目录。

## 改动路由时的核对要求

修改路由、鉴权或目录逻辑时，需逐项过 `.agents/skills/simple-search-verify/references/security-checklist.md`，并确认：

- `tests/route.test.mjs` 覆盖：三条路由均声明 `auth: 'required'`；缺少 Peer（含 POST）返回 503、非 owner 返回 403、非 GET 返回 403、目录越界返回 403。
- 会话路由额外覆盖：缺 `sessionQuery`、非法 `sessionId`、会话不存在、观察超时/中止、存储失败、事件读取失败与缺事件数据、`observeSession` lease 正确释放。
- `scripts/verify-auth-fence.mjs` 跑满 6/6，并校验期望路由集与实际注册路由一致（新增未覆盖路由会失败）；新增 handler 拒绝分支时补充对应场景。
- 宿主层 401/403/503 准入需在真实 DSH 环境中另行验证，不能以插件单测代替。
- `/version` 与其他路由一样声明 `auth: 'required'` 并经过同一 owner 防线，不成为未认证探测接口。
- 新增错误分支均映射稳定 `code`，不向未授权调用方暴露内部异常堆栈或原文。
