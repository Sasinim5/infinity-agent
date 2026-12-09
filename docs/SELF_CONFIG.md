# Infinity Agent 自我配置指南（SELF_CONFIG）

> 适用：当用户要求“配置你自己”（MCP / 代理 / 路由 / Key）时。

## 核心原则

1. **优先使用 `agent_config` 工具**，不要走 shell 调 REST。
2. `agent_config` 的写操作会触发审批；读操作无需审批。
3. 不读取、不打印任何明文密钥或 token 文件内容。
4. 只有在 `agent_config` 无法覆盖时，才编辑 `config.json`（需告知“重启后生效”，且 agent 不自行重启）。

## `agent_config` 用法

- 读取配置
  - `{"action":"get","section":"mcp"}`
  - `{"action":"get","section":"search"}`
  - `{"action":"get","section":"router"}`
  - `{"action":"get","section":"keys"}`（仅掩码/元信息）

- 写入配置
  - MCP 服务：`{"action":"set_mcp_servers","servers":[...]}`
  - 搜索代理：`{"action":"set_search","proxyURL":"http://127.0.0.1:7897","proxyAutoDetect":true}`
  - 路由模式：`{"action":"set_router","mode":"off"}`
  - 添加 API Key：`{"action":"add_key","providerId":"openai","key":"...","label":"work"}`

## 补充

- 配置文件路径：`config.json`（由运行时 `ctx.configPath` 指定）。
- 数据目录内的 `server-token`、认证凭据等都属于敏感文件，不可读取展示。
