# Search and answer evaluation

Run against the local app initialized with `npm run seed:demo`.

```sh
node eval/run.mjs --base http://127.0.0.1:8788 > eval-report.json
node eval/run.mjs --base http://127.0.0.1:8788 --suite acceptance --answers > eval-answers.json
node eval/run.mjs --base http://127.0.0.1:8788 --suite dev --ab > eval-agent.json
node eval/run.mjs --base http://127.0.0.1:8788 --compare-base http://127.0.0.1:8789 --suite all > eval-expansion.json
node --test eval/*.test.mjs
```

`--suite` accepts `dev`, `acceptance`, or `all` (default). The runner logs in as `engineer` for answerable and no-answer cases and as `member` for permission cases. Override demo passwords with `ENGINEER_PASSWORD` and `MEMBER_PASSWORD`. The target must have the latest demo documents published and their normal permissions intact. Login creates sessions on the target.

The 12 development cases and 30 acceptance cases (20 answerable, five no-answer, five permissions) use the [synthetic demo documents](../backend/fixtures/demo-documents.ts). Expected titles and sections identify supporting evidence. Review generated text separately for correctness. Permission cases use the general-only member with and without an engineering library filter. The report flags returned engineering sources or expected restricted titles.

Each search requests keyword, vector and hybrid separately. `available` means the response reports the requested `retrieval.mode` and `degraded: false`; `degraded` means a different reported mode or `degraded: true`; missing or malformed metadata is `unknown`. This is server-reported availability, not independent proof of how retrieval was implemented. Availability counts cover the primary search for each case; unfiltered permission search metadata is reported per case. The evidence denominator includes successful answerable requests even when degraded or unknown; inspect each case and availability before comparing modes. HTTP or malformed-source errors are recorded per case. Exit status 1 signals a request error, detected permission leak, login failure, or invalid arguments; it does not certify retrieval quality, no-answer correctness, or answer quality.

`--answers` sends each question to `/api/answers` using its case's account and records the response and literal term checks. `--ab` compares baseline and Agent answers, including citations and elapsed time. For `--ab`, start the app with `LLM_PROVIDER=codex` and `AGENT_ENABLED=1`. The Codex CLI cost field is `null`. Review answer output and citations for correctness, unsupported claims, permissions, and appropriate refusal against the published corpus.

For expansion comparisons, run two Agent-enabled servers with the same corpus, index, model, permissions, and configuration. Set `AGENT_QUERY_ENHANCEMENT=1` only on the server passed as `--compare-base`; `--base` is the rewrite-only server. The runner logs into each server separately and sends the same scoped questions and accounts to both. The report retains each complete response, including any intent or first-search metadata, and summarizes each variant overall and by the response's reported retrieval health: healthy hybrid, healthy keyword, degraded, other, or unknown. These buckets reflect response metadata, not independently verified branch behavior.

`evidenceHit5` counts answerable cases whose expected title, library, and section appear among the final five sources. `retryEvidenceHit5` uses answerable cases reporting exactly two logical searches; missing search metadata is excluded. The denominators are `evidenceTotal` and `retryEvidenceTotal`. `correctCitedAnswers` counts answerable responses that are answered, contain all required literal terms, cite the expected source, and have citation URLs present in the returned sources. `invalidCitations` counts responses with an unmatched URL or an answered response without citations. `unsupportedAnswers` counts answered no-answer and permission cases, with `refusalTotal` as denominator; `permissionLeaks` counts restricted source exposure. These checks do not establish that all claims are supported; manually review answers and citations. P50 and P95 use nearest-rank elapsed times of successful requests, including generation-unavailable responses; errors are counted separately. Empty buckets report null percentiles. Compare case-level results as well as aggregate counts, especially when retrieval health differs between servers. The exit status also flags paired request errors and permission leaks, but does not establish quality.

