# RAG monitoring runbook

## Local setup

1. Provision a random, single-line token (for example, `openssl rand -hex 32`) in a secret file outside the repository. Make it readable only by the backend and Prometheus service accounts. Set `METRICS_TOKEN` to the file's **contents** in the backend process environment, then restart the backend. For a local foreground run from the repository root:

   ```sh
   TOKEN_FILE=/etc/prometheus/secrets/agentic-rag-metrics.token
   METRICS_TOKEN="$(cat "$TOKEN_FILE")" npm start
   ```

2. Use [prometheus.example.yml](prometheus.example.yml) with [alerts.yml](alerts.yml) alongside it. Adjust the secret file path and port for your deployment. Keep the scrape job name `agentic-rag` (the rules and panels select it). Run Prometheus in the same network namespace as the backend so `127.0.0.1` reaches it. From the repository root:

   ```sh
   promtool check config docs/monitoring/prometheus.example.yml
   prometheus --config.file=docs/monitoring/prometheus.example.yml \
     --web.listen-address=127.0.0.1:9090 --storage.tsdb.path=/path/to/private/prometheus-data
   ```

3. Check [Targets](http://127.0.0.1:9090/targets) for `UP` and [Alerts](http://127.0.0.1:9090/alerts) for rule state. Rules do not send notifications on their own; configure an internal Alertmanager receiver to do that. Rule checks without a running service:

   ```sh
   promtool check rules docs/monitoring/alerts.yml
   promtool test rules docs/monitoring/alerts.test.yml
   ```

The app web/API listener defaults to `127.0.0.1:8788` (`PORT` changes the port). Use a loopback `Host`; other hostnames are rejected. Do not forward `/metrics`, the Prometheus UI, or Alertmanager through a public proxy. Do not put the token in URLs, checked-in YAML, or shell history. To rotate it, update the secret file and backend environment together, restart the backend, and confirm the target recovers.

| `GET /metrics` on the local backend | Expected |
| --- | --- |
| `METRICS_TOKEN` unset or empty | `404`: no usable metrics route |
| Token configured, missing or wrong `Authorization: Bearer …` | `401` with `WWW-Authenticate: Bearer` |
| Token configured, matching bearer token | `200`, Prometheus text format |

Local smoke check (in a separate shell, using the same secret); the token is fed to curl on stdin, not in its arguments:

```sh
TOKEN_FILE=/etc/prometheus/secrets/agentic-rag-metrics.token
METRICS_URL=http://127.0.0.1:8788/metrics
curl -sS -o /dev/null -w '%{http_code}\n' "$METRICS_URL"
printf 'header = "Authorization: Bearer %s"\n' "$(cat "$TOKEN_FILE")" |
  curl -fsS --config - "$METRICS_URL"
```

Use the Prometheus [configuration reference](https://prometheus.io/docs/prometheus/latest/configuration/configuration/) for scrape credentials and private deployments.

## Triage and initial thresholds

| Alert | Starting threshold and response |
| --- | --- |
| `RagModelTimeoutRateHigh` | Over **5%** timeouts in **15m**, at least **20** non-cancelled completions per instance and model stage; condition holds **2m**. In logs, look for `reason=timeout` and slow `model_decide` or `model_generate` calls. Check Codex availability and CLI latency under the backend service account. |
| `RagModelFailureRateHigh` | Over **10%** failures, same window, floor and hold. Includes timeouts, so both model alerts can fire together. Check `reason` for `timeout`, `unavailable`, `invalid_output` or other errors. Verify the provider/CLI configuration and inspect a sanitized failing run. |
| `RagIndexQueueStalled` | An enabled worker has a positive backlog now and throughout the sampled **10m** window, with no successful batch in that time. This includes workers that have never succeeded. Check the backlog and recent `index.batch` logs by `worker`. For `ingestion`, check the database, parser and document status; `pending`/`awaiting_parser` is not completion. For `vector`, check Chroma, embedding access and the batch failure reason. Confirm successful batches resume and backlog age falls. |
| `RagMetricsScrapeDown` | The configured target has failed scrapes for **2m**. Read the target's last error: `404` suggests the token is unset or the path is wrong, `401` a credential mismatch, and connection refused a stopped process or wrong port/network namespace. |

These are starting thresholds, not SLOs. After a representative traffic and indexing cycle, tune both model percentages, the 20-completion floor and the 15m window for your traffic. Tune the 10m queue window (including `offset` and the `600`-second timestamp comparison) above legitimate large batch or parser wait times. A quiet system can suppress rate alerts; investigate individual failures in logs. A stalled queue alert uses sampled backlog, not proof of continuous state between scrapes, and does not detect failed documents that have already left the queue. Inspect failed batches separately. Sparse series may not exist before their first observation; Prometheus needs successive scrapes to measure counter increases.

## Correlate JSON logs with a request

The runtime writes structured `answer.*` and `index.batch` JSON lines to stdout. For a failed answer, take `X-Request-Id` from the HTTP response, or `requestId` from the SSE `ready` event, then filter captured logs:

```sh
jq -R --arg id '<request-id>' 'fromjson? | select(.requestId == $id)' /path/to/backend.log
jq -R 'fromjson? | select(.event == "index.batch" and .worker == "vector")' /path/to/backend.log
```

Follow `answer.request`, `answer.stage`, `answer.retrieval` and `answer.complete`. Stage events record `stage`, `attempt`, `outcome`, `durationSeconds` and `reason` when present. When retrieval degrades, compare `requestedMode` with `actualMode`. Index batches use a separate `batchRunId` and report worker, outcome, duration, items and reason when present. Request and batch IDs are log fields, not metric labels. The structured events don't include question or answer text, document excerpts, or credentials. Keep log access restricted.

## Grafana panels

Use Prometheus as the data source and time series panels with the following queries. Display missing observations as no data, especially on fresh or idle instances.

**Answer p95 latency (seconds), by transport and strategy**

```promql
histogram_quantile(0.95, sum by (le, instance, transport, strategy) (
  rate(rag_answer_duration_seconds_bucket{job="agentic-rag"}[5m])
))
```

**SSE first progress p95 (seconds), not first token latency**

```promql
histogram_quantile(0.95, sum by (le, instance, strategy) (
  rate(rag_answer_first_progress_seconds_bucket{job="agentic-rag"}[5m])
))
```

**Answer outcomes and model errors (events/minute, separate queries)**

```promql
60 * sum by (instance, transport, strategy, outcome) (
  rate(rag_answer_requests_total{job="agentic-rag"}[5m])
)
```

```promql
60 * sum by (instance, stage, reason) (
  rate(rag_answer_stage_errors_total{job="agentic-rag",stage=~"model_decide|model_generate",reason!="cancelled"}[5m])
)
```

**Hybrid retrieval degradations and failed index batches (events/minute, separate queries)**

```promql
60 * sum by (instance) (rate(rag_retrieval_total{job="agentic-rag",mode="hybrid",outcome="degraded"}[5m]))
```

```promql
60 * rate(rag_index_batches_total{job="agentic-rag",outcome="failed"}[5m])
```

**Index backlog count and oldest pending age (seconds, separate queries)**

```promql
rag_index_backlog{job="agentic-rag"}
```

```promql
clamp_min(time() - (rag_index_oldest_pending_timestamp_seconds{job="agentic-rag"} > 0), 0)
```
