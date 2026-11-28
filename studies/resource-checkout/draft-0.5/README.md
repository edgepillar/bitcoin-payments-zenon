# Draft 0.5 discovery and offline evidence

Independent research by **edgepillar**. The first offer is a Lightning checkout for one provider-owned QSR fusion, allocated to a buyer's Zenon beneficiary. The buyer signs the already-intended receive in their own wallet. The provider supplies recoverable capacity and takes responsibility for delivery, inventory and compensation. The experiment measures whether this offer improves on-time completion when free sponsorship, native resources and device proof of work remain available.

Start with the [fixed 12-QSR, 500-sat offer](draft-0.5-discovery-offer.md), [interview protocol](draft-0.5-discovery-interview-guide.md) and [evidence and measurement plan](draft-0.5-discovery-appendix.md). The [architecture](../docs/architecture.md), [experiment plan](../docs/experiment-plan.md) and [source register](../evidence/sources.md) provide the preceding study baseline. Spiral's question concerns BTC spending from an existing balance and concrete payment use. A Lightning settlement and the source of a customer's funds remain separate measured outcomes. [Spiral's pinned report](https://github.com/spiralxyz/bitcoin-payments/blob/5320295278e7ce3b5e1cb2d196def7a0fde3d729/README.md)

## Checkout boundaries

| Step | Requirement |
| --- | --- |
| Quote and payment | Reserve the exact lot in an atomic payable quote. A verified terminal invoice lookup binds one payment to one original order. A late observation can create a liability under that order's terms. |
| Fuse and delivery | Check available provider Plasma and the dedicated account frontier. Store the original publication identity and signed payload before sending. Verify the exact owner's successful Fuse, beneficiary, amount and eligibility floor before delivery. |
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

The Node v26.5.0 test uses built-in SQLite, a 5-sat fixture invoice and a simulated publisher. For the SQLite replay, use an owned writable directory containing the included [normalized Go transcript](fixtures/provider-vm.json) named provider-vm.json and the two precreated empty regular files provider-vm-replay.sqlite and provider-vm-replay.sqlite-journal. The supplied transcript supports a standalone replay. Run the following from the supplement directory with network access denied.

    SPV_TASK_SCRATCH="$CHECKOUT_REPLAY_DIRECTORY" node --test --test-reporter=tap qsr-checkout-native/qsr-provider-vm-replay.test.mjs

The [machine-readable evidence](evidence.json) records the two completed source-bound runs and the preceding local results. The manifest records the archived Draft 0.4 base and hashes the supplement files and repository README. The included fixture uses synthetic aliases and protocol observations. Runtime deployment, customer demand, elapsed provider recovery and operator acceptance are separate study gates.

## Verify the snapshot

From the repository root, run the included [Python verifier](verify.py). It checks file sizes, SHA-256 hashes, the fixed offer and consistency between the recorded Go and SQLite inputs, including the shared input of the earlier recovery runs. The fixture checks cover the three signed Plasma charges, the one-unit-short refusals and the QSR inventory hold. The runtime reproduction commands are in the preceding section.

```sh
python3 -B studies/resource-checkout/draft-0.5/verify.py
```
