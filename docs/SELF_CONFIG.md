# Infinity Agent 自我配置指南（SELF_CONFIG）

> 读者：agent 自己（被问到"配置你自己"时按本文操作，**不要**去网上搜怎么做）+ 用户参考。
> 每轮系统提示里已注入本文的精简版（`src/context/selfconfig.ts`），需要细节时 read_file 本文。

## 0. 总原则

1. **优先 REST 热应用**（立即生效、无需重启）；REST 覆盖不了的才编辑 `config.json`（需重启，告知用户，**绝不自己重启服务进程**）。
2. 应用后**必须验证**（对应的 GET 端点），然后报告改了什么。
3. **永不打印密钥**（auth.json、env 值、headers 里的 token）。
4. 配置目标是"让功能可用"，不是"研究配置机制"——机制全在本文。

## 1. 配置面地图

| 位置 | 内容 | 生效方式 |
|---|---|---|
| REST API（`http://127.0.0.1:<port>`，端口 = `IA_PORT` 环境变量 > `config.web.port` > 8788） | MCP、代理、路由模式、API key、模型切换 | **立即** |
| `config.json`（启动目录） | 全部配置（providers、models、embedding、tasks、memory、kb、tools、rules、catalog、persona、language、web、mcp、search） | 重启后 |
| `~/.infinity-agent/auth.json` | API key 池（多 key + activeId + lastModel）⚠️ 敏感 | 通过 REST 写，立即；**文件工具已硬禁读写此文件**（含 allowOutsideCwd 与只读白名单场景），agent 一律走 keys REST |
| `./data/` | SQLite、日志、运行时状态 | 程序自管理 |

## 2. REST 热应用端点

| 任务 | 调用 |
|---|---|
| 查看 MCP 配置+状态 | `GET /api/config/mcp` → `{servers, states}` |
| **热改 MCP（全量替换）** | `PUT /api/config/mcp`，body `{"servers":[...]}`——先 GET 再改再 PUT（diff-apply：数组里消失的会被移除） |
| MCP 连接状态 | `GET /api/mcp`；重连 `POST /api/mcp/reconnect` `{name?}` |
| 设代理 | `PUT /api/config/search` `{proxyURL, proxyAutoDetect}`（proxyURL 空 + autoDetect=true = 立即重读系统代理） |
| 测代理 | `POST /api/config/search/test` `{proxyURL?}` |
| 路由模式 | `PUT /api/config/router` `{mode:"off"|"auto"}` |
| 加 API key | `POST /api/providers/{id}/keys` `{key, label?}`；列表 `GET /api/keys` |
| 切 key/订阅 | `POST /api/providers/{id}/keys/{keyId}/activate`；轮换 `POST .../keys/rotate` |
| 切主模型 | `POST /api/model/switch` `{spec:"provider/model"}` |

## 3. MCP 服务配置（最常见的自我配置任务）

### 条目结构（`McpServerEntry`）

```jsonc
{
  "name": "godot",                    // 必填，唯一
  "command": ["npx", "-y", "some-mcp-server"],  // stdio 传输：命令数组（不是 command+args 两个字段！）
  "url": "http://127.0.0.1:9090/mcp", // HTTP 传输（与 command 二选一）
  "env": {"KEY": "..."},              // 可选，stdio 环境变量（REST PUT 不修改已有 env）
  "cwd": "D:/proj",                   // 可选，stdio 工作目录
  "headers": {"Authorization": "..."},// 可选，HTTP 头（REST PUT 不修改已有 headers）
  "enabled": true,                    // 可选，false = 停用并断开
  "enforceFor": ["D:/proj"],          // 可选，这些工作区里该服务工具优先（"auto" = 跟随服务自报的项目路径）
  "enforceExtensions": [".tscn"]      // 可选，限定强制管理的文件扩展名
}
```

### 食谱：添加一个 stdio MCP 服务

```bash
# 1. 读当前配置
curl -s http://127.0.0.1:8788/api/config/mcp
# 2. 把新条目追加到 servers 数组，整体 PUT 回去
curl -s -X PUT http://127.0.0.1:8788/api/config/mcp \
  -H "content-type: application/json" \
  -d '{"servers":[ <原有条目...>, {"name":"filesystem","command":["npx","-y","@modelcontextprotocol/server-filesystem","D:/work"],"enabled":true} ]}'
# 3. 验证（status=connected 且有 toolCount）
curl -s http://127.0.0.1:8788/api/mcp
```

常见运行命令形态：`["npx","-y","<npm包>"]`、`["uvx","<python包>"]`、`["<二进制路径>", ...args]`。用户给出 GitHub 仓库时，只需确定它的**启动命令**（README 一般有），配置机制就是上面三步。

### 工具命名

连接后工具注册为 `mcp__<server>__<tool>`（server 名中的非字母数字转 `_`）。

## 4. config.json 主要 section（REST 不覆盖的才编辑文件）

- `providers` / `models.main` / `models.aux`：供应商与主/辅模型（预设见 `src/model/presets.ts`；chatgpt/google/github-copilot 走 OAuth 登录，无需 key）
- `embedding.backend`：`lexical`（默认，零依赖）/ `transformers`
- `search.*`：搜索后端、fallback、proxyURL/proxyAutoDetect（代理用 REST 改更优）
- `tasks.*`：maxConcurrent、allowWrite、autoVerify
- `memory.*` / `kb.*`：注入预算、compaction、KB 自生长
- `tools.*`：maxOutputChars、allowOutsideCwd、readOnlyPaths、autoApprove
- `rules.*`：规则文件开关与 token 预算（规则文件 = `~/.infinity-agent/AGENTS.md` + 项目 AGENTS.md/CLAUDE.md）
- `web.port` / `web.allowPrivateUrls`
- `mcp.servers`：同 §3 结构（文件改动需重启；优先用 REST）

## 5. 故障处理

- PUT 后 `GET /api/mcp` 显示 `error`：看 states 里的 error 字段（命令不存在/包名错/网络需代理——代理见 §2）；修配置后再 PUT 或 `POST /api/mcp/reconnect`。
- REST 不通：确认端口（`IA_PORT` > config.web.port > 8788）；桌面端由壳分配端口，看启动日志。
- 改了 config.json 没生效：文件改动**必须重启**，提醒用户重启（自己绝不重启）。
