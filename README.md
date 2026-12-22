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

所有命令从项目根目录运行。需要 Node.js 24 和 PostgreSQL。先创建应用数据库，并在 `.env` 中设置 `DATABASE_URL`（格式见 [环境变量示例](.env.example)）。连接账号需要在目标 schema 中建表的权限；后端首次启动时会初始化表。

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

已有 SQLite 数据时，先停止旧后端，再设置 `DATA_DIR` 指向原数据目录、`DATABASE_URL` 指向空的 PostgreSQL 数据库，执行 `npm run db:migrate:sqlite`，然后启动新后端。导入会保留账号、权限、会话、文档版本和向量索引进度，并重建关键词索引；不要先运行 `seed:demo`。旧 `p1.sqlite` 不会被修改，原始文件仍由同一目录下的 `originals/` 提供，Chroma 无需迁移。

## 模型与文档解析

默认使用 PostgreSQL 全文索引召回、BM25 排序，保留中文分词和故障码匹配。BM25 在查询时按用户有权访问、且符合所选知识库的现行文档分块统计词频和平均长度，无需数据库扩展或重建索引；大语料下应基准测试查询开销。配置 `OPENROUTER_API_KEY` 和 `EMBEDDING_MODEL`，并启动 `CHROMA_URL` 指向的本机 Chroma 后，服务会为现行文档建向量索引并使用混合检索。向量不可用时混合检索回退到关键词。

```sh
python3 -m venv .venv
.venv/bin/pip install chromadb==1.5.9
.venv/bin/chroma run --host 127.0.0.1 --port 8000 --path .data/chroma
```

模型通过模块化适配器选择。`LLM_PROVIDER=codex` 使用本机 Codex CLI，`LLM_PROVIDER=openrouter` 使用 OpenRouter，`LLM_MODEL` 可快速切换模型；OpenRouter 复用 `OPENROUTER_API_KEY`。当前默认模型是 `nvidia/nemotron-3.5-super-vl:free`。后续供应商可实现 `ModelAdapter` 后注入运行时，不需要改问答流程。设置 `AGENT_ENABLED=1` 并重启后端可启用 Agent。Agent 先检索再判断：资料充分时直接回答；复杂问题按必答项调用 `search_knowledge` 补查，每项都须有有效引用。每轮最多 3 次模型调用、5 次实际检索（含首查和可选增强），默认总预算 45 秒，可用 `AGENT_TIMEOUT_MS` 调整。普通的单查询改写仍最多重检一次。配置项见 [环境变量示例](.env.example)。

Agent 会话、问答历史与 LangGraph checkpoint 默认写入 `DATABASE_URL` 对应的 PostgreSQL；可用 `AGENT_CHECKPOINT_DATABASE_URL` 单独指定连接。后端启动时初始化或升级相关表，连接账号须有建表及升级表的权限。已有会话保留记忆，但升级前未保存的问答无法回放。

问答页可新建对话、打开历史并继续追问；侧栏优先显示最近使用的会话，AI 使用会话中的用户提问生成短标题，失败时保留临时标题。会话绑定账号和所选知识库，换库须开新会话；旧回答的相关原文若已不可访问，该回答不再显示。Agent 停用后仍可回看历史，基础问答保持单轮。追问会重新检索，不将旧回答或原文存入 checkpoint；资料不足的回答可以回看，但不推进记忆。取消、超时和失败不提交未完成的回合。

设置 `AGENT_INTENT_ROUTING=1` 可为 Agent 开启两层路由：首次检索前识别精确查询、比较、语义解释或默认查询，在混合检索中按意图选择 BM25/向量权重和候选数；检索后仍由模型按证据决定回答、改写或拒答。改写重检沿用原意图，不增加模型调用。普通问答和 `/api/search` 不使用这套策略。向量检索不可用时不进行加权融合。`AGENT_RETRIEVAL_EVAL=1` 仅用于评测，详见 [评测说明](eval/README.md)。

