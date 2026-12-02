# Curl proxy attribution: logs, metrics and doubled version prefixes

Date: 2026-12-02. Source: GitHub issue #203, items 2, 3 and 4.

## What was missing

- The `/c/<integration>/*` request log lines (`incoming request`, `request completed`) carried method, url, hostname and address but no user, so an operator could not tell who a proxied call belonged to without joining against the audit table. The `tool executed` lines already carry `user_id`, `user_email`, `user_agent`, `auth_method` and `client_name`.
- `workbench_http_requests_total` had one `route` value for every proxied call (`/c/:integration/*`), so traffic per integration could not be graphed.
- Callers that repeat the API version the proxy already adds (for example `2.0/repositories/...` against a Bitbucket base URL ending in `/2.0`) got an opaque upstream 404 for `/2.0/2.0/...`.

## What changed

- After the curl token verifies, the proxy binds the same fields `tool executed` uses (`requestLogFields`, plus `user_id` and `integration`) onto the request and reply loggers. Fastify writes `request completed` through `reply.log`, which is a separate reference from `request.log`, so both are replaced. Failed authentication has no user and logs without one.
- The metric gains an `integration` label on both the counter and the duration histogram. It is the empty string on every route except `/c/:integration/*`, because Prometheus needs the same label set on every observation.
- A tail whose first segment equals the base URL's last path segment, when that segment looks like a version (`v?\d+(\.\d+)*`), answers 400 with `The proxy already adds /<segment> for this integration; remove it from the path` and is audited as a failed 400. The same segment deeper in the path is untouched.

## Why the integration label is bounded

The integration name is a path segment the caller controls. Using it raw would let any authenticated caller (or an unauthenticated one, since the metric is recorded for 401 and 403 responses too) create a new time series per request, which grows Prometheus memory without limit. The label is therefore the name only when `registry.getIntegration` knows it, and the literal `unknown` otherwise. The number of series is bounded by the number of registered integrations plus one.

## Why the query is never logged

The proxy forwards the caller's query string upstream untouched, and it can hold search terms, filters or tokens. The audit row already records only the path. The request serializer in `telemetry/logger.ts` now strips the query from any `/c/` url, which covers both Fastify lines. The proxy token travels as a Bearer header; `req.headers.authorization` is redacted by the logger and no new line logs headers.
