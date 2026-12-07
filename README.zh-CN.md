# Mem

[English](README.md) | 简体中文

给 Kimi Code、Codex、Claude Code 这类编程 Agent 用的本地记忆工具，设计参考 Anthropic 的 [The components of agent memory](https://www.anthropic.com/research/components-of-agent-memory)。TypeScript 实现运行在 Node.js 22+ 上，没有第三方运行时依赖。`.mem/` v1 磁盘格式与 `python/` 里的 Python 参考实现双向兼容。

会话进行中，Agent 把原始对话日志和简短笔记写入 `.mem/`。会话之间运行 `mem dream`，Mem 对照日志修正记错的笔记，把零散笔记合并成带双链的 Wiki，只把最常用的规则留在 `MEMORY.md`（上限 200 行或 25 KB，超出时直接报错，绝不静默截断）。

## 实测效果

运行 `mem demo --scenario all` 即可在几秒内复现下面两组离线评测，不需要 API Key。

| 评测场景 | 整理前 | 整理后 | 顶层记忆占用 |
| --- | --- | --- | --- |
| 跨会话学习（CL-Bench 数据库问答，40 题，混入 320 条噪音共 327 条笔记） | 无记忆基线 25.0%；第 1 轮靠搜索笔记答对 85.0% | 离线整理后答对 100.0%（40/40），其中 30 题直接读 `MEMORY.md` 命中 | 34 行，3.4 KB（约 1,142 tokens）；3 轮整理后 Wiki 共 31 页，0 个失效链接 |
| 错误记忆纠正（宝可梦红 Mt. Moon） | 笔记把宝可梦中心错记成「在东侧」，Agent 连续 3 次掉下单向台阶 | 审计引用 `mt-moon-1:evt_000006` 把笔记改为「在西侧」，并更新 `[[mt-moon]]` | 第 2 个会话的 `MEMORY.md` 直接给出西侧正确路线 |

## 安装与试用（npm / npx）

需要 Node.js 22 或更高版本。在本仓库目录执行：

```bash
npm install
npm run build
npm link        # 可选：全局安装 mem 命令

# 不执行 npm link 也可以直接运行：
node dist/cli.js --root /tmp/mem-demo init
node dist/cli.js --root /tmp/mem-demo demo --scenario all
node dist/cli.js --root /tmp/mem-demo serve --port 8765
```

发布到 npm 后，可以把 `mem <命令>` 换成 `npx -y agent-mem <命令>`。浏览器打开 http://127.0.0.1:8765 可以查看只读看板，包括 `MEMORY.md` 占用、原始日志、笔记、Wiki 关系图和每次整理的逐行对比。

## MCP 服务（`mem mcp`）

先在项目目录运行 `mem init`。`mem mcp` 通过标准输入输出收发按行分隔的 JSON-RPC 2.0 消息，提供 11 个工具（`mem_context`、`mem_search`、`mem_log`、`mem_note_add`、`mem_note_list`、`mem_feedback`、`mem_wiki_read`、`mem_wiki_list`、`mem_dream`、`mem_rollback`、`mem_status`）以及 MCP 资源（`mem://memory` 和 `mem://wiki/<slug>`）。

服务默认使用客户端的工作目录和离线 `scripted` 后端。需要固定项目时，在 `args` 的 `"mcp"` 前加上 `"--root", "/path/to/project"`；在 `"mcp"` 后加上 `--provider <kimi|claude|openai>` 可指定默认的离线整理后端。

### Kimi Code

写入 `~/.kimi-code/mcp.json`：

```json
{"mcpServers": {"mem": {"command": "node", "args": ["/path/to/Mem/dist/cli.js", "mcp", "--provider", "kimi"]}}}
```

发布到 npm 后，也可以改成 `"command": "npx", "args": ["-y", "agent-mem", "mcp", "--provider", "kimi"]`。

### Codex

写入 `~/.codex/config.toml`：

```toml
[mcp_servers.mem]
command = "node"
args = ["/path/to/Mem/dist/cli.js", "mcp", "--provider", "openai"]
```

### Claude Code

用命令行注册：

```bash
claude mcp add mem -- node /path/to/Mem/dist/cli.js mcp --provider claude
```

或者在项目里提交 `.mcp.json`：

```json
{"mcpServers": {"mem": {"command": "node", "args": ["/path/to/Mem/dist/cli.js", "mcp", "--provider", "claude"]}}}
```

## 命令行与离线整理

所有命令都支持 `--root <路径>`，除 `serve` 外的命令支持 `--json`。`mem search` 默认过滤已归档的 `stale` 笔记，加上 `--include-stale` 可一并检索。

```bash
mem init
mem log <会话名> --role user --kind message --content "..."
mem note add --session <会话名> --body "..." --tags <主题>
mem search "<关键词>"                 # 加上 --include-stale 可包含已归档笔记
mem context
mem status
```

完成一个阶段的任务后（或设成定时任务）跑一次离线整理。每次整理前都会自动备份，不满意时用 `mem rollback <run_id>` 恢复。

```bash
mem dream --provider kimi      # 使用本机已登录的 kimi CLI
mem dream --provider claude    # 使用本机已登录的 claude CLI
export OPENAI_API_KEY="sk-..." MEM_LLM_MODEL="gpt-4o-mini"
mem dream --provider openai    # 任意 OpenAI 兼容接口（可选 OPENAI_BASE_URL）
mem dream                      # 默认 scripted 后端，离线可复现
```

## 开发与 Python 参考实现

```bash
npm run typecheck
npm test
```

`python/` 保留了旧的 Python 3.11+ 参考实现（测试命令：`uv run --project python pytest -q`）。跨语言端到端测试覆盖了两个方向：Python 写入的日志、笔记、Wiki 和整理记录在 TypeScript 中可直接读取、校验哈希并继续整理；TypeScript 写入的存储也能通过 Python 的 `verify_chain` 校验。

存储格式与架构细节见 [tasks/prd-agent-memory.md](tasks/prd-agent-memory.md) 和 [tasks/prd-typescript-rewrite.md](tasks/prd-typescript-rewrite.md)。
