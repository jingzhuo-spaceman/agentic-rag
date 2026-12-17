# 小团队知识库

## 目录结构

| 路径 | 职责 |
|---|---|
| `frontend/` | React 页面、登录与注册、问答界面 |
| `backend/src/` | NestJS 后端，包含认证、文档、检索、问答、数据库、外部集成与任务运行 |
| `backend/scripts/`、`backend/fixtures/` | 演示数据导入脚本与合成资料 |
| `backend/test/`、`backend/tools/diagnostics/` | API 回归测试、单元测试及独立检索诊断 |
| `eval/`、`docs/` | 检索与问答评测，以及项目决策记录 |

## 本机启动

所有命令从项目根目录运行。需要 Node.js 24 和 PostgreSQL。先创建应用数据库，在 `.env` 中设置 `DATABASE_URL`（格式见 [环境变量示例](.env.example)）。连接账号需要在目标 schema 中建表的权限；后端首次启动时会初始化表。

```sh
npm ci
npm run seed:demo
npm run build
npm start
```

打开 [本地知识库](http://127.0.0.1:8788)。`seed:demo` 创建演示账号并导入 10 份合成文档，适合首次启动。后续修改后可用 `npm run dev` 重新编译后端并启动。

| 账号 | 演示密码 | 权限 |
|---|---|---|
| `member` | `local-member-p1` | 读取全员库 |
| `engineer` | `local-engineer-p1` | 读取全员库和工程库 |
| `admin` | `local-admin-p1` | 管理两个库 |

管理员可邀请成员并发布、更新或下架文档。通过 `POST /api/manage/libraries/:library/access` 授权或撤销已有成员的读取权限，请求体为 `{"username":"engineer","enabled":false}`。现有会话在下一次请求时使用最新权限。

从 SQLite 升级时，先停止旧后端，将 `DATA_DIR` 指向原数据目录、`DATABASE_URL` 指向空的 PostgreSQL 数据库，然后执行 `npm run db:migrate:sqlite`，再启动新后端。不要先运行 `seed:demo`。导入会保留账号、权限、会话、文档版本和向量索引进度，并重建关键词索引。旧 `p1.sqlite`、`originals/` 原件和 Chroma 数据不需要移动或修改。

## 模型与文档解析

默认使用 PostgreSQL 全文检索，保留中文分词和故障码匹配。配置 `OPENROUTER_API_KEY` 和 `EMBEDDING_MODEL`，并启动 `CHROMA_URL` 指向的本机 Chroma 后，服务会为现行文档建向量索引并使用混合检索。向量不可用时混合检索回退到关键词。

```sh
python3 -m venv .venv
.venv/bin/pip install chromadb==1.5.9
.venv/bin/chroma run --host 127.0.0.1 --port 8000 --path .data/chroma
```

在本机 `.env` 中设置 `LLM_PROVIDER=codex` 启用问答。设置 `AGENT_ENABLED=1` 后，可在问答页手动开启 Agent。Agent 最多改写并重检一次。模型服务只接收允许发送的资料，配置项见 [环境变量示例](.env.example)。

PDF 默认使用本机 `~/.local/bin/mineru-kit` 的 Standard 模型，可用 `MINERU_BIN` 指定路径。云端模式需要 `MINERU_PROVIDER=cloud`、`MINERU_TOKEN` 和 `unzip`，上传时须确认允许外部处理。已标记仅本机处理的 PDF 继续使用本机解析。

## 验证与评测

`npm test` 运行后端和评测工具测试。请将 `TEST_POSTGRES_URL` 配置为独立测试库的连接 URL；测试账号需要创建 schema 的权限。`npm run typecheck` 检查前后端类型。

`npm run diagnostics:retrieval` 用固定向量验证本机 Chroma 和 PostgreSQL。用 `-- --verify-only` 复查已有索引，用 `-- --openrouter` 测试真实向量。`npm run diagnostics:serve` 在默认端口 `8787` 提供独立的合成资料诊断接口。

评测工具支持关键词、向量、混合检索以及基础问答与 Agent 对照。运行和判分细节见 [评测说明](eval/README.md)。
