# Bitcoin checkout for Zenon resource services

**Draft 0.5.1 research and synthetic qualification.**

Draft 0.4 adds a technical supplement to the unchanged Draft 0.3 core proposal: a [compatibility matrix](docs/compatibility-matrix.md), [optional interoperability boundaries](docs/interop-research-boundaries.md) and a [supplement review](evidence/technical-supplement-review.md). These additions do not expand the first product's dependency set.

Draft 0.5 adds a fixed receive offer, a bounded interview protocol, synthetic Go and SQLite evidence, and a Node 22 verification workflow. The proposed operator and commercial gates remain open. [Draft 0.5 package](draft-0.5/README.md)

Draft 0.5.1 hardens offline checkout accounting and adds a separate exploratory offer for an automated two-operation workload. [Changelog](CHANGELOG.md)

This study asks whether a customer who already needs Zenon resources would pay BTC over Lightning for a provider to supply plasma to a chosen beneficiary address. The provider uses its own QSR inventory. The customer need not acquire QSR for that resource service, although the underlying task may still require a Zenon wallet and other assets.

Zenon's concrete role is the native resource service. Lightning remains the payment rail. The reviewed evidence does not demonstrate a general Zenon advantage over Lightning for ordinary BTC payments. Existing free provision and proof of work are part of the comparison; they may eliminate the commercial case.

The proposed starting point is an optional BTC checkout around an existing resource provider. Plasma Bot already documents a service and agent API, and its roadmap plans QSR or ZNN payments while retaining free flows. BTC support and paid demand are not established by those documents. [Existing service](https://github.com/0x3639/plasma.bot/blob/ada5a03a458c17c18083fcc099276248e8f611fe/README.md), [roadmap](https://github.com/0x3639/plasma.bot/blob/ada5a03a458c17c18083fcc099276248e8f611fe/ROADMAP.md).

## Read the study

| Document | What it contains |
| --- | --- |
| [Draft 0.5 discovery and fixtures](draft-0.5/README.md) | Fixed offer, reproducible checks, recorded executions and operator reconciliation boundary |
| [Reviewer brief](docs/reviewer-brief.md) | The current decision, fit with Spiral's goal and the strongest objections |
| [Proposal](docs/proposal.md) | Customer need, the incremental service, Lightning baselines, evidence limits and deliverables |
| [Architecture](docs/architecture.md) | Immutable orders, inventory, signer boundaries, delivery observations and recovery |
| [Experiment plan](docs/experiment-plan.md) | Adequate free alternatives, intended task completion, BTC uptake, economics and stop conditions |
| [Critical review](docs/critical-review.md) | Ten objections to the earlier draft and the changes made in response |
| [Ecosystem context](docs/ecosystem-context.md) | The relevance and limits of recent Zenon developments across the ecosystem |
| [Possible submission](docs/submission-draft.md) | An unsubmitted short discussion draft |
| [Sources](evidence/sources.md) | The 73 public primary references and their scope; [JSON](evidence/sources.json) is canonical for the source index |
| [Claim ledger](evidence/claims.md) | Source observations, proposed design and claims that remain unestablished |
| [Publication reviews](evidence/technical-supplement-review.md) | Current supplement scope and limits; [Draft 0.3 review](evidence/publication-review.md) is retained historically |
| [Historical Word export](exports/README.md) | Draft 0.2 retained for history; Draft 0.3 Markdown supersedes it |

## Current decision

Proceed with demand discovery capped at two weeks and three person-days. Any implementation must first resolve demand, source overlap and the proposed operator boundary. This is a small crypto-native testbed, not a demonstrated adoption moonshot or a funding-ready integration. Real value operation, production readiness and increased adoption claims require separate acceptance evidence.

## Discovery outreach status

24 December 2026. The public requests have received no participant responses so far. The receive interview invitation was open from 28 to 29 November 2026. A broader request opened on 3 December 2026 and remains open. It asks for discovery input on both fixed cards alongside review and measurement requests. A question about recent experience opened on 23 December 2026. It names no offer or price, so people can answer before they see a card. The study has no recorded interview evidence, so demand remains untested. Silence on these requests is not evidence of low demand, because their reach among eligible people is unknown. A [rule fixed in advance](draft-0.5/draft-0.5-discovery-appendix.md#when-the-card-stops) says which answers count. The paid card stops on 10 January 2027 if nobody reports a need, and otherwise on 24 January unless the gate for going on is met. [Invitation #4](https://github.com/edgepillar/bitcoin-payments-zenon/issues/4), [request #6](https://github.com/edgepillar/bitcoin-payments-zenon/issues/6), [experience question #16](https://github.com/edgepillar/bitcoin-payments-zenon/issues/16), [interview guide](draft-0.5/draft-0.5-discovery-interview-guide.md)

The proposed experiment distinguishes three questions:

1. Does offering BTC payment help people complete an already intended task when existing alternatives remain available?
2. Does a durable fulfillment worker improve delivery compared with assisted manual fulfillment using the same Lightning rail and service terms?
3. Will customers pay enough to cover routing, compensation, QSR capital, infrastructure and support?

A payment method shift alone does not establish additional economic activity. A small sample of people who already need a crypto native service does not establish mainstream merchant adoption. Proposed sample sizes and continuation filters are planning choices, not measured results or statistical significance thresholds.

A settled Lightning invoice also does not establish that a customer spent a held BTC balance. Report self-reported BTC funding, fiat-funded routing, incentives and unknown funding separately. Privacy-preserving enrollment pseudonyms are not proof of distinct humans.

## Evidence status

The core source register preserves its 28 October 2026 observation boundary. Draft 0.5 cites additional pinned sources in its own [evidence appendix](draft-0.5/draft-0.5-discovery-appendix.md). A source file, merged change, release, developer report and actual deployed behavior are different evidence levels. Draft 0.3 records reviewed GitHub file commits, content hashes and dated PR/release observations. External pages and repository metadata retain explicit limits. This source register is not an execution manifest.

The published prototype uses synthetic Lightning observations and SQLite state. The [Draft 0.5 verification instructions](draft-0.5/README.md) distinguish the packaged checks from earlier executions on their recorded inputs. Native Go results use a pinned mock VM. An [external execution review](https://github.com/edgepillar/bitcoin-payments-zenon/pull/5#issuecomment-7338242276) reran the 25 cases packaged at `28286a3` and confirmed that two hardening checks fail when their guards are reverted. It covers that revision only and is not a security audit. On 23 December 2026, three Claude Code agents that had not worked on the code reviewed it in several rounds, and [their findings led to the fixes in the changelog](CHANGELOG.md). They belong to the same model family as the tool that wrote the changes since PR #7, so this does not replace an [independent review](https://github.com/edgepillar/bitcoin-payments-zenon/issues/6). Operator, live payment, active-rule and discovery evidence belong to the later acceptance gates.

## Independence and draft status

Prepared by **edgepillar** for possible discussion of the questions raised in Spiral's [bitcoin payments report](https://github.com/spiralxyz/bitcoin-payments/blob/5320295278e7ce3b5e1cb2d196def7a0fde3d729/README.md). This is independent research, not a statement on behalf of Spiral, Zenon maintainers, Plasma Bot or any other project. No submission, partnership, endorsement, funding or maintainer commitment is implied.

See [CHANGELOG](CHANGELOG.md), [contribution guidance](CONTRIBUTING.md) and [NOTICE](NOTICE.md).
