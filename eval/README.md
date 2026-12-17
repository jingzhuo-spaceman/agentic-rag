# Search and answer evaluation

Run against the local app initialized with `npm run seed:demo`.

```sh
node eval/run.mjs --base http://127.0.0.1:8788 > eval-report.json
node eval/run.mjs --base http://127.0.0.1:8788 --suite acceptance --answers > eval-answers.json
node eval/run.mjs --base http://127.0.0.1:8788 --suite dev --ab > eval-agent.json
node --test eval/*.test.mjs
```

`--suite` accepts `dev`, `acceptance`, or `all` (default). The runner logs in as `engineer` for answerable and no-answer cases and as `member` for permission cases. Override demo passwords with `ENGINEER_PASSWORD` and `MEMBER_PASSWORD`. The target must have the latest demo documents published and their normal permissions intact. Login creates sessions on the target.

The 10 development cases and 30 acceptance cases (20 answerable, five no-answer, five permissions) use the [synthetic demo documents](../backend/fixtures/demo-documents.ts). Expected titles and sections identify supporting evidence. Review generated text separately for correctness. Permission cases use the general-only member with and without an engineering library filter. The report flags returned engineering sources or expected restricted titles.

Each search requests keyword, vector and hybrid separately. `available` means the response reports the requested `retrieval.mode` and `degraded: false`; `degraded` means a different reported mode or `degraded: true`; missing or malformed metadata is `unknown`. This is server-reported availability, not independent proof of how retrieval was implemented. Availability counts cover the primary search for each case; unfiltered permission search metadata is reported per case. The evidence denominator includes successful answerable requests even when degraded or unknown; inspect each case and availability before comparing modes. HTTP or malformed-source errors are recorded per case. Exit status 1 signals a request error, detected permission leak, login failure, or invalid arguments; it does not certify retrieval quality, no-answer correctness, or answer quality.

`--answers` sends each question to `/api/answers` using its case's account and records the response and literal term checks. `--ab` compares baseline and Agent answers, including citations and elapsed time. For `--ab`, start the app with `LLM_PROVIDER=codex` and `AGENT_ENABLED=1`. The Codex CLI cost field is `null`. Review answer output and citations for correctness, unsupported claims, permissions, and appropriate refusal against the published corpus.

Missing metadata is marked unknown. Transport and schema failures are reported separately. Use representative evaluation data and authorized users for manual acceptance.
