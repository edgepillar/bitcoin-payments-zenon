# Draft 0.5 evidence and measurement plan

## Source pins

| Question | Pinned primary source | Scope |
| --- | --- | --- |
| Spiral's payment objective | [Report](https://github.com/spiralxyz/bitcoin-payments/blob/5320295278e7ce3b5e1cb2d196def7a0fde3d729/README.md) | Study use of already-held BTC and whether an intended task becomes easier to complete. |
| Terminal invoice lookup | [LND v0.18.5-beta schema](https://github.com/lightningnetwork/lnd/blob/4ccf4fc24c750d098cf24566ef4bbc0311c7d476/lnrpc/lightning.proto) | Issuer-bound invoice identity, amount and terminal settlement drive the journal. |
| Provider workflow | [Plasma service](https://github.com/0x3639/plasma.bot/blob/ada5a03a458c17c18083fcc099276248e8f611fe/backend/src/services/plasma.ts), [unfuse worker](https://github.com/0x3639/plasma.bot/blob/ada5a03a458c17c18083fcc099276248e8f611fe/backend/src/services/unfuse.ts) | The observed backend supplies a model for a dedicated paid account. Operator availability remains a deployment question. |
| Native VM | [go-zenon revision](https://github.com/zenon-network/go-zenon/tree/e89f91f68b922a65370b7ffd9cfe860045a99b29), [Plasma RPC](https://github.com/zenon-network/go-zenon/blob/e89f91f68b922a65370b7ffd9cfe860045a99b29/rpc/api/embedded/plasma.go) | Source for the signed mock-chain workload, one-short boundary checks and refund evidence. |

The [Big Idea page](https://github.com/btc-moonshot/bigidea/blob/3077aed21db03e8d3ece851fcbe6153fce4ca1a2/src/pages/index.astro) and the [Tier F RFC](https://github.com/btc-moonshot/spec/blob/bceffb489dbaaab01e20528f1f2f02b1e33c6296/SPEC.md) share the measurement question of cost through completed work and capital through verified reuse. Tier F proposes a federated custody design. This experiment buys a Zenon resource service with an ordinary Lightning payment. Authenticated state and redemption policy are separate evidence requirements for conversion research.

## Local evidence

| Qualification | Executed scope |
| --- | --- |
| LND observer | 5 synthetic cases passed at the pinned terminal-lookup profile. |
| Plasma Bot adapter | 3 synthetic cases passed at the pinned workflow profile. |
| SQLite journal regression | 80 cases passed across 20 rounds, for 1,600 case executions. |
| Joined Lightning and Zenon checkout | Two cases passed for lost replies and settlement first observed at expiry on an earlier journal revision. |
| Three-process recovery | Two cases passed for abrupt exits before and after simulated provider acceptance on the same earlier revision. |
| Earlier Go receipts replay | 6 SQLite cases passed with the preceding Go capture. |
| Provider VM and linked replay | One signed Go case and one separate SQLite replay passed with complete exit-zero captures. Both fixture sources are included. |

These are network-denied local controls. The [evidence file](evidence.json) records the retained output digests and the input pins for the joined, three-process and provider runs. The included runtime commands reproduce the signed provider VM fixture and its linked SQLite replay. The earlier runs are reported against their recorded source sets. [Reproduction commands](README.md#reproduce-the-two-fixtures)

### Recovery through lost replies and process exits

| Earlier fixture case | Observed result |
| --- | --- |
| Fuse and CancelFuse reply loss | The provider fixture received one submission per operation. SQLite reopen recovered the original intents. The next order could reserve the lot after verification of the matching spendable return. Replaying the first return left the newer allocation committed. |
| Terminal settlement first observed at quote expiry | Reopening recovered the original payment liability. The expired order generated zero Fuse jobs. |
| Three processes with an exit after provider acceptance | Fresh workers recovered one accepted Fuse and one accepted CancelFuse. The matching spendable return produced one journal return. The next order retained its commitment after replay of that return. |
| Three processes with an exit before the attempted provider effect | The journal retained the original signed intent and inventory hold across reopen. The targeted operation had zero accepted effects and the journal had zero returns. The cancellation case started from an already delivered Fuse. |

These two runs consumed the same earlier Go return transcript and used the same journal source digest. The [retained result pins](evidence.json) identify that input separately from the provider replay below. The operator qualification still requires authenticated observations and a recovery procedure for an uncertain provider outcome.

## Dynamic Plasma quote under load

Two consecutive loaded momentums raised the mock fusion price to 1,102 on the protocol scale. The result for an incoming 1 ZNN transfer used the same task identifier and buyer receive. With 11 QSR the model has 23,100 Plasma and is 42 Plasma below the 23,142 requirement. The observed 12-QSR case supplied 25,200 Plasma. The fused-only receive confirmed in the next mock momentum at height 16. This is the capacity basis for the fixed interview offer. [Buyer sizing fixture](qsr-checkout-native/checkout_dynamic_plasma_test.go)

## Provider execution budget

At the same price, the source-pinned Go VM refused each provider operation one Plasma below its required charge. It confirmed the original signed blocks with 210,000 available Plasma and zero proof-of-work difficulty.

| Operation | Available at refusal | Plasma charged on signed block | Confirmation height |
| --- | ---: | ---: | ---: |
| Fuse | 57,854 | 57,855 | 21 |
| CancelFuse | 80,996 | 80,997 | 3,628 |
| Receive | 23,141 | 23,142 | 3,636 |

The original 10-QSR lot was debited at height 21 and became eligible at 3,621. The confirmed receive at 3,636 linked to the exact refund and restored 1,000,000,000 QSR atoms. The SQLite replay reopened the original order and retained the original cancellation. Because the Go workload had inserted a provider block before the final receive, the replay refused that changed frontier and recorded zero journal returns. The 10-QSR lot stayed committed. The earlier same-frontier recovery cases above observed one stock release after a verified spendable return. [Go fixture](qsr-checkout-native/checkout_provider_plasma_test.go), [Linked replay](qsr-checkout-native/qsr-provider-vm-replay.test.mjs)

## Fixed offer economics and decision gates

The card offers 12 QSR for one verified receive at 500 sats. The sensitivity below assumes 0.05 USD/QSR, 64,000 USD/BTC, a 50% annual carrying rate and full retention of the payment. The modeled 937.50-sat principal stays committed until spendability can be verified. Interval assumptions cover debit through spendability.

| Assumed hours | QSR-hours at risk | Modeled carrying cost in sats | Remaining allowance for other costs in sats |
| ---: | ---: | ---: | ---: |
| 10 | 120 | 0.54 | 499.46 |
| 12 | 144 | 0.64 | 499.36 |
| 24 | 288 | 1.28 | 498.72 |

Measure execution capacity, fees, liquidity, support, compensation and exposure for each provider. Include both debit-to-spendability and spendability-to-reuse delays. The 3,600-momentum eligibility interval is a rule in the pinned fixture. The elapsed return cycle and any operating cadence require measurements under the selected profile.

Use two weeks and three person-days for up to ten customer and three provider interviews on the same card. Advance only when at least three customers with an unmet original need choose the exact offered terms and two independently controlled providers can state deliverable inventory. Preserve adequate free routes, declines and unknowns in the counts. Measure same-task completion, payment funding, delay and per-provider margin in a later feasibility study if the discovery and operator gates pass. [Interview protocol](draft-0.5-discovery-interview-guide.md), [Prior experiment plan](../docs/experiment-plan.md)