The demo corpus supports paraphrased recovery and eligibility questions, exact codes, refusals, and permission checks. Add explicitly version-labeled published documents and dedicated general-rule/vocabulary-gap fixtures before drawing conclusions about cross-version comparisons or systematic semantic generalization; historical fixture versions alone are not evidence that both versions are searchable.

Missing metadata is marked unknown. Transport and schema failures are reported separately. Use representative evaluation data and authorized users for manual acceptance.

For the optional routing comparison, start two independently configured instances with equivalent published demo datasets, permissions and model settings. Set `AGENT_ENABLED=1` and `AGENT_RETRIEVAL_EVAL=1` on both; set `AGENT_INTENT_ROUTING=0` on the control and `AGENT_INTENT_ROUTING=1` on the treatment. Then run:

```sh
node eval/run.mjs --base http://127.0.0.1:8788 --routing-base http://127.0.0.1:8789 --suite acceptance > eval-routing.json
```

The runner creates separate sessions on both instances and sends paired Agent requests. Permission cases also run without a library filter. The routing comparison adds semantic paraphrases, ordinary comparisons, and a cross-version question that should be refused because the historical version is not published. `routing` reports success, first-search modes, degradation separately from healthy non-hybrid searches, missing metadata, final evidence and citations, no-answer outcomes, elapsed time, and permission leaks. `noFirstSearch` requires `agent.searches = 0` and no first-search payload; filtered permission cases in that state count as `noScopeCandidates`, not confirmed permission denials. Missing Agent metadata, malformed first-search metadata, or an invalid/misplaced intent is counted as missing metadata.

`byIntent` groups answerable pairs by treatment intent. Hit@5 and MRR@5 use the first five first-round sources and include only pairs where both sides report non-degraded hybrid retrieval and valid routing intent metadata. A hit matches the case's expected library, title and section; MRR uses its first matching rank. Counts and averages include filtered and unfiltered permission requests as separate pairs. No-answer counts reflect `insufficient` status and do not establish factual correctness. Routing errors or detected first-round or final permission leaks cause exit status 1; missing metadata and quality metrics do not. Inspect case-level results and generated answers before drawing conclusions.

## Multiformat ingestion and retrieval

This independent suite uploads 3 DOCX, 3 XLSX, 3 Chinese-text PNG images, and 6 similar Markdown distractors through the real HTTP APIs. It waits for local MinerU parsing, checks previews for known facts, publishes the files, and searches the resulting corpus. The fixtures are synthetic. The image test covers OCR of text, not diagrams or photographs.

Set `TEST_POSTGRES_URL` to a separate local database with schema creation permission, and configure local MinerU with Office and OCR models available. Generate the fixtures with Python 3, Swift, and AppKit on macOS. For vector and hybrid retrieval, configure `OPENROUTER_API_KEY` and `EMBEDDING_MODEL` and start a dedicated loopback Chroma instance (using a fresh data directory). Only synthetic fixture content and queries are sent to the embedding provider. The runner removes its PostgreSQL schema and original-file directory on normal exit; Chroma's test collection is left in the dedicated Chroma directory.

```sh
npm run build:server
python3 eval/multiformat-fixtures.py output/multiformat/fixtures
# Run in a separate terminal:
.venv/bin/chroma run --host 127.0.0.1 --port 18765 --path output/multiformat/chroma
# Run after Chroma starts:
CHROMA_URL=http://127.0.0.1:18765 node --env-file=.env eval/multiformat.mjs --vector-interval-ms 2600
```

Use `--keyword-only` to skip embeddings and Chroma, `--fixtures` to change the input directory, and `--report` to change the JSON output path (default `output/multiformat/report.json`). Omit `--vector-interval-ms` to make sequential requests with no added pacing. Pacing affects request start times, not reported request latency. The runner does not retry degraded requests.

The [ground truth](multiformat-cases.json) contains 22 answerable queries (9 exact, 9 paraphrased, and 4 cross-format with two evidence groups each) and 4 unanswerable queries. An evidence group matches one chunk only if it comes from the expected document and contains every required content anchor. Recall@1/3/5 is the fraction of that query's evidence groups covered, averaged across answerable queries. Hit@5 checks for any match, while MRR@5 tracks the first matching rank. `fullyRecalledAt5` counts queries with every group covered. P50/P95 are nearest-rank HTTP latencies on the answerable queries in the same summary bucket.

