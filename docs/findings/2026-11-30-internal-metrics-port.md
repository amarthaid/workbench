# Internal metrics port

After the pentest fix that closed `/metrics` (unauthenticated, it listed the full
route table and per-integration tool counters), a scraper that cannot send an
`Authorization` header, such as Prometheus annotation discovery, got a 404.

A "private IPs only" check on the main port was rejected. `/metrics` shares port
3000 with the public app, and public traffic arrives through an ingress or gateway
pod that has a private cluster IP. Unless `TRUST_PROXY` is configured exactly
right, `request.ip` is that pod for every caller, so a private-range allowlist
would let the whole internet through. Reachability is a better control than an
address test.

`METRICS_PORT` starts a second Fastify instance (`buildMetricsApp`) that serves
only `GET /metrics`, with no credential, on its own port. The access control is
that nothing routes to the port: not the Service, the ingress or the gateway. Every
other path is a bare 404. The main port keeps its rule (404 unless `METRICS_TOKEN`
matches). A bad port, or one equal to `PORT`, is logged and skipped so a typo
cannot stop the server. Under `CLUSTER_ENABLED` the workers share the port, so a
scrape reaches one worker, the same as on the main port; per-process counters are
not aggregated.

Operator note: scrape the pod IP on `METRICS_PORT` (set `prometheus.io/port`), and
if a NetworkPolicy exists, allow the scraper to reach that port.
