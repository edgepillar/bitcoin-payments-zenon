# Draft 0.5 evidence and measurement plan

## Source pins

| Question | Pinned primary source | Scope |
| --- | --- | --- |
| Bitcoin spending and useful work | [Spiral report](https://github.com/spiralxyz/bitcoin-payments/blob/5320295278e7ce3b5e1cb2d196def7a0fde3d729/README.md#what-could-change-this) | This study tests demand for completing an existing task with a BTC payment option. |
| Terminal invoice lookup | [LND v0.18.5-beta REST binding](https://github.com/lightningnetwork/lnd/blob/4ccf4fc24c750d098cf24566ef4bbc0311c7d476/lnrpc/lightning.yaml#L94-L95), [invoice fields](https://github.com/lightningnetwork/lnd/blob/4ccf4fc24c750d098cf24566ef4bbc0311c7d476/lnrpc/lightning.proto#L3728-L3768), [paid amount and state](https://github.com/lightningnetwork/lnd/blob/4ccf4fc24c750d098cf24566ef4bbc0311c7d476/lnrpc/lightning.proto#L3838-L3860), [v0.22.0-beta amounts, states and HTLCs](https://github.com/lightningnetwork/lnd/blob/116a9f6049b8d537ed6d0cfb04336501b7daf447/lnrpc/lightning.proto#L4051-L4103) | The fixed-amount fixture checks the original hash, the declared millisatoshis, the terminal state and the settled HTLCs. It accepts the states of both releases. The issuer and network come from the fixture reader envelope. |
| Provider workflow | [Plasma Bot 1.0.0 dependency pin](https://github.com/0x3639/plasma.bot/blob/ada5a03a458c17c18083fcc099276248e8f611fe/backend/package.json#L19-L25), [Fuse submission](https://github.com/0x3639/plasma.bot/blob/ada5a03a458c17c18083fcc099276248e8f611fe/backend/src/services/plasma.ts#L77-L96), [unfuse worker](https://github.com/0x3639/plasma.bot/blob/ada5a03a458c17c18083fcc099276248e8f611fe/backend/src/services/unfuse.ts#L77-L135) | Workflow reference for the synthetic profile. The paid inventory account is a proposed operator configuration. |
| Chain observations | [Owner-entry RPC](https://github.com/zenon-network/go-zenon/blob/e89f91f68b922a65370b7ffd9cfe860045a99b29/rpc/api/embedded/plasma.go#L274-L313), [CancelFuse contract](https://github.com/zenon-network/go-zenon/blob/e89f91f68b922a65370b7ffd9cfe860045a99b29/vm/embedded/implementation/plasma.go#L136-L175) | The owner lookup reports entry identity and eligibility at its view. Successful cancellation creates the refund send. |

The [Big Idea page](https://github.com/btc-moonshot/bigidea/blob/3077aed21db03e8d3ece851fcbe6153fce4ca1a2/src/pages/index.astro) describes a Bitcoin settlement network. The [v2 RFC at 3b88dc9](https://github.com/btc-moonshot/spec/blob/3b88dc93de9b51056802e8fc2dd26805ef141ca6/SPEC.md#L48-L65) proposes zero federated signers across a phased SPV, PTLC/LN and rollup or clArk design. Its deployment gates remain part of the proposal. The [Tier F RFC at bceffb4](https://github.com/btc-moonshot/spec/blob/bceffb489dbaaab01e20528f1f2f02b1e33c6296/SPEC.md) is historical. The comparison concerns completed work and reuse of committed capital. This study measures a Zenon resource service paid over Lightning.

## Operator acceptance for a paid lot

Plasma Bot records a published Fuse as pending and promotes it after matching a chain entry. Its recycler checks the full owner list, marks a fusion unfused when the entry is absent or the cancel submission returns, and adds the expected return to a working balance for the recycle loop. Those states describe the bot's workflow. A paid inventory release needs the original CancelFuse outcome, its exact QSR refund send, the linked provider receive and a verified spendable credit. [Fuse record](https://github.com/0x3639/plasma.bot/blob/ada5a03a458c17c18083fcc099276248e8f611fe/backend/src/services/plasma.ts#L77-L96), [reconciliation](https://github.com/0x3639/plasma.bot/blob/ada5a03a458c17c18083fcc099276248e8f611fe/backend/src/cron/reconcile.ts#L68-L106), [recycler](https://github.com/0x3639/plasma.bot/blob/ada5a03a458c17c18083fcc099276248e8f611fe/backend/src/services/unfuse.ts#L77-L135), [refund contract](https://github.com/zenon-network/go-zenon/blob/e89f91f68b922a65370b7ffd9cfe860045a99b29/vm/embedded/implementation/plasma.go#L136-L175)

The pinned node RPC obtains the current account-pool frontier on each owner-page call. Its page response has entry IDs, amounts, expiry heights and flags, plus totals, with no observation anchor field. An operator qualification must show how the selected reader establishes a consistent view across pages and ties the contract and provider account observations to that view. An incomplete view, an uncertain publication or a changed receive frontier keeps the original inventory commitment held. Measure whether the operator can reconcile it and how long stock stays unavailable. [Owner-entry RPC](https://github.com/zenon-network/go-zenon/blob/e89f91f68b922a65370b7ffd9cfe860045a99b29/rpc/api/embedded/plasma.go#L274-L313), [linked SQLite case](qsr-checkout-native/qsr-provider-vm-replay.test.mjs)

The settlement fixture represents a trusted issuer and network through a local envelope. Its policy uses fixed-amount invoices and interprets the second-resolution settlement date as a lower bound. For the order's creation second, and for a date that one second of LND clock lag can explain, the effective bound is the order creation time. Earlier dates remain ineligible, and the journal still applies its existing first-observation expiry rule. A runtime integration must bind the lookup to the authenticated configured issuer and qualify the quote-expiry behavior, including valid settlements first seen late. [LND invoice time](https://github.com/lightningnetwork/lnd/blob/4ccf4fc24c750d098cf24566ef4bbc0311c7d476/lnrpc/lightning.proto#L3755-L3768), [fixture normalizer](qsr-checkout-profiles/lnd-lookup.mjs)

## Operator reconciliation boundary

An intervening block can invalidate the expected receive frontier while the lot remains committed. In the serialized provider profile, a Fuse with an unknown outcome or a cancellation on committed stock holds new provider-account authorizations. The linked replay exercises this fail-closed boundary with zero inventory releases.

Keep the affected account held and retain the original authorized operation references and any recorded receive identity in private evidence. Reconcile the cancellation result, exact refund send, matching confirmed credit, spendable QSR and current account frontier against an authoritative view. A frontier mismatch is a manual operator acceptance gate. The journal itself can close only an operation whose account height is held by another block at least 30 momentums deep. [Superseded operations](README.md#superseded-operations) Before resuming availability, have the operator record the reconciled disposition and verify the inventory accounting under the accepted runtime procedure. If any observation remains ambiguous or the receive queue stalls, keep the original stock committed and escalate to the operator. This fixture exposes the hold for that procedure. [Linked replay](qsr-checkout-native/qsr-provider-vm-replay.test.mjs)

## Recorded earlier executions

| Qualification | Executed scope |
| --- | --- |
| LND observer | 5 synthetic cases passed at the pinned terminal-lookup profile. |
| Plasma Bot workflow fixtures | 3 synthetic cases passed against the pinned workflow profile. |
| SQLite journal regression | 80 cases passed across 20 rounds, for 1,600 case executions. |
| Joined Lightning and Zenon checkout | Two cases passed for lost replies and settlement first observed at expiry on an earlier journal revision. |
| Three-process recovery | Two cases passed for abrupt exits before and after simulated provider acceptance on the same earlier revision. |
| Earlier Go receipts replay | 6 SQLite cases passed with the preceding Go capture. |
| Provider VM and linked replay | One signed Go case and one separate SQLite replay passed with complete exit-zero captures. Both fixture sources are included. |

These are network-denied local controls. The [evidence file](evidence.json) records the retained output digests and the input pins for the joined, three-process and provider runs. These results apply to their recorded source sets. The [packaged Node 22 checks](README.md#packaged-test-coverage) run the current timing regressions, discovery intake and linked replay from the supplied transcript. [Reproduction commands](README.md#reproduce-the-two-fixtures)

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

### What applies on the released network

The released v0.0.10 source has no Dynamic Plasma. A user receive costs 21,000 Plasma, each fused QSR gives 2,100, and the smallest fusion is 10 QSR. That minimum already covers one receive at a time. The 12-QSR lot would cover it too, and its extra 2 QSR matter only under the loaded prices above. [Receive charge](https://github.com/zenon-network/go-zenon/blob/e8986a63f164259053e0342ceaf9a68cb85d649e/vm/plasma.go#L86-L91), [Plasma units](https://github.com/zenon-network/go-zenon/blob/e8986a63f164259053e0342ceaf9a68cb85d649e/vm/constants/plasma.go#L28-L36), [minimum fusion](https://github.com/zenon-network/go-zenon/blob/e8986a63f164259053e0342ceaf9a68cb85d649e/vm/constants/embedded.go#L66)

On 23 December 2026 the development source and the candidate branch `release/0.0.11-rc3` carried Dynamic Plasma behind a placeholder spork identifier. The source states that no on-chain spork can match it. Activation first needs governance to create the spork, a later release that carries its identifier and an operator upgrade. [Spork definition](https://github.com/zenon-network/go-zenon/blob/d44923bb3407adb8fe7649d33e6b4e47af861cd7/common/types/spork.go#L18-L50)

## Provider execution budget

At the same mock price, a separate provider case used a 10-QSR delivery lot. The fixture fused 100 QSR to the provider for execution separately from its spendable stock. The Go VM refused each provider operation one Plasma below its required charge and confirmed the original signed blocks with 210,000 available Plasma and zero proof-of-work difficulty. For each admission and recovery operation, measure the actual account headroom under the selected runtime policy. [Provider funding and execution fixture](qsr-checkout-native/checkout_provider_plasma_test.go#L51-L182)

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

A buyer can also acquire QSR and fuse it directly. Under the same assumptions, 12 QSR cost 937.50 sats and the 10-QSR minimum costs 781.25 sats, before fees, slippage and the time to acquire them. One checkout costs 53% or 64% of those amounts. Two checkouts cost more than either, while someone who bought the QSR would still own it. The offer therefore depends on people who need the task once, cannot wait and have no adequate free route. Ask about buying QSR in every interview.

Measure execution capacity, fees, liquidity, support, compensation and exposure for each provider. Include both debit-to-spendability and spendability-to-reuse delays. The reference journal frees a lot no earlier than 30 momentums after its receive, because a rollback can still undo it. The pinned expiry rule sets eligibility 3,600 momentums after the frontier height used by the Fuse execution. At the lab's nominal 10-second cadence, that portion is 10 hours. The v2 RFC cites about 11.4 seconds per Momentum, and pinned dev commentary records 11.35 to 11.46 seconds. At 11.4 seconds, the same interval models 11.4 hours until eligibility. On mainnet the same interval took 10.7 to 16.6 hours between 25 September and 23 December 2026. The fastest full cycle from debit to spendable took 18 hours. [Mainnet usage](draft-0.5-mainnet-usage.md#how-long-a-providers-qsr-is-committed) [Expiry rule](https://github.com/zenon-network/go-zenon/blob/e89f91f68b922a65370b7ffd9cfe860045a99b29/vm/constants/embedded.go#L148-L155), [lab cadence](https://github.com/mrstockholmz/zenon-resilience-lab/blob/85b736b2aa50c99adad6f4b2c3d3e85b2c4d1475/results/v0.2-fresh-clone/README.md#L1-L6), [v2 RFC cadence](https://github.com/btc-moonshot/spec/blob/3b88dc93de9b51056802e8fc2dd26805ef141ca6/spec/03-settlement-minted-zbtc-and-feeless-rails.md#L90), [dev cadence commentary](https://github.com/zenon-network/go-zenon/blob/6aec2bdc84a7f5dcfa0ce20ba7064515e3bf94bc/vm/embedded/definition/spork.go#L53-L57), [measurement request](https://github.com/edgepillar/bitcoin-payments-zenon/issues/1#issuecomment-7137516717)

The pinned dev side-chain path refuses a local rollback greater than 30 momentums. The fixture journal states [what an operator does after a rollback](README.md#after-a-rollback). A live operator still needs an explicit observation and recovery policy for the selected binary and chain. The open maintenance backport PR #345 documents auto-receive panic handling. Before accepting funded stock, qualify continued receive processing and the alert-and-hold procedure when receipts stall on the chosen node build. Issue #239 is the closed side-chain handling record. [Local rollback guard](https://github.com/zenon-network/go-zenon/blob/6aec2bdc84a7f5dcfa0ce20ba7064515e3bf94bc/protocol/chain_bridge.go#L479-L486), [auto-receive backport](https://github.com/zenon-network/go-zenon/pull/345), [side-chain issue](https://github.com/zenon-network/go-zenon/issues/239)

The [mainnet count](draft-0.5-mainnet-usage.md#what-follows-for-the-study) shows so few receive tasks that the planned pilot looks out of reach. Repeat it before planning one. Use two weeks and three person-days for up to ten customer and three provider interviews on the same card. Advance only when at least three customers with an unmet original need choose the exact offered terms and two independently controlled providers can state deliverable inventory. Preserve adequate free routes, declines and unknowns in the counts. If the discovery and operator gates pass, compare confirmed wallet credit for the same original send by the card's ten-minute deadline. In an offer comparison, use all assigned tasks per arm as the denominator, including free-route users and incomplete outcomes. Report invoice settlement, verified fusion and wallet credit separately. Ask for the funding category voluntarily and retain unknowns. Review elapsed recovery time, unresolved inventory and margin by provider. [Interview protocol](draft-0.5-discovery-interview-guide.md), [Prior experiment plan](../docs/experiment-plan.md)

### When the card stops

The paragraph above says when the study may go on. This rule says when it stops. It was written on 24 December 2026, before any answer to the [open question](https://github.com/edgepillar/bitcoin-payments-zenon/issues/16) was evaluated, so that the answers cannot shape it. On that day the issue had none, and no answer from a chat had been evaluated either. All dates end at 23:59 UTC.

Answers count from that issue, from [issue #6](https://github.com/edgepillar/bitcoin-payments-zenon/issues/6) and from the same question in community chats. A person **reports a need** if they

1. name an own task from the last 12 months: receiving ZNN for the receive card, or operations of an unattended bot, agent or backend for the [agent card](draft-0.5-discovery-offer-agent.md),
2. say that it did not work by the time it mattered, or that they gave up, and
3. say why free Plasma, QSR they already had and proof of work did not help. "I had no QSR" is a reason. Not having known a way, or not having tried one that was available, is not.

The question asks for one or two sentences, so many answers will leave something out. If an answer describes a problem with Plasma but leaves out the task, the date or one of these points, we ask once. The need stays open until 24 January and then does not count without a reply.

| By 10 January 2027 | What follows |
| --- | --- |
| No reported and no open need | Stop the card. No pilot, and no more work on its checkout. |
| At least one | Hold the interviews with the [guide](draft-0.5-discovery-interview-guide.md) and the card from 11 to 24 January, within the three person-days. New answers count until then. If the gate above is not met in full on 24 January, stop the card. If it is met, repeat the mainnet count. Plan a pilot only if at least ten accounts had the card's task within 30 days, because the plan asks for ten payers. |

- **What does not count:** interest in the idea, guesses about other people, other tasks, older cases, and a wish for a lower price on its own. People who describe the same transfer or run the same project count as one, although we cannot verify that. Answers of providers are used for the provider part of the gate.
- **How the ten accounts are counted:** over the 30 days before the decision. For the receive card, an account that was sent ZNN by another account and did not receive it within ten minutes with fused QSR. In the last 30 days of the count that was four. For the agent card, an account with two blocks that fit the card and used proof of work. That was eight. Reaching ten is a condition and no proof, because most of these accounts are probably people.
- **What silence means:** it does not show that nobody needs this, because the question reaches few people. We stop anyway, because the [mainnet count](draft-0.5-mainnet-usage.md) finds too few receive tasks for the planned pilot and nobody has shown a need that it misses. The result is then "stopped, demand untested" and not "no demand".
- **The agent card** is judged by the same rule, counted separately. The mainnet count finds [70 pairs of blocks with proof of work](draft-0.5-mainnet-usage.md#how-many-cases-the-agent-card-could-address) in 90 days that would have fitted it, and 255 with late receives. It cannot show programs that lacked Plasma and sent nothing.
- **What we publish:** how many people answered, how many reported a need, which point the others missed, and how many found the free way good enough. The [guide's check for small numbers](draft-0.5-discovery-interview-guide.md#record-and-read-the-counts) comes first. We ask before every interview and say that the card is hypothetical.
- **What stays:** a stop ends the card, not the findings. The question opens again with three new reported needs within 90 days, or if a count of a later 30-day period, fixed before counting, finds at least 40 accounts that were sent ZNN by another account. The busiest 30 days in a row so far had 30.