The JSON records upload state, parsed previews, content checks, source ranks, embedding HTTP status counts, and retrieval health. Compare `positive` (non-degraded only) against `allResponses` (including fallback responses) and check the case denominators before comparing modes. Unanswerable queries separately report nonempty candidate results, not whether the answer generator would refuse. The default retrieval run does not call the generator. Exit status 1 indicates incomplete publication or indexing, a request error, or an unavailable retrieval mode; it does not enforce a relevance threshold.

### Same-candidate rerank A/B

With the isolated multiformat setup above, run:

```sh
CHROMA_URL=http://127.0.0.1:18765 RERANK_MODEL=cohere/rerank-v3.5 \
  node --env-file=.env eval/multiformat.mjs --rerank-ab --vector-interval-ms 3200 \
  --report output/multiformat/rerank-ab.json
```

This mode uses intent-weighted hybrid retrieval once per query. It measures evidence Recall@20 on the permission-filtered RRF pool and compares RRF's first five with the same pool reranked to five by OpenRouter. Both arms share the same first-stage latency; treatment adds reranking, including provider time. P95 is measured inside the server, not over the client HTTP request. Results report Recall@5, MRR@5, and P95 overall and by intent. Check how many requests actually applied reranking before interpreting a tie: fallback leaves the RRF order unchanged, and pools with fewer than two candidates skip reranking. Only the synthetic fixtures and their questions are sent to the model; reranking can incur provider charges.

### RAG Triad and Response Evaluation

Score a saved retrieval run for Precision, Recall and macro F1 at 1/3/5, plus MRR@5 and MAP@5. The scorer matches a relevant document only when a returned chunk contains all its annotated anchors. Precision uses `k` even if fewer results are returned. Compare all-response metrics on the same queries, and keep healthy-only metrics separate from degraded responses.

```sh
node eval/multiformat-ranking.mjs output/multiformat/report.json
CHROMA_URL=http://127.0.0.1:18765 node --env-file=.env eval/multiformat.mjs \
  --answer-strategy agent --answer-jobs 4 --report output/multiformat/report-agent.json
node eval/multiformat-overlap.mjs output/multiformat/report-agent.json
node eval/multiformat-judge.mjs output/multiformat/report-agent.json output/multiformat/agent-judgments.json
```

Answer runs call the real JSON answer endpoint instead of the search-only evaluation. They require `LLM_PROVIDER=codex` and (for `agent`) `AGENT_ENABLED=1`. They record returned context, answers, citations, and request traces. Each question is a fresh turn, without conversation persistence. A run can produce a report and exit 1 when a request fails, retrieval degrades, or generation is unavailable. Request latency includes retrieval and generation but excludes the waiting time before a worker starts a request. Parallel requests are not a controlled throughput benchmark.

For semantic review, compare responses with the [reference answers](multiformat-references.json) and split factual answers into atomic claims. For faithfulness, label each claim by whether the returned context supports it (including arithmetic directly implied by the context). Report supported/total claims and distinguish questions without any generated claims. For answer relevance, assign 1 for a direct, complete answer, 0.5 for a partial or needlessly indirect answer, and 0 for an absent or off-topic answer. Judge correctness independently against the reference. For negative cases, record whether the response appropriately refuses without an unsupported answer; a transport or model failure is not a refusal. The judge script aggregates these explicit annotations; it does not generate labels or use citation validity as a substitute for claim support.

The overlap script reports character-token ROUGE-1 and ROUGE-L recall, add-one-smoothed sentence BLEU-4, and a METEOR-inspired exact-token approximation without synonym or stem matching. These are diagnostics against a single Chinese reference per question, not semantic quality scores or standard corpus BLEU/METEOR scores.
