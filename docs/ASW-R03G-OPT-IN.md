# R03-G optional association review (v0.2.2-test.1 prerelease)

The R03-G association path is available only by trusted host configuration. It
is an optional experiment for a Fish's own read-only thought episode, not a
default recall change and not a factual confidence model. The final R04 learned
calibration did not achieve the agreed positive recall target and is not shipped.

## Enable or roll back

Use the existing provider options (local trusted host):

```js
{
  subjectiveEncoding: true,
  shortTermMemory: true,
  metamemory: {
    enabled: true,
    modelDir: "/absolute/path/to/pinned-e5",
    associationPolicy: "r03g"
  }
}
```

The default policy is `legacy`. Remove `associationPolicy` or set it to
`legacy` to return to the prior ranker; disable `metamemory.enabled` to disable
the optional thought port entirely. No database schema migrations, persistent
personality changes, or automatic background recall are introduced.

Only relaxed association uses R03-G. Strict association and factual recall use
the prior worker, existing evidence tiers, and context gates unchanged. The
experimental ranker can return at most two tentative candidates from the
trusted host's already approved list (maximum 32). This setting must never be
accepted from model output, a user query, or a workspace file. No direct work
disk, foreign namespace, remote service, or model download is used. The
provider must recheck the approved records, seed and authorization during the
thought episode, and the returned items are association-only, not facts or
permission to remember them. The existing dynamic-window grounded single-ID
case does not expand to two candidates.

## Validation and limitations

Integrated on the GitHub v0.2.1 source snapshot `eba329d01ca53af1d3af607a2af6e40dced3d52c`. The final isolated Linux regression on Node 24.24.0 and the official Fish 1.4.7 contract passed 911/911, with zero failures or skips. The fixed local E5 synthetic provider/adapter smoke passed 7/7. No real Fish profile or production memory was used; these are not recall accuracy results. The earlier 1.3.5 run was 910/910. The synthetic subprocess test copies its fixture to a private temporary directory, so ZIP downloads do not rely on executable mode bits.

Synthetic evaluation and private offline replay were isolated from the
production database. A fresh 48-case synthetic test yielded R03-G 15/24 first
positive matches and 17/24 negative rejections; the learned R04 variant got
15/24 and 23/24, but did not meet the positive quality goal. R04 also regressed
on repeated private real data, so R03-G is retained. This is not a claim of 90%
overall accuracy. The real host's preapproved shortlist matters: full-pool
offline comparisons are not a production guarantee. In a deterministic offline
32-candidate RRF shortlist simulation on the 5 real positive cases, only two
contained the expected item and each policy ranked it first once. This is a
coverage diagnostic, not a measurement of the live host approval process.
The Fish's actual
subjective selection and trust experience still need live host acceptance.
Do not enable globally or widen the approved candidate scope to make up for
a missed recall.

Run the release tests on Node 24 and the fixed local model smoke script:

```sh
node --test test/metamemory-association-v2.test.mjs test/metamemory-host.test.mjs
npm run test:isolated
node scripts/metamemory-association-v2-live.mjs /absolute/path/to/pinned-e5
```

The live script uses synthetic, in-memory provider fixtures; it does not
access a user's existing memory library. Install the local pinned Python
requirements only through the trusted host setup. Revert the integration
commit to remove the optional feature completely.
