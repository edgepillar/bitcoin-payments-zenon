# Draft 0.5.1 discovery and offline evidence

Independent research by **edgepillar**. Lightning settles the BTC invoice. The service is one provider-owned QSR fusion that supplies Plasma capacity for the buyer's wallet to publish the already-intended receive. The buyer signs with their own wallet. The proposed benefit is avoiding a separate QSR acquisition when the buyer's existing routes cannot complete that receive within its deadline. The operator controls delivery, cancellation and compensation. The 12-QSR, 500-sat card fixes terms for discovery interviews.

Start with the [fixed 12-QSR, 500-sat offer](draft-0.5-discovery-offer.md), [interview protocol](draft-0.5-discovery-interview-guide.md) and [evidence and measurement plan](draft-0.5-discovery-appendix.md). The [architecture](../docs/architecture.md), [experiment plan](../docs/experiment-plan.md) and [source register](../evidence/sources.md) provide the preceding study baseline. The experiment tests one use case within Spiral's broader Bitcoin adoption question. It compares the same intended receive and deadline with free sponsorship, existing native resources and device proof of work available. Track Lightning settlement, verified fusion, confirmed wallet credit and voluntary funding reports separately. [Spiral's pinned report](https://github.com/spiralxyz/bitcoin-payments/blob/5320295278e7ce3b5e1cb2d196def7a0fde3d729/README.md)

## Checkout boundaries

| Step | Requirement |
| --- | --- |
| Quote and payment | Reserve the exact lot in an atomic payable quote. Check invoice hash, issuer, network and quoted invoice value. Reject underpayment. Deliver an on-time payment of up to twice the price, which [BOLT 4](https://github.com/lightning/bolts/blob/c278aa94a61d63c8b8bda796eac63d1b2c73c8b7/04-onion-routing.md#L378-L379) lets a payer send, and record the excess as a liability once the delivery is verified. A larger payment, or any payment first observed at or after expiry, becomes a liability for the full observed amount without authorizing delivery. |
| Fuse and delivery | Check the provider's own execution capacity and account frontier. Store the original publication identity and signed payload before sending. Delivery requires the successful contract result and matching owner entry, beneficiary, amount and cancellation floor. |
| CancelFuse and recovery | Keep the commitment through cancellation eligibility and the linked refund and receive. Release inventory only with verified spendability and a matching authorized account frontier. Hold the original intent through ambiguous results. |
| Compensation | Bind each eligible refund to the original payment liability, approved claimant and one payout destination. Keep uncertainty outstanding until the original payout is observed. A missed delivery deadline creates a liability for the full payment, even while a Fuse may still be delivered. The approval must name that Fuse. |

For new settlements the journal keeps the payment timestamp, local observation timestamp and observed amount. The LND adapter tolerates one second of clock skew in either direction. A settlement reported before the order's creation within that tolerance is recorded at the creation time. Quote expiry uses the first valid local observation. The delivery deadline is the earlier of two minutes after that observation and the caller-supplied task deadline when present. The fixed receive offer requires the caller to supply the ten-minute task deadline. The first verified observation on the journal clock decides whether a delivery met that deadline.

`minDeliveryMs` defaults to 0 and can be set up to the two-minute delivery window. It closes payment that long before the task deadline, so a paid order keeps time for its Fuse. The operator must measure a suitable value.

### Claims, lots and the provider account

The journal tracks three things separately, so an open question about one does not block the others.

| Record | Opens when | Closes when |
| --- | --- | --- |
| Customer claim | The payment is late or above twice the price, an overpaid order is delivered, or the delivery deadline passes without a verified delivery. With shortfall compensation enabled, also when the delivered Fuse becomes cancellable before the quoted height. | The original payout is confirmed. |
| Committed lot | An accepted payment creates a job. | The deadline passes and no Fuse can have been signed, or the original QSR return is verified as spendable. |
| Provider account hold | A Fuse or CancelFuse intent is created. | The Fuse is confirmed or times out without ever being cleared for signing. A cancellation holds the account until its return is spendable. |

A claim that is still open does not delay reclaim, and a committed lot does not delay a refund. `readReconciliation()` reports the open claim as `stage` and the lot behind it as `lotStage`.

`maxFusionPrice` defaults to `null`. A configured safe integer of at least 1,000 requires current priced evidence for new quotes and new Fuse intents. An unavailable price holds admission. The guarded provider profile checks the ceiling again before granting the first Fuse signing authority. If the price rises after intent creation, the original identity and inventory hold remain until the delivery deadline. Provider budget and frontier checks still apply to recovery above that ceiling.

The guarded provider profile records each grant of signing authority and refuses the first Fuse grant from the delivery deadline on. An intent that never received a grant, because the price rose or the account frontier moved, releases its lot and the provider account when it times out. After a grant both stay held, even if no signed payload was stored, and the original bytes can still be published after the deadline. If the process stops between the publication grant and the broadcast, the same bytes can be granted again while the observed account frontier has not moved. Once it moves, the journal grants nothing further and the original operation must be reconciled. Other policies do not record the grant, so a timeout never releases their unresolved Fuse.

`snapshot()` and `readReconciliation()` count expired but unswept unpaid reservations against available inventory. `expireQuote()` or a successful quote sweep releases them. Schema v12 was the ordinary fixture and v13 added provider Plasma accounting for databases created with that policy. Reopening upgrades v12 to v14 and v13 to v15 while retaining the original policy and records. Earlier ordinary versions migrate through the existing additions to v14. A historical settlement keeps its quoted amount for reconciliation. Its missing first-observation time cannot establish an automatic delivery timeout.

### Open design limits

These behaviors are known. Each needs a decision before a funded trial.

- A settlement outside the one-second skew tolerance is reported with the reason `settlement-time` and records no liability. The invoice is paid, so an operator must reconcile it. The journal does not refund it by itself, because an invoice settled before its order existed may belong to something else.
- Quotes need no payment or proof of control. An unpaid quote can fill a reservation slot, or block the same beneficiary's quote for the same incoming send, until it expires. A gateway must limit quote requests.
- An excess of any size stays an open claim, even when it is too small to pay out.
- Lateness follows the first verified observation. An observer outage can make a Fuse that landed on time refundable.
- A Fuse that was cleared for signing and then lost its account frontier or its signed bytes keeps its lot and the provider account held. The customer's claim is recorded, but the journal has no operation for the operator's resolution.

## Reproduce the two fixtures

The Go tests use in-process mock state and deterministic fixture accounts. The retained run used Go 1.27.2 on macOS arm64, Clang, a local SDK, existing offline module inputs and a source overlay bound to the pinned Git tree. For an independent check, use an isolated checkout at [go-zenon e89f91f](https://github.com/zenon-network/go-zenon/tree/e89f91f68b922a65370b7ffd9cfe860045a99b29) with the same toolchain profile. Copy the four included Go test files into a fresh vm/embedded/checkoutfixture package. Confine temporary files and the writable build cache to the chosen workspace and deny network access.

From the root of that checkout, set CHECKOUT_VERIFY to the absolute path of the included verify.py and use a shell with pipefail. The pipeline checks the passing test and package records and compares the normalized output with the supplied SQLite replay input.

    set -o pipefail
    GOENV=off GOFLAGS= GOWORK=off GOTOOLCHAIN=local CGO_ENABLED=1 \
      GOPROXY=off GOSUMDB=off GOVCS='*:off' GOAUTH=off \
      go test -json -count=1 -p=2 -mod=readonly -vet=off -buildvcs=false -trimpath \
      -ldflags='-s -w' -timeout=300s -run '^TestCheckoutProviderNativePlasma$' ./vm/embedded/checkoutfixture \
      | python3 -B "$CHECKOUT_VERIFY" --check-go-output

The linked replay uses the supplied [normalized Go transcript](fixtures/provider-vm.json), a 5-sat fixture invoice and a simulated publisher. The recorded Node v26.5.0 capture used its original dependency pins. Use Node.js 22.23.5 to run the current packaged replay. In an owned writable directory, supply provider-vm.json and the two empty regular files provider-vm-replay.sqlite and provider-vm-replay.sqlite-journal. Run from the supplement directory with network access denied. Node 22 emits an experimental notice for the built-in SQLite module.

    SPV_TASK_SCRATCH="$CHECKOUT_REPLAY_DIRECTORY" node --test --test-reporter=tap qsr-checkout-native/qsr-provider-vm-replay.test.mjs

## Packaged test coverage

| Check | Scope |
| --- | --- |
| Discovery intake | Four cases, including the CLI stderr check, run with Node 22's SQLite module disabled. |
| Exposure | Five cases with SQLite disabled cover verified duration, unresolved lower bounds, journal release, invalid traces and CLI refusal. |
| LND timing | Two cases cover the creation second, a stale second, exact millisecond validation, SQLite reopen and first observation at expiry. |
| Lightning checkout accounting | Twelve cases cover invoice constraints, overpayment within and beyond the BOLT 4 bound, payment windows, expiry, timeout, claims beside unresolved or late work, clock skew in both directions, compensation identities and historical SQLite upgrade. |
| Zenon Plasma controls | Eight cases cover price ceilings and recovery, timeout of a Fuse that never received signing authority, retained holds and repeatable publication once it did, holds when it is not recorded, priced task checks, settled invoice replay after a delivery shortfall, buyer receive and reconciliation, and provider schema upgrade. |
| Journal guards | Five cases cover quote admission, single-use signing grants and payloads, reclaim eligibility, return identity reuse and observer agreement. |
| Random journal histories | Five cases run 16 seeded histories that interleave orders with foreign account blocks, lost replies, clock jumps and reopens, with and without paired observers. After every step a small model checks payments, claims, refunds, lots and the account hold. Set `JOURNAL_HISTORY_OFFSET` to explore other seeds. |
| Linked SQLite replay | One case exercises the original commitment and the changed receive frontier using the supplied Go transcript. |
| Provider VM | One manually runnable Go mock case with pinned source and separate toolchain requirements. |

The [verification workflow](../../../.github/workflows/verify.yml) checks both manifests and both discovery offer pins, and runs all 42 Node cases on pushes and pull requests. It derives each offer pin from the card's exact bytes and checks it against the expected digest. The workflow pins Node.js 22.23.5 and prepares empty scratch files for the SQLite cases. The SQLite suite permits the exact built-in SQLite notice. All other Node warnings fail the check.

| Component | Coverage boundary |
| --- | --- |
| [Lightning checkout corpus](qsr-checkout-profiles/lnd-checkout-core.test.mjs) | Service-neutral settlement, timeout, compensation and replay scenarios for a future L402 service. It currently exercises the shared fixture journal without Zenon observers or a native VM. |
| [Zenon Plasma controls](qsr-checkout-journal/zenon-plasma-controls.test.mjs) | Synthetic pricing, Fuse authority, reclaim and buyer receive facts. The linked SQLite test separately replays the historical Go transcript. |
| [Agent discovery card](draft-0.5-discovery-offer-agent.md) | Separate multi-operation cohort. The card describes a proposed L402 flow and supplies no transport, agent execution or demand evidence. |

The [machine-readable evidence](evidence.json) identifies the earlier recorded campaign, profile and recovery runs separately. Their original suites and dependency pins belong to the recorded execution scope. The included replay uses the normalized transcript with the current packaged source. Runtime deployment, customer demand, elapsed provider recovery and operator acceptance are separate study gates.

## Verify the snapshot

From the repository root, run the included [Python verifier](verify.py). It checks file sizes and SHA-256 hashes against the core study and fixture manifests. It also checks the fixed offer, CI suite membership, and consistency between the recorded Go and SQLite inputs, including the shared input of the earlier recovery runs. The fixture checks cover the three signed Plasma charges, the one-unit-short refusals and the QSR inventory hold. The runtime reproduction commands are in the preceding section.

```sh
python3 -B studies/resource-checkout/draft-0.5/verify.py
```
