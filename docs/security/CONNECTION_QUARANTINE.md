---
title: "Connection Quarantine"
---

# Connection Quarantine

Security quarantine takes a relay origin and every connection that points at it out of
rotation, and keeps them out through ordinary recovery. It is an operator action: nothing
in this increment detects misuse or issues canary credentials, and there is no scheduler.
Use it when a relay is suspected of misusing credentials, then release it by hand after
the incident is resolved.

**Source of truth:** `src/app/api/providers/quarantine/route.ts`,
`src/lib/db/securityQuarantine.ts`, `open-sse/services/securityQuarantine.ts`
**Tests:** `tests/unit/db/security-quarantine.test.ts`,
`tests/unit/security-quarantine-activation.test.ts`,
`tests/unit/chatcore/security-quarantine-dispatch.test.ts`

## What a hold covers

A hold resolves the origin of the connection you name and locks that exact origin. Every
connection whose configured base URL (or node-derived URL) resolves to the same origin is
added to the incident and deactivated. The origin is a URL origin: scheme, hostname and
effective port, with paths ignored. Hostname case, IDNA and default ports fold; a terminal
dot, a DNS alias, a different port or a different scheme are different origins. A redirect
that leaves the origin is not followed or blocked by this feature.

Membership is sticky. A connection that was locked stays locked by ID even if its
spelling or URL changes later, and a new connection created at a locked origin is
refused by the same check.

## Operator commands

All calls go through the management API and require management authentication. The route
is always-protected: it stays closed on an instance that never enabled login, and an
inference key cannot call it.

Hold a connection and its origin siblings:

```bash
curl -X POST http://localhost:20128/api/providers/quarantine \
  -H "Authorization: Bearer $OMNIROUTE_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"connectionId":"<connection-id>","reason":"Relay suspected of credential misuse"}'
```

The response carries `origin`, `incidentId`, `created`, `auditId`, `addedConnectionIds` and
`memberCount`. Keep `origin` and `incidentId`: the unlock call needs both.

Read the current status of one connection:

```bash
curl "http://localhost:20128/api/providers/quarantine?connectionId=<connection-id>" \
  -H "Authorization: Bearer $OMNIROUTE_TOKEN"
```

The response is `{ "success": true, "status": <lock or null> }`. A missing
`connectionId` parameter answers 400; a connection with no persisted row answers 404.

Release an incident:

```bash
curl -X POST http://localhost:20128/api/providers/quarantine \
  -H "Authorization: Bearer $OMNIROUTE_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"action":"unlock","origin":"https://relay.example","incidentId":"<incident-id>","reason":"Relay repaired","reactivate":true}'
```

`reactivate` defaults to false: members stay inactive until an operator turns them back
on. With `reactivate: true`, each member is evaluated independently and reports one of
these outcomes:

| Outcome               | Meaning                                                                                    |
| --------------------- | ------------------------------------------------------------------------------------------ |
| `reactivated`         | The member was active at lock time, still points at the origin and is switched back on.    |
| `left_inactive`       | `reactivate` was false, or an operator had switched the connection off before the release. |
| `originally_inactive` | The connection was already inactive when the incident locked it.                           |
| `binding_changed`     | The connection's provider or origin changed since the lock; it is left as it is.           |
| `still_locked`        | Another outstanding incident still holds this connection.                                  |
| `missing`             | The connection row no longer exists.                                                       |

Unlocking one origin leaves other incidents alone. A stale `origin` or `incidentId`
answers 404 or 409 and changes nothing.

## Audit trail

A hold that creates or extends an incident, and every release, appends a row to
`security_quarantine_audit` (and one `security_quarantine_audit_members` row per affected
connection) inside the same transaction as the state change, so a failed audit write rolls
the action back. Repeating a hold that adds no new member is a no-op and writes no audit
row; its response carries `auditId: null`. The same
action is also recorded in the compliance log, which is readable through the management
API:

```bash
curl "http://localhost:20128/api/compliance/audit-log?action=provider.credentials.quarantined" \
  -H "Authorization: Bearer $OMNIROUTE_TOKEN"
curl "http://localhost:20128/api/compliance/audit-log?action=provider.credentials.released" \
  -H "Authorization: Bearer $OMNIROUTE_TOKEN"
```

The compliance log pages with `limit` and `offset` (default 50, maximum 500) and returns
the total in the `x-total-count` header. The domain tables are the full record: query
`security_quarantine_audit` by `origin` and `security_quarantine_audit_members` by
`audit_id` when you need the per-member outcomes of an old incident. The actor recorded
is the authenticated subject, never the credential that authenticated the call.

## What holds and releases do not touch

- Ordinary recovery: resetting a circuit breaker, the resilience Reset All action,
  breaker success/failure accounting, connection deletion and a restart do not release a
  lock. A locked connection is stored inactive, so it is not selected for new requests;
  the lock itself creates no circuit-breaker row and does not alter the breaker state.
- Editing a locked connection's metadata or credentials is allowed; the merged write is
  clamped back to inactive.
- The final admission check runs immediately before the executor sends, again on a
  stream reopen and on a credential-refresh retry. A request that was already queued when
  the lock was committed is refused before it leaves the process, and the refusal is a
  fixed 503 that does not cool the account, rotate to a sibling or trip the provider
  breaker.
- Identity contract: the check expects every named connection id to have a
  `provider_connections` row, which is where chat dispatch selects it from. The only ids
  without a row are the synthetic anonymous forms (`noauth` and `env:*`); they skip the
  row lookup but a sticky lock still refuses them. A named id whose row is missing (for
  example deleted between selection and dispatch) is refused with the same 503 and cause
  `target_missing` rather than allowed through.

## Limits

- Only the three chat dispatch sites are covered. Executor-internal retries, media,
  search and file handlers, browser and CLI transports, and validators are not
  comprehensively covered. Do not treat a hold as total channel isolation.
- Native provider traffic without a configured relay base URL is unchanged.
- Origin matching is exact; DNS equivalence and redirects are outside this check.
- The ledger lives in the application database. A privileged restore, import or database
  replacement can restore an older or empty ledger, and no counter stored in the same
  file can prove rollback resistance. Before such maintenance, stop traffic to the
  affected origins, keep the current quarantine list and audit (the commands above) in an
  approved private location, and after restoring compare that list with the live status
  of each member, re-holding any origin that is no longer locked before resuming traffic.