可选设置 `RERANK_MODEL=cohere/rerank-v3.5`，在混合检索中对 RRF 排名前 20 个有权访问的片段重排，再返回前 5 个。重排不改变故障码过滤；失败、超时（3 秒）、单路检索或向量降级时保留原排序。默认不开启；开启后会通过现有 OpenRouter API 密钥发送查询和候选标题、章节及正文，仅在允许外部处理这些内容时启用。`rag_rerank_total` 按结果计数，`rag_rerank_failures_total` 按回退原因计数。

设置 `AGENT_DYNAMIC_TOOLS=1` 并重启后端可试用对话动态分流。Agent 根据本轮问题、同一会话的业务主题与待澄清信息决定直接回应、先澄清或调用知识库检索；没有访问业务单据或联网的工具。直接回应不检索、不附引用、不改变业务会话记忆。入口决策最多用 20 秒并计入每轮 3 次模型调用和总超时；入口失败时，在请求和预算仍有效的情况下回退原有流程。检索权重设置与此开关独立。

设置 `AGENT_QUERY_ENHANCEMENT=1` 可在 Agent 的改写重检中试用 Step-Back 和 HyDE，不增加模型调用次数。Step-Back 补查相关通用规则；HyDE 仅在首轮向量检索未降级时使用，假设文档只用于向量检索，不作为证据。明确包含故障码或版本的查询仍只做改写。默认关闭此开关。

可直接上传 UTF-8 Markdown、PDF、Word（`.doc`、`.docx`）、PPT（`.ppt`、`.pptx`）、Excel（`.xls`、`.xlsx`）、静态 HTML（`.html`、`.htm`、`.shtml`）和常见图片（`.png`、`.jpg`、`.jpeg`、`.webp`、`.gif`、`.bmp`、`.tiff`、`.jp2`）。文件大小上限为 10 MB。

Office 和 HTML 使用本机 MinerU 4.x 的 Flash 档位，图片使用 Basic OCR。解析输出统一转成 Markdown 后分块。默认执行 `~/.local/bin/mineru-kit`，可用 `MINERU_BIN` 指定路径。PDF 默认由本机 MinerU 的 Standard 档位解析。PDF 云端模式需要 `MINERU_PROVIDER=cloud`、`MINERU_TOKEN` 和 `unzip`，上传时须确认允许外部处理。已标记仅本机处理的 PDF 继续受本机处理限制。

## 流式问答与监控

问答页使用 `POST /api/answers/stream`。Agent 先发送检索、判断和重检进度，再通过 LangGraph `custom` 流发送经权限检查的 `answer_delta` 正文片段；OpenRouter 适配器会把模型 SSE 增量直接转发到 LangGraph，最终 `result` 再确认答案、引用及会话保存结果。Codex 适配器没有增量事件时，会在图节点完成后使用校验后的正文回退分段发送。普通问答和澄清等非正文结果不发送片段。`POST /api/answers` 保留一次性 JSON 响应；两种接口都可传 `conversationId` 继续原会话，已保存的回合额外返回 `turnSequence`。`GET /api/conversations` 按 `cursor` 分页列出会话，`GET /api/conversations/:id` 按 `before` 分页加载更早回合。网络中途断开不会自动重发。排障时可用响应头 `X-Request-Id` 查找问答日志。

设置 `METRICS_TOKEN` 后，可在本机用 Bearer 凭据抓取 `GET /metrics`。监控覆盖问答与首个进度事件延迟、模型失败、检索降级、文档解析和向量索引积压。抓取配置、告警规则和 Grafana 查询见[运维说明](docs/monitoring/README.md)。

## 验证与评测

`npm test` 运行后端和评测工具测试。请将 `TEST_POSTGRES_URL` 配置为独立测试库的连接 URL；测试账号需要创建 schema 的权限。`npm run typecheck` 检查前后端类型。

`npm run diagnostics:retrieval` 用固定向量验证本机 Chroma 和 PostgreSQL。用 `-- --verify-only` 复查已有索引，用 `-- --openrouter` 测试真实向量。`npm run diagnostics:serve` 在默认端口 `8787` 提供独立的合成资料诊断接口。

评测工具支持关键词、向量、混合检索、同候选 RRF／重排对照，以及基础问答与 Agent 对照。运行和判分细节见 [评测说明](eval/README.md)。
