# 0007 路由准入交给 DSH，handler 保留 owner Peer 防线

Status: accepted
Date: 2026-12-15

## 背景

DSH 0.2.2-rc.5 上，插件通过 `connection.requestRejection(req)` 自行完成 Host/Origin 与登录态校验。DSH 0.3.0-rc.2 已移除 `requestRejection`：WebServer 路由默认采用 `auth: 'required'`，由 `webserver/authorize` 触发 Connection 的来源校验与凭据认证，准入后把 `Peer` 作为 handler 的第三个参数传入。升级后插件在已认证请求上因缺少 `requestRejection` 返回 `503 auth-unavailable`，工作区与本会话搜索不可用。

同时，DSH 0.3 的 Connection 已将来源与凭据校验交由 WebServer 与 Connection 统一接管；若插件继续维护一套 fence，要么重复实现校验逻辑，要么把敏感路由声明为 `auth: 'anonymous'` 再自行调用 `admit`，后者需要额外注入嵌套服务 `connection.authentication`，也会削弱宿主的默认防线。

## 决策

- 三条只读路由（`version`、`search`、`conversation`）统一显式声明 `auth: 'required'`，`inject` 继续包含 `webServer` 与 `connection`；Host/Origin、跨站与凭据认证完全交给 DSH WebServer + Connection。
- handler 保留一层轻量的 fail-closed 防线，并按「Peer 存在性 → owner 身份 → GET 方法」顺序校验：缺少 Peer 返回 `503 auth-unavailable`；非 owner 返回 `403 forbidden`；已准入 owner 的非 GET 请求返回 `403 forbidden`。未准入的 POST 也先得到 503，不暴露方法策略。插件不再复制 `requestRejection` 的 Host/Origin 解析。
- 目录边界、会话 ID 白名单、只读限制与资源上限不变；会话事件读取改用非弃用的 `observation.data.readEvents(0, cursor + 1)`，提取缓存以观察 `cursor` 为键。`observeSession` 的存储失败（`SESSION_QUERY_PERSISTENCE_FAILED`）映射为 `503 unavailable`，超时/中止映射为 `504 timeout`，不存在映射为 `404 not-found`。
- 兼容范围收敛到 `^0.3.0-rc.2`，不保留 0.2.2-rc.x 的双路径鉴权；0.2.2-rc.5 的旧行为由既有 release/tag 记录。
- 宿主准入拒绝以纯文本 401/403/503 返回（带 `Cache-Control: no-store`），不再伪装成插件 JSON；插件自身的 handler 错误继续使用稳定 `code`。

## 影响

- 默认部署下，浏览器页面或持有 owner 凭据的客户端可通过宿主准入；未认证、跨站或 Host 不受信的请求在进入 handler 前即被宿主拒绝。
- 非 owner 的 `Peer`（例如只读分享/远程查看者）无法读取本地工作区与会话内容；即使路由被误配或绕过，handler 仍拒绝无 owner Peer 的请求。
- 插件与 DSH 的安全边界对齐：来源与凭据策略只在宿主维护一份实现，插件不会因复制 Host 解析而引入与 `trustedHosts` 不一致的分支。
- `tests/route.test.mjs` 必须对全部三条路由覆盖 `auth: 'required'` 声明、缺 Peer（含 POST）、非 owner、非 GET 与目录越界；`scripts/verify-auth-fence.mjs` 验证插件侧的 6 个契约场景，并校验期望路由集与实际注册路由一致，宿主层 401/403/503 需在真实 DSH 中另行验证。
- 会话事件读取已迁移到 `observation.data.readEvents()`，不再依赖已弃用的 `SessionObservation.events`；若 DSH 后续调整读取接口，需同步更新 `handleConversation` 与测试 fixture。

## 备选方案

- **保留自定义 fence，改用 `connection.admit` 并把路由设为 `auth: 'anonymous'`**：能保持旧的 JSON 错误形态，但重复来源与凭据校验、需要额外注入 `connection.authentication` 嵌套服务，并把本应受保护的敏感路由声明为匿名，放弃。
- **只用宿主 `auth: 'required'` 而不检查 owner Peer**：实现最少，但会把非 owner 的准入 Peer 也视为可读取工作区内容，缺少纵深防御，放弃。
- **同时兼容 0.2.2-rc.x 与 0.3.x 的双路径鉴权**：需要运行期探测 `requestRejection`/`admit` 与不同 WebServer 签名，显著增加维护与测试成本；旧版本已通过 tag/release 记录且无需适配，放弃。
