# Mem

[English](README.md) | 简体中文

给 Kimi Code、Codex、Claude Code 这类 Coding Agent 用的本地记忆工具，思路来自 Anthropic 的 [The components of agent memory](https://www.anthropic.com/research/components-of-agent-memory)。

新开一个会话，Agent 就忘了上次聊过什么。如果只让它往一个 Markdown 文件里记笔记，用久了会遇到两个问题：临时信息越攒越多，关键经验混在里面很难找到；某次记错的结论留在文件里，后面的会话会一直照着错做。

Mem 把记忆分成两部分处理。干活时，Agent 只在 `.mem/` 里留下原始日志和简短笔记。任务收尾或空闲时跑 `mem dream`，Mem 会对照原始日志纠正记错的笔记，把零散笔记合并成带双链的 Wiki，并把最常用的规则提炼到 `MEMORY.md`。`MEMORY.md` 上限固定为 200 行或 25 KB，超出的细节自动移到 Wiki 里，只留一行链接。新会话启动时只加载 `MEMORY.md`，需要细节再查 Wiki 或搜索。

## 实测效果

仓库内置了两组离线评测，不需要 API Key，运行 `mem demo --scenario all` 几秒即可复现。

### 1. 跨会话学习（复现 CL-Bench 数据库问答）

连续跑 3 个互相独立的会话，每轮 40 道数据库问答题，同时混入 320 条无关的监控噪音笔记（共 327 条笔记）：

| 阶段 | 答对率 | 作答依据 | 顶层 `MEMORY.md` 占用 |
| --- | --- | --- | --- |
| 无记忆基线 | 25.0%（10/40） | 只靠模型已有知识猜测 | 无 |
| 第 1 轮（在线笔记 + 搜索） | 85.0%（34/40） | 搜索历史笔记命中 24 题 | 尚未生成 |
| 第 2、3 轮（离线整理后） | 100.0%（40/40） | 30 题直接读 `MEMORY.md` 命中，无需搜索 | 34 行，3.4 KB（约 1,142 tokens） |

整理 3 轮之后，`MEMORY.md` 仍只有 34 行，Wiki 共 31 页，没有失效链接。

### 2. 错误记忆纠正（复现宝可梦红 Mt. Moon 案例）

Agent 在会话 1 中把 Mt. Moon 入口的宝可梦中心位置错记成「在东侧」，随后连续 3 次向东走掉下单向台阶，陷入死循环。

跑一次 `mem dream` 后，Mem 对照该会话的移动日志（`mt-moon-1:evt_000006`）发现矛盾，把笔记改为「在西侧」并附上日志出处，同步更新 Wiki 页面 `[[mt-moon]]`。会话 2 启动时，`MEMORY.md` 中包含正确的西侧路线，不再出现东侧的错误结论。

### 3. 日常写代码的场景

比如在项目里告诉 Agent「发版时先跑数据库迁移，再滚动重启」，它会写进笔记。过几天它记错了某个命令参数，在终端里报错后又改对；跑一轮 `mem dream` 时，这条笔记会对着当时的终端日志更新成可用的命令。几个月下来攒了几百条笔记，新开会话时注入的 `MEMORY.md` 依然只有几十行。

## 安装与试用

需要 Python 3.11+ 和 [uv](https://docs.astral.sh/uv/)。

```bash
# 在本仓库目录执行，安装 mem 命令
uv tool install --editable .

# 跑一遍上面的两组评测，并启动本地看板
mem --root /tmp/mem-demo init
mem --root /tmp/mem-demo demo --scenario all
mem --root /tmp/mem-demo serve --port 8765
```

浏览器打开 http://127.0.0.1:8765 ，可以查看四层记忆的数量、`MEMORY.md` 的占用情况、Wiki 关系图、原始日志，以及每次 `dream` 前后的逐行对比。

## 接入方式

### Kimi Code、Codex、Claude Code

在你的项目目录运行 `mem init`，把下面这段贴进项目的 `AGENTS.md`（Claude Code 也可以放 `CLAUDE.md`）：

```markdown
## 长期记忆（.mem/）
- 会话开始时先读 `.mem/MEMORY.md` 里的核心规则和主题链接。
- 不确定项目约定或历史决策时，运行 `mem search "<关键词>" --json` 查一下。
- 确认了的规则、事实或踩坑经验，用 `mem note add --session <任务名> --body "..." --tags <主题>` 记下来。
- 行号、临时报错等用完即弃的信息不要记。
```

完成一个阶段的任务后（或者设成每晚定时任务），跑一次离线整理：

```bash
# Kimi Code：直接用本机已登录的 kimi CLI
mem dream --provider kimi

# Claude Code：用本机 claude CLI
mem dream --provider claude

# Codex 或其他 OpenAI 兼容接口：
export OPENAI_API_KEY="sk-..."
export MEM_LLM_MODEL="gpt-4o-mini"
mem dream --provider openai
```

每次整理前都会自动备份。觉得整理结果不理想时，执行 `mem rollback <run_id>` 就能恢复到整理前的状态。

### 自己的 Harness

可以在三个位置调用 `mem`（命令行加 `--json`，或直接调 Python API）：
- 会话开始：`mem context --json`，把返回的 `MEMORY.md` 拼进系统提示词。
- 对话过程中：用 `mem log` 记录原始对话和工具结果，用 `mem search` 检索相关经验，用 `mem note add` 写笔记。原始日志是后续纠错的依据，建议完整记录。
- 会话结束或空闲时：`mem dream --provider openai --json`。

Python 示例：

```python
from pathlib import Path
from mem.store import MemStore
from mem.capture import SessionCapture
from mem.search import SearchEngine
from mem.dream import run_dream
from mem.llm import create_dreamer

store = MemStore(Path("."))
store.init()
cap = SessionCapture(store)

bundle = cap.session_start()  # 返回 memory_md、prompt、budget、warnings
cap.record_event("s1", "user", "message", user_msg)
hits = SearchEngine(store).query(user_msg)
cap.record_note("发版前先跑数据库迁移。", session_id="s1", tags=["deploy"])

run_dream(store, create_dreamer("openai"))
```

## 开发

```bash
uv run pytest -q
uv run ruff check src tests
```

完整的目录结构、存储格式和校验规则见 [tasks/prd-agent-memory.md](tasks/prd-agent-memory.md)。
