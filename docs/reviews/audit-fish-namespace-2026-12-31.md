# Independent audit: multiple Fish identities and external workspace isolation

Base: `17546e0` (FM-01…FM-11). Scope of this round: AUD-01, AUD-03, AUD-04 and
the owner-confirmed clarification of the external workspace boundary.

## Contract and data boundary

- Multiple compatible Fish consumers are supported. Namespace identity is the
  pair `(descriptor.id, descriptor.ownerId)` from the registered Fish descriptor,
  not the model's arguments, cwd, display name, or a working-mode flag.
- A different Fish plugin/instance must use a stable, distinct descriptor ID
  in the existing `dsh-fish:<instance>` contract. Distinct owners using one
  descriptor ID also receive different databases. Reconnection keeps the same
  identity; presenting a different identity requires registering a new handle.
- The host only binds and uses a consumer's authoritative owner:desk sessions.
  Work mode/properties within the Fish's own authenticated session are allowed.
  An external DSH workspace session, group, private room, ambiguous session ID
  across Fish consumers, conflicting per-message channel or untrusted raw
  message origin is denied. No workspace root, disk, files, tasks or history
  are enumerated or imported by this provider. Its own data path and injected
  host callbacks are operator-controlled.
- Fish 1.3.5 normalizes ingest messages after its own provenance and privacy
  filtering, with no original source field. Such messages remain accepted via
  the trusted Fish session/contract. A compatible plugin that fabricates
  session ownership or relabels work-disk data as authentic Fish input cannot
  be distinguished by this ABI; trusted registration/provenance at the host
  boundary remains mandatory. This is interface isolation, not an OS sandbox
  or a defense against malicious same-process plugins.

## Storage and deployment

Each consumer has its own full service graph and SQLite database, including
canonical records, FTS, DNM, sensitive cards, idempotency, metrics, transfer
journal, maintenance and backup directory. The existing primary database
path is kept, with an immutable identity binding in a non-canonical SQLite
table (not included in transfers or removed by canonical deletion). Additional
consumers use sibling `<database filename>.namespaces/<sha256>.sqlite` files.
In-memory repositories remain in-memory. Session collisions do not select a
first consumer. Multiple distinct owners no longer share canonical tables.

For an existing unbound **non-empty** production DB, automatic adoption fails
closed. Back up the original DB, verify its original Fish identity from the
trusted Fish descriptor/seed, then configure the harness explicitly, e.g.:

```json
{
  "legacyIdentity": {
    "id": "dsh-fish:<verified-instance>",
    "ownerId": "<verified-original-owner>"
  }
}
```

Do not set this to a newly-created or unrelated Fish. Existing unbound mixed
owner data requires a deliberate offline separation/review before adoption;
this change does not attempt to guess which owner owns an old untagged record.
After the database is bound, the option is not needed on subsequent restarts.
An explicitly passed custom Repository is trusted by the programmatic API;
set `namespaceStrictLegacy: true` when its prior identity is not established.

Automatic injection additionally requires the correct Fish root's audience
verdict and prefetch flag, verified again after asynchronous projection.
Missing, invalid or unreadable privacy events fail closed. The native default
root must have a matching seed. For multiple Fish roots, configure explicit
mapping (or a trusted `hostPolicyForConsumer(identity)` function):

```json
{
  "fishRoots": [
    { "id": "dsh-fish:fish-a", "ownerId": "owner-a", "root": "/verified/fish-a" },
    { "id": "dsh-fish:fish-b", "ownerId": "owner-b", "root": "/verified/fish-b" }
  ]
}
```

A Fish without a verified audience adapter may still use its own gated
library, but automatic host injection is disabled. Custom store-bound service
injections are not reused in additional namespaces; trusted transport/policy
callbacks must themselves respect the descriptor identity.

## Tests and remaining work

Seven new executable regression tests:
- Separate owners, same owner/different Fish, identical event/session IDs,
  recall/read/control and export isolation.
- Persistent namespace registration order after restart.
- Explicit legacy identity adoption and rejection of wrong owner rebinding.
- External workspace session and mixed-source batch rejection while preserving
  Fish-owned work context and stock normalized ingest.
- Audience race rejection after a delayed projection.
- Host routing rejects ambiguous or outside sessions before calling Fish.
- Real Fish 1.3.5 shared/audience logic fails closed on read/corruption and
  mismatched identity.

The broader long-term event semantics (AUD-02), metadata privacy (AUD-05),
settings artifact (AUD-06), rollback retention (AUD-07), and portable build/CI
(AUD-08) are not covered by this focused update. They require a separate
review so the existing event synchronization and public ABI are not silently
changed. The final projection check may conservatively retain a transient
"shown" guard for a projection blocked after recall; it does not inject that
text or create a durable memory, and prevents incorrectly crediting self recall.
