# 重载对照表

修改完成后，按改动类型选择对应的生效与验证方式；完整说明见 `../../../docs/DEVELOPMENT.md`。

| 改动文件 | 原因 | 生效方式 | 验证方式 |
|---|---|---|---|
| `index.js`、`search.js`、`conversation.js` | 服务端模块由宿主加载；本地 `link:` 包文件在重载时被替换 | 调用 `plugin_manager set_plugin`（`target: include:simple-search`, `enabled: true`）；若返回 `restart-required`，按 `nextStep` 最小重启宿主 | 刷新后在已登录页面请求 `/dsh-simple-search/version` 应为 200 JSON；未认证 `curl` 应为宿主 401；运行 `npm run check:auth` |
| `client.js` | 浏览器端模块在页面加载时执行 | 刷新页面；若同时在运行 `pnpm run dev:web`，客户端 bundle 支持热替换 | 人工验证双击 `Shift`、范围切换与外观设置卡 |
| `package.json`、`cordis.patch.yml` | 宿主重载时会重新读取 linked package 的清单 | 首次安装用 `install_bundle`；已安装后调用 `set_plugin` 触发重载；`restart-required` 时按 `nextStep` 最小重启 | `application=applied` 且 `warnings=[]`；已登录页面 `/version` 的版本号与 `package.json` 一致 |
| `locale/*.json`、`icon.svg` | 资源随 bundle 读取 | 通过 `set_plugin` 重载后刷新页面 | 检查插件详情页的标题、描述和图标 |
| `tests/`、`scripts/` | 不参与运行时 | 无需重载 | 运行对应测试或检查命令 |

## 常用验证命令

```sh
# 未认证探测：宿主按 auth:'required' 拒绝时为 401；404 表示路由未注册
curl -s -o /dev/null -w '%{http_code}\n' 'http://127.0.0.1:3080/dsh-simple-search/version'

# 路由准入契约与 owner/method/root 防护检查（无需启动 DSH）
npm run check:auth
```

在已登录页面的 console 中确认宿主准入已放行并进入插件 handler：

```js
fetch('/dsh-simple-search/version', { credentials: 'same-origin' }).then(r => r.json())
// 期望 { ok: true, value: { plugin: 'dsh-simple-search', version: '2.0.0', ... } }
```

检查客户端插槽注册（有 inspect 工具时可用）：

```text
cordis_inspect Slots.listSubTree root=shell.overlay
  → occupant id "simple-search", active true
```

## 判定标准

- 首次安装与重载都必须以 `plugin_manager` 返回 `application=applied` 且 `warnings=[]` 为准；`restart-required` 时按 `nextStep` 处理。仅看日志、进程列表或页面 boot payload 不能算安装成功。
- 已安装后再次调用 `install_bundle` 会返回 `already-installed` 且不重载，应改用 `set_plugin`。
- `/version` 返回 `401` 只证明宿主路由已注册并执行了 `auth:'required'` 准入，不能证明插件 handler 正常；必须再在已登录页面确认返回 200 JSON。
- 服务端改动不能只看单测通过：单测直接加载源码文件，而运行中的页面走宿主加载的模块。原地重载不一定改变宿主 `pid`，应以 `application`、已登录页面的响应与 `warnings` 为准。
- 宿主层的未认证（401）、跨站/异源（403）与认证不可用（503）由 DSH WebServer + Connection 负责；插件单测和 `check:auth` 覆盖的是路由声明与 handler 的 owner/method/root 防线。
- 没有浏览器自动化控制能力时，交互与视觉项只能标注为「待用户确认」。
