# The audit log through Kafka: publish, then a consumer writes the database

**Date:** 2026-12-10

Supersedes the Kafka part of
[2026-11-04 audit kafka copy](2026-11-04-audit-kafka-copy-and-curl-audit.md).

## Before

Every tool call awaited an INSERT into `audit_log` (two with a captured
payload). Kafka was a copy on the side: an in-memory queue drained by one
background producer, bounded, lost on a crash, dropped when full.

## Now

With `kafka` in `AUDIT_LOG_DEST` the server publishes the event and waits for
the broker's acknowledgement (`acks=all`). A consumer reads the topic and
writes the database. The consumer runs in the worker process, or in the server
with `AUDIT_CONSUMER_MODE=inline`. Without `kafka` nothing changes: the insert
is inline as before.

Measured against a local single-node broker: publish p50 1.4 ms per event,
50 events stored once each with their payloads by a separate worker.

## Awaiting the broker needs a deadline and a way out

Awaiting the ack is what makes Kafka the record and not a best-effort copy: no
queue in memory, nothing to lose on exit. It also puts the broker on the tool
call's path, so:

- The wait is capped (`AUDIT_LOG_KAFKA_PUBLISH_TIMEOUT_MS`, 2 s).
- On a timeout or an error the event is inserted into the database directly.
  If that fails too, the whole event is printed to stdout as JSON
  (`audit_unstored: true`), which can be replayed from the log.
- After a failure the broker is skipped for 10 s. Without that, an outage
  makes every tool call wait out the timeout. Measured with the broker
  stopped: the first event took about 300 ms to fail over, the next ones under
  5 ms.

A tool call never fails because of its audit event.

## The fallback makes duplicates certain, so the row has to be idempotent

A publish that times out may still have been written by the broker. Then the
fallback row and the consumer's row are the same event. Add at-least-once
delivery on the consumer side and a duplicate is a normal case, not an edge.

Every event gets an `event_id` (a UUID, set by the logger for every
destination) and `audit_log.event_id` has a unique index. All three writers
(inline, fallback, consumer) use one function, `insertAuditEvent`
(`src/audit/store.ts`), with `ON CONFLICT (event_id) DO NOTHING RETURNING id`;
no id back means duplicate, and the payload row is skipped too. Old rows have a
NULL `event_id`, and NULLs never conflict. Verified live by resetting the
consumer group to the start of the topic: 75 rows before, 75 after.

The old copy's ids (`<prefix>-<seq>`, per process) were only unique while the
process lived, and were added after the database write, so the row never
carried them.

## Old messages on the topic must not be stored

Earlier versions inserted the row themselves and then published a copy. A
consumer that stores everything it reads would duplicate all of it: the
retained history when it first starts, and every event from an old pod during a
rolling deploy. The publisher marks its messages `"persist": true` and the
consumer stores only those. That also makes `fromBeginning: true` safe for a
new group, which matters: events published before the first consumer started
would otherwise be skipped.

## Consumer details that are easy to get wrong

- **Commit after the database, not before.** `eachBatchAutoResolve: false`;
  an offset is resolved only after its chunk's transaction committed. A crash
  replays, and the unique index absorbs it.
- **One bad row must not block a partition.** A chunk is one transaction. If
  it fails with a data error (SQLSTATE class 22 or 23), the chunk is retried
  row by row and only the bad row is dropped. Any other error (the database is
  down) is rethrown so the offsets stay uncommitted.
- **A broker that is down at boot must not stop the worker.** The consumer is
  started in a retry loop with a fresh client per attempt. Its `stop()` had a
  race worth recording: called while an attempt was still failing, there was
  no wait to cut short yet, and the loop then slept its full backoff. The loop
  now checks for a stop before it sleeps.
- **A consumer that did not leave the group delays the next one.** After the
  broker was restarted under a running consumer, stopping the worker left a
  member the coordinator kept until its session timed out (30 s), and the next
  worker stored nothing until then. A clean stop leaves at once.

## What changes for an operator

- Activity lags by the consumer, normally well under a second. With no
  consumer running it shows nothing new, and the events wait in the topic.
- The admin Instance card says when the audit log is written by the consumer.
- `workbench_audit_kafka_dropped_total` and
  `workbench_audit_kafka_queue_depth` are gone with the queue. New:
  `workbench_audit_kafka_fallback_total{to}`,
  `workbench_audit_consumer_events_total{result}`,
  `workbench_audit_consumer_lag{partition}`.
- `AUDIT_LOG_KAFKA_QUEUE_MAX` is no longer read.

kafkajs 2.2.4 prints a `TimeoutNegativeWarning` on recent Node versions when it
connects. It is noise from its request-timeout arithmetic and does not affect
delivery.
