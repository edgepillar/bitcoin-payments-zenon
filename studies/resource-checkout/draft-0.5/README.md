# Draft 0.5 discovery and offline evidence

Independent research by **edgepillar**. Lightning settles the BTC invoice. The service is one provider-owned QSR fusion that supplies Plasma capacity for the buyer's wallet to publish the already-intended receive. The buyer signs with their own wallet. The proposed benefit is avoiding a separate QSR acquisition when the buyer's existing routes cannot complete that receive within its deadline. The operator controls delivery, cancellation and compensation. The 12-QSR, 500-sat card fixes terms for discovery interviews.

Start with the [fixed 12-QSR, 500-sat offer](draft-0.5-discovery-offer.md), [interview protocol](draft-0.5-discovery-interview-guide.md) and [evidence and measurement plan](draft-0.5-discovery-appendix.md). The [architecture](../docs/architecture.md), [experiment plan](../docs/experiment-plan.md) and [source register](../evidence/sources.md) provide the preceding study baseline. The experiment tests one use case within Spiral's broader Bitcoin adoption question. It compares the same intended receive and deadline with free sponsorship, existing native resources and device proof of work available. Track Lightning settlement, verified fusion, confirmed wallet credit and voluntary funding reports separately. [Spiral's pinned report](https://github.com/spiralxyz/bitcoin-payments/blob/5320295278e7ce3b5e1cb2d196def7a0fde3d729/README.md)

## Checkout boundaries

| Step | Requirement |
| --- | --- |
| Quote and payment | Reserve the exact lot in an atomic payable quote. Bind a terminal settlement to the original invoice hash, issuer, network and exact amount. A first valid observation at or after quote expiry follows the original payment liability path. |
| Fuse and delivery | Check the provider's own execution capacity and account frontier. Store the original publication identity and signed payload before sending. Delivery requires the successful contract result and matching owner entry, beneficiary, amount and cancellation floor. |
| CancelFuse and recovery | Keep the commitment through cancellation eligibility and the linked refund and receive. Release inventory only with verified spendability and a matching authorized account frontier. Hold the original intent through ambiguous results. |
| Compensation | Bind each eligible refund to the original payment liability, approved claimant and one payout destination. Keep uncertainty outstanding until the original payout is observed. |

## Reproduce the two fixtures

The Go tests use in-process mock state and deterministic fixture accounts. The retained run used Go 1.27.2 on macOS arm64, Clang, a local SDK, existing offline module inputs and a source overlay bound to the pinned Git tree. For an independent check, use an isolated checkout at [go-zenon e89f91f](https://github.com/zenon-network/go-zenon/tree/e89f91f68b922a65370b7ffd9cfe860045a99b29) with the same toolchain profile. Copy the four included Go test files into a fresh vm/embedded/checkoutfixture package. Confine temporary files and the writable build cache to the chosen workspace and deny network access.

From the root of that checkout, set CHECKOUT_VERIFY to the absolute path of the included verify.py and use a shell with pipefail. The pipeline checks the passing test and package records and compares the normalized output with the supplied SQLite replay input.

    set -o pipefail
    GOENV=off GOFLAGS= GOWORK=off GOTOOLCHAIN=local CGO_ENABLED=1 \
      GOPROXY=off GOSUMDB=off GOVCS='*:off' GOAUTH=off \
      go test -json -count=1 -p=2 -mod=readonly -vet=off -buildvcs=false -trimpath \
      -ldflags='-s -w' -timeout=120s -run '^TestCheckoutProviderNativePlasma$' ./vm/embedded/checkoutfixture \
      | python3 -B "$CHECKOUT_VERIFY" --check-go-output

The linked replay uses the supplied [normalized Go transcript](fixtures/provider-vm.json), a 5-sat fixture invoice and a simulated publisher. The recorded Node v26.5.0 capture used its original dependency pins. Use Node.js 22.23.5 to run the current packaged replay. In an owned writable directory, supply provider-vm.json and the two empty regular files provider-vm-replay.sqlite and provider-vm-replay.sqlite-journal. Run from the supplement directory with network access denied. The command filters Node 22's SQLite ExperimentalWarning class for the SQLite test only.

    SPV_TASK_SCRATCH="$CHECKOUT_REPLAY_DIRECTORY" node --disable-warning=ExperimentalWarning --test --test-reporter=tap qsr-checkout-native/qsr-provider-vm-replay.test.mjs

## Packaged test coverage

| Check | Scope |
| --- | --- |
| Discovery intake | Four cases, including the CLI stderr check, run with Node 22's SQLite module disabled. |
| LND timing | Two cases cover the creation second, a stale second, exact millisecond validation, SQLite reopen and first observation at expiry. |
| Linked SQLite replay | One case exercises the original commitment and the changed receive frontier using the supplied Go transcript. |
| Provider VM | One manually runnable Go mock case with pinned source and separate toolchain requirements. |

The [verification workflow](../../../.github/workflows/verify.yml) runs the manifest check and the seven Node cases on pushes and pull requests. It pins Node.js 22.23.5, prepares empty scratch files for the SQLite cases and checks for unexpected runtime warnings. The discovery tests run without a warning filter. Only the SQLite test command filters the experimental-warning type used by Node 22's built-in SQLite.

The [machine-readable evidence](evidence.json) identifies the earlier recorded campaign, profile and recovery runs separately. Their original suites and dependency pins belong to the recorded execution scope. The included replay uses the normalized transcript with the current packaged source. Runtime deployment, customer demand, elapsed provider recovery and operator acceptance are separate study gates.

## Verify the snapshot

From the repository root, run the included [Python verifier](verify.py). It checks file sizes, SHA-256 hashes, the fixed offer and consistency between the recorded Go and SQLite inputs, including the shared input of the earlier recovery runs. The fixture checks cover the three signed Plasma charges, the one-unit-short refusals and the QSR inventory hold. The runtime reproduction commands are in the preceding section.

```sh
python3 -B studies/resource-checkout/draft-0.5/verify.py
```
