# Optional interoperability research boundaries

Draft 0.4 supplement | Source review 28 October 2026 | Prepared by edgepillar

[Overview](../README.md) | [Architecture](architecture.md) | [Experiment plan](experiment-plan.md) | [Sources](../evidence/sources.md)

This note records optional conversion research. The first proposed product remains a Lightning payment for provider-owned QSR fusion. It needs no customer native transfer, asset swap, BTC representation, PTLC activation or ZVM contract. Demand and operator acceptance remain prerequisites for implementation priority.

## Keep payment and conversion mechanisms distinct

| Mechanism | Reviewed role and limit |
| --- | --- |
| Lightning checkout | Pays for the resource service. Service delivery and compensation remain provider obligations; a settled invoice is not proof of BTC funding source. |
| Ferry HTLC construction | Bitcoin P2SH and Zenon native HTLC legs use a shared secret. This is separate from Lightning and does not require the future PTLC feature. The test plan retains refund and recovery acceptance gaps. |
| Zenon PTLC | A conditional native contract and client-protocol research input. It does not itself create cross-chain liquidity, a Lightning channel or guaranteed service delivery. |
| Treasury conversion | A separately specified inventory operation. Fast provider or LP payout before swap completion can introduce credit exposure; it is not request-scale atomic settlement. |

