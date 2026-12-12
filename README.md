# AgentAPI

本机网关 + 控制台。Node.js >= 20，无运行时依赖。

## 启动

```sh
cd ~/Desktop/agentapi
npm start
open http://localhost:20800/agentapi.html
```

CLI：

```sh
node bin/agentapi.js start|stop|restart|status|open
```

## 端口与数据

| 项 | 默认 |
|---|---|
| 控制台 | `20800`（`AGENTAPI_WEB_PORT`） |
| 网关 | `20900`（`config.json` 的 `port`） |
| Kiro IDE 面 | `20901` / `20902` |
| 数据目录 | `~/.agentapi`（`AGENT_API_HOME`） |

只绑回环。密钥只进系统凭据存储：macOS Keychain / Windows DPAPI。

## 功能

- 多上游：新增、编辑、删除、设为当前。
- 多钥匙：同一上游多把钥匙，支持选用、标失效、删除。
- 模型目录：从上游 `/models` 拉取，搜索、勾选、添加。
- 客户端接入：Claude Code / Codex CLI / Kiro。
- 高级：自动切换、切换历史、Kiro 外发闸、日志。
- 用量：`/agentapi-usage.html`。

## 目录

```
bin/agentapi.js     CLI
gateway/            网关
web/server.js       控制台与托管接口
web/manager.js      网关进程生命周期
web/build.js        页面生成
web/templates/      页面模板
web/public/         生成页
```

```sh
npm run build       # 重新生成 web/public
```

## 平台

- macOS：钥匙进 Keychain。
- Windows：钥匙用 DPAPI 加密存在 `secrets.dpapi.json`，页面片段是 PowerShell。
- Linux 未适配。

## License

MIT
