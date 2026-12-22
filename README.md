# Agentic RAG

一个面向团队知识库场景的开源 RAG 应用：支持多格式文档导入、版本化发布、权限控制、混合检索、带引用的问答，以及可选的 Agent 工作流。

项目的目标不是只演示一次向量搜索，而是提供一个可以继续扩展的知识库应用骨架，帮助你在真实业务语料上验证文档解析、检索、问答、权限和评测链路。

> **项目状态：Alpha**
>
> 当前版本适合本地开发、小团队试用和 RAG 方案验证。生产部署前请完成身份系统、审计、对象存储、任务队列、备份恢复和企业级权限等建设，详见[生产化说明](#生产化边界)。

## 主要能力

- **多格式文档**：Markdown、PDF、Word、PPT、Excel、HTML 和常见图片
- **版本化知识管理**：上传、解析、预览、发布、下架、失败重试和版本冲突保护
- **混合检索**：PostgreSQL 全文检索/BM25、向量检索、RRF 融合和可选 reranker
- **Agent 问答**：查询改写、澄清、补充检索、比较问题处理和证据不足时拒答
- **可靠引用**：答案只允许引用当前用户有权限访问的文档片段
- **会话能力**：问答历史、连续追问、会话标题和权限变更后的访问检查
- **可观测性**：请求 ID、结构化日志、Prometheus 指标、索引积压和模型失败统计
- **评测工具**：检索 Recall/MRR、混合检索对照、rerank A/B、多格式和答案评测

## 架构概览

```text
React + Vite
      |
      v
NestJS API  ---- PostgreSQL
      |              |
      |              +-- 用户、权限、文档版本、chunks、会话
      |
      +-- 文档解析 worker ---- MinerU（本机或云端）
      |
      +-- 检索层 ------------ BM25 + Chroma 向量检索 + RRF/rerank
      |
      +-- 问答层 ------------ ModelAdapter + LangGraph Agent
```

核心代码位于 `backend/src/`，前端位于 `frontend/`，评测工具位于 `eval/`。

## 快速开始

### 环境要求

- Node.js 24
- PostgreSQL
- 可选：Chroma，用于向量检索
- 可选：OpenRouter API Key，用于 OpenRouter 模型和 embedding；或本机 Codex CLI，用于本地模型问答
- 可选：本机 MinerU，用于 Office、PDF、HTML 和图片解析

### 启动本地演示

```sh
git clone <your-fork-or-repository-url>
cd agentic-rag
npm ci

cp .env.example .env
# 根据本机 PostgreSQL 修改 DATABASE_URL

npm run seed:demo
npm run build
npm start
```

打开 <http://127.0.0.1:8788>。

`seed:demo` 会导入 10 份合成文档，并创建以下本地演示账号：

| 账号 | 密码 | 权限 |
| --- | --- | --- |
| `member` | `local-member-p1` | 读取全员库 |
| `engineer` | `local-engineer-p1` | 读取全员库和工程库 |
| `admin` | `local-admin-p1` | 管理两个知识库 |

这些账号只用于本地演示，请不要用于公开部署。

### 启用向量检索

不配置 embedding 时，项目仍可使用 PostgreSQL 关键词/BM25 检索。需要混合检索时，启动本机 Chroma 并在 `.env` 中配置 `OPENROUTER_API_KEY` 和 `EMBEDDING_MODEL`：

```sh
python3 -m venv .venv
.venv/bin/pip install chromadb==1.5.9
.venv/bin/chroma run --host 127.0.0.1 --port 8000 --path .data/chroma
```

### 启用 Agent 问答

```dotenv
LLM_PROVIDER=openrouter
OPENROUTER_API_KEY=your-key
LLM_MODEL=your-model
AGENT_ENABLED=1
```

如果只需要基础问答，可以不启用 Agent。更多开关见 [.env.example](.env.example)。

## 开发命令

```sh
npm run dev          # 编译后端并启动完整应用
npm run build        # 构建后端和前端
npm run typecheck    # 类型检查
npm test             # 后端、API、检索和评测测试
npm run seed:demo    # 初始化本地演示数据
```

默认服务监听 `127.0.0.1:8788`。测试需要一个独立的 PostgreSQL 数据库，并通过 `TEST_POSTGRES_URL` 配置连接地址。

## 检索与问答流程

1. 管理员上传文档，系统保留原始文件并创建待处理版本。
2. 解析 worker 将文档统一转换为 Markdown，再按章节切分为 chunks。
3. 当前已发布版本进入 PostgreSQL 全文索引和可选的 Chroma 向量索引。
4. 查询按照用户权限和知识库范围执行关键词、向量或混合检索。
5. Agent 根据证据决定直接回答、澄清、改写查询、补充检索或拒答。
6. 输出经过引用和权限校验后返回，引用链接只暴露当前仍可访问的原文。

模型通过 `ModelAdapter` 接口接入，默认支持 OpenRouter 和 Codex CLI。你可以在不改问答流程的情况下替换模型供应商。

## 评测

项目包含可重复运行的检索和答案评测：

```sh
node --test eval/*.test.mjs
node eval/run.mjs --base http://127.0.0.1:8788 --suite all
node eval/run.mjs --base http://127.0.0.1:8788 --suite acceptance --answers
```

评测覆盖关键词、向量、混合检索、rerank A/B、权限过滤、无答案问题、多格式文档和 Agent 答案。当前 fixture 主要是合成语料，接入真实业务前应建立自己的黄金问题集和人工审核流程。完整说明见 [eval/README.md](eval/README.md)。

## 生产化边界

当前实现有意保持简单，以下能力不应被视为已经完成：

- SSO/OIDC/SAML、LDAP/AD、SCIM、MFA 和组织/团队管理
- 文档级 ACL、群组继承权限和完整管理员审计日志
- 对象存储、独立消息队列、可水平扩展的解析/索引 worker
- PostgreSQL、向量库和原始文件的备份恢复与灾难演练
- Confluence、SharePoint、飞书、Notion、网盘、Git 等企业连接器
- 文档负责人、审批流、有效期、复审提醒和知识血缘
- API 限流、配额、密钥轮换、DLP、敏感信息识别和合规留存
- 面向真实业务语料的质量门禁、SLA 和持续评测

此外，默认服务只绑定本机回环地址，文件默认保存在本地 `DATA_DIR`，文档解析和向量同步由应用进程内的 worker 驱动。请在部署到共享网络或生产环境前完成安全审查和架构改造。

## 数据与隐私

启用云端 MinerU、OpenRouter embedding 或 reranker 时，相关文档内容或候选片段会发送给对应的外部服务。请先确认数据分类、出境要求、供应商协议和组织安全政策；对敏感资料优先使用本机解析和合规的模型部署方式。

## 贡献

欢迎提交 Issue、评测样例和 Pull Request。建议在提交前运行：

```sh
npm run typecheck
npm test
```

新增检索策略、解析器或模型适配器时，请同时补充针对性测试和评测案例。

## License

当前仓库尚未包含 `LICENSE` 文件。公开发布前请根据项目维护者的意图补充明确的开源许可证。