Ferry's [security model](https://github.com/sol-znn/ferry-web/blob/c913cb9e44792b7167a2547fba6b031352939cc7/docs/SECURITY.md) and [testing plan](https://github.com/sol-znn/ferry-web/blob/c913cb9e44792b7167a2547fba6b031352939cc7/docs/TESTING.md) are source observations, not this proposal's independent acceptance of the client or deployment. The [dated Ferry review S69](https://github.com/sol-znn/ferry-web/blob/c913cb9e44792b7167a2547fba6b031352939cc7/docs/REVIEW-2026-09.md) supplies correction context for that same source snapshot. Refund and deployment acceptance require their own execution evidence.

## Reclaim authorization added after the original PTLC work

[PR #216](https://github.com/zenon-network/go-zenon/pull/216) merged into `dev` on 24 October 2026 at `b436efe5fe9a3663851b15ea44cbcf2235f5bf73`. It adds optional reclaim-lock methods. For such an entry, reclaim requires its creator, expiry eligibility and a valid signature under the stored reclaim key; ordinary unsigned reclaim is refused. A creator unable to obtain a valid signature cannot use an unsigned fallback. Checking the needed authorization before funding is a client safety requirement, not a contract rule about when the signature was obtained. [Implementation](https://github.com/zenon-network/go-zenon/blob/b436efe5fe9a3663851b15ea44cbcf2235f5bf73/vm/embedded/implementation/ptlc.go)

The reclaim message binds chain/contract context and immutable entry terms rather than the creating transaction ID. Distinguish its serialized fields from the stored reclaim key used for verification: the key bytes are not another serialized field in that message. Identical terms under the same key can reuse an authorization. Require fresh keys per economic swap **and** durable funding-intent uniqueness; fresh keys alone cannot prevent accidentally funding an intent twice. Implementations must follow the exact serialization and domain in the [message definition](https://github.com/zenon-network/go-zenon/blob/b436efe5fe9a3663851b15ea44cbcf2235f5bf73/vm/embedded/definition/ptlc.go), not reconstruct an informal list of fields.

Signature-bearing reclaim can support particular adaptor-share fairness constructions. It does not establish fair exchange for every swap, a completed Zenon-Monero system or automatic BTC conversion.

## Compatibility and evidence gates

The additional methods use the PTLC spork. A network already running PTLC needs coordinated node compatibility before the new methods are used; an existing activation flag does not demonstrate that every relevant node understands them. The cited development sources report mainnet inactivity. This review did not independently query a live network.

A development merge, release source, downloaded binary, active chain rules, client compatibility and recovery acceptance are separate evidence. Freeze the exact selected software and chain profile before any future experiment. Do not infer binary contents or deployment from merge dates. No funded operation is authorized by this note.

## Proposed future fault vectors

These cases have not been executed here.

| ID | Case and expected acceptance evidence |
| --- | --- |
| IR01 | Change each signed term or domain independently; the original authorization must not validate the changed transcript. |
| IR02 | Substitute the stored reclaim key; verification must use that key and reject an incompatible authorization. |
| IR03 | Repeat identical terms with a reused key; document the authorization-reuse behavior and demonstrate client rejection of unsafe key reuse before another funding intent. |
| IR04 | Submit the same economic funding intent concurrently, after restart and with fresh keys; no second independent funding authority may be created. |
| IR05 | Remove or corrupt the required pre-obtained authorization; the client must refuse funding, without assuming the contract enforces this timing requirement. |
| IR06 | Exercise unlock/reclaim domains, expiry boundaries and late witness publication; rejection must not be mistaken for witness secrecy. |
| IR07 | Lose watcher, RPC or coordinator responses between both-chain claim/refund steps; preserve original identities and unresolved outcomes without replacement funding. |
| IR08 | Mix spork-off and incompatible already-active node versions; refuse the experiment before funding until the selected compatibility gate is established. |
| IR09 | Model the slow-block tail and refund liveness before any PTLC/LN experiment. Apply the RFC's proposed minimum Zenon lock of 48 hours, outbound LN wall-clock safety margin of at least 24 hours and automatic high-fee RBF refund watchtower at the 72-block refund boundary. Label atomicity conditional on chain progress, available fees and timely recovery. Verify those conditions independently before any later funded experiment. [R8-H07 disposition and v2 timing model](https://github.com/btc-moonshot/spec/blob/3b88dc93de9b51056802e8fc2dd26805ef141ca6/spec/03-settlement-minted-zbtc-and-feeless-rails.md#L20-L37) |
| IR10 | Require Stage 0 SPV inclusion verification to enforce `len(strippedTx) >= 65 B` for CVE-2017-12842 and validate both the one-block and two-block coinbase SHA-256 midstate cases. For the separate Stage 1A witness and data completeness gate, refuse to accept an unavailable or unauthenticated required witness with `REFUSED_DATA_UNAVAILABLE`. If required data is missing or invalid, no downstream acceptance record may be created. [R8-M06 and R8-C05 requirements](https://github.com/btc-moonshot/spec/blob/3b88dc93de9b51056802e8fc2dd26805ef141ca6/spec/02-btc-authorization-domain-and-spv.md#L61-L82), [witness rule](https://github.com/btc-moonshot/spec/blob/3b88dc93de9b51056802e8fc2dd26805ef141ca6/spec/02-btc-authorization-domain-and-spv.md#L113-L125) |
| IR11 | The RFC describes a `v0.0.10` mainnet v1 Momentum baseline and pins reference source at the published `v0.0.10-alphanet` tag. Verify the exact released binary, activated rules and recovery separately. Development Dynamic Plasma is distinct from the PTLC contract in PR #138 and its optional reclaim lock in PR #216. Check the RFC's upstream release gates for `0aa299e` and `#239/#299/#312` and pin all five `SetPlasmaVariables`: `MaxBasePlasmaInMomentum`, `MaxPriceChangePercent`, `FusedPlasmaTarget`, `PowPlasmaTarget` and `PriceChangeDenominator`. The per-Momentum adjustment bound and integer limit do not supply an operational absolute price ceiling. Test the admission ceiling and reserve recovery capacity before accepting exposure. [RFC gate G6](https://github.com/btc-moonshot/spec/blob/3b88dc93de9b51056802e8fc2dd26805ef141ca6/spec/05-go-zenon-upgrade-plan.md#L22-L48), [reference tag](https://github.com/zenon-network/go-zenon/tree/v0.0.10-alphanet), [PTLC PR #138](https://github.com/zenon-network/go-zenon/pull/138), [reclaim PR #216](https://github.com/zenon-network/go-zenon/pull/216), [pinned development pricing](https://github.com/zenon-network/go-zenon/blob/e4d3b59dc1a1edc8db43a4abc7bcb93bf8dc1254/dp/dp.go#L102-L156) |

Public results should use sanitized aggregates and agreed role aliases. Keep keys, preimages, payment-to-address linkage and raw recovery journals out of publication. No native tests, cryptographic executions, swaps or live payments were performed for this supplement.
