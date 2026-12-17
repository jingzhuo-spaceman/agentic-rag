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
