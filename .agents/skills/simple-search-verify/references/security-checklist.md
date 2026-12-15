# 安全核对清单

修改 `index.js` 中的路由、鉴权、目录解析，或调整 `search.js` / `conversation.js` 的目录与上限约束时，逐项核对以下条目。完整威胁模型见 `../../../docs/SECURITY.md`。

## 路由与准入

- [ ] 插件的 `inject` 列表同时包含 `webServer` 与 `connection`；`connection` 是宿主准入所需的隐式依赖（插件不直接 `ctx.get('connection')`），不要因为“未直接读取”而删除。缺少 `connection` 时不挂载，宿主对 `auth:'required'` 路由返回 503。
- [ ] 三条路由（`/version`、`/search`、`/conversation`）全部显式声明 `auth: 'required'`，没有任何一条改为 `anonymous` 或缺失 `auth`。
- [ ] Host/Origin、跨站与凭据校验由 DSH WebServer + Connection 完成；插件不再调用已删除的 `connection.requestRejection`，也不重复实现 Host/Origin 解析。
- [ ] 所有路由 handler 都经过同一套防线，校验顺序为 Peer 存在性 → owner 身份 → GET 方法：未准入的 POST 也先返回 503，不暴露只读方法策略；只有已准入 owner 的非 GET 才返回 403。
- [ ] 缺少 / `null` Peer 返回 `503 auth-unavailable`，绝不降级放行。
- [ ] 非 owner Peer（如只读分享/远程查看者）返回 `403 forbidden`。
- [ ] 非 GET 请求返回 `403 forbidden`，路由严格只读，不提供写文件、修改工作区或执行命令的能力。
- [ ] `/version` 与搜索路由使用同一套 `auth:'required'` 与 owner 防线，不成为未认证探测接口。
- [ ] 宿主拒绝（401 未认证、403 不受信来源/跨站、503 认证不可用）由 DSH 返回纯文本；插件文档与测试不能把它们描述为插件 JSON 错误。

## 目录解析

- [ ] 默认搜索根目录只来自当前会话工作目录或已注册工作区，不回退到 `process.cwd()`。
- [ ] 显式传入的 `root` 先做 `path.resolve` 和 `realpath`，再校验是否落在会话目录或已注册工作区内。
- [ ] 路径包含关系通过 `isWithin` 按路径段边界判断，不使用字符串前缀匹配。
- [ ] 目标目录不存在返回 `422 bad-root`，越界返回 `403 denied`。
- [ ] 符号链接和 `..` 无法绕过 `realpath` 校验。

## 会话内容与错误映射

- [ ] 仅通过 `sessionQuery.observeSession` 读取会话，并通过 `observation.data.readEvents(0, cursor + 1)` 读取观察快照，不读取已弃用的 `observation.events`、不拼接会话文件路径；`observeSession` 的 lease 在所有成功与异常路径下都释放。
- [ ] 仅提取 `user/message` 中 `source.kind === 'user'` 的文本与 `assistant/message` 的 `text` 块；reasoning、工具调用/结果、系统/开发者消息与合成上下文被排除。
- [ ] 会话不存在返回 `404 not-found`；`SESSION_QUERY_ABORTED` / 超时返回 `504 timeout`；`SESSION_QUERY_PERSISTENCE_FAILED` 或缺少 `sessionQuery` 返回 `503 unavailable`；其余异常返回 `500 internal` 且不泄露内部堆栈。
- [ ] 错误信息不泄露未授权路径的目录或文件内容。

## 搜索与上限控制

- [ ] 空查询、超长查询或非法正则返回 `400 invalid-pattern`。
- [ ] 路由参数 `limit` 被限制在 `MAX_MATCHES`（会话路由为 `MAX_CONVERSATION_MATCHES`）以内，单文件命中受 `MAX_MATCHES_PER_FILE` 限制。
- [ ] 超时预算、遍历目录项上限与单文件大小上限均正常生效。
- [ ] 排除目录列表由 `SKIP_DIR_NAMES` 统一派生并由两个引擎共用，调用方没有另起一份。

## 测试与运行态覆盖

- [ ] `tests/route.test.mjs` 覆盖：三条路由 `auth:'required'` 声明、`inject` 含 `webServer`/`connection`、缺少/`null` Peer（GET 与 POST）返回 503、非 owner 返回 403、非 GET 返回 403、目录越界返回 403。
- [ ] 会话路由额外覆盖：缺 `sessionQuery`、非法 `sessionId`、会话不存在、超时/中止、`SESSION_QUERY_PERSISTENCE_FAILED`、`data.readEvents` 失败/缺事件数据、匹配异常时 lease 释放。
- [ ] `scripts/verify-auth-fence.mjs` 跑满 6/6，并校验期望路由集与实际注册路由一致（新增未覆盖的路由会使契约检查失败）；新增 handler 拒绝分支时同步补充场景。
- [ ] 版本号测试仍校验 `/version` 与 `package.json` 一致。
- [ ] 真实 DSH 环境中确认宿主准入：未认证请求返回 401/403；已登录页面请求返回 200 JSON 或业务错误。未执行时如实标注为「待验证」，不得用 `npm run check` 代替。

只要有任意一项无法确认勾选，立即停止推进，不要以「其他测试都过了」为由跳过。
