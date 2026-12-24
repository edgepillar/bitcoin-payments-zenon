# Bitcoin payments and Zenon: research draft

**Independent research by edgepillar. Draft 0.5.1 discovery and offline evidence supplement.**

Start with the [Draft 0.5.1 study and fixtures](studies/resource-checkout/draft-0.5/README.md) and [full proposal](studies/resource-checkout/docs/proposal.md).

The Draft 0.3 core proposal is unchanged. Draft 0.4 adds a [protocol, signer and node matrix](studies/resource-checkout/docs/compatibility-matrix.md), [optional interoperability research](studies/resource-checkout/docs/interop-research-boundaries.md) and a [technical supplement review](studies/resource-checkout/evidence/technical-supplement-review.md). The Draft 0.5 supplement records the selected offline checkout cases and the fixed discovery offer.

The proposal tests a BTC checkout for an existing Zenon resource service. Lightning carries the payment; the provider fuses its own QSR for the customer's chosen beneficiary. The possible benefit is removing a QSR acquisition step for someone who already needs that service. Free sponsorship and proof of work may eliminate the paid market.

There is no demonstrated general Zenon advantage over Lightning for ordinary BTC payments, no demonstrated demand and no established route to broad adoption. A [count of all mainnet blocks over 90 days](studies/resource-checkout/draft-0.5/draft-0.5-mainnet-usage.md) finds the receive task so rarely that the planned pilot looks out of reach. The current recommendation is bounded discovery, not an implementation or funding commitment. Generic Lightning fulfillment and recovery findings could be useful even if this particular paid service fails.

Have you needed Zenon Plasma recently? Please [share what you tried and whether it worked in time](https://github.com/edgepillar/bitcoin-payments-zenon/issues/16). "The free option was fine" is just as useful as a problem.

| Read | Purpose |
| --- | --- |
| [Reviewer brief](studies/resource-checkout/docs/reviewer-brief.md) | Fit with Spiral's question, strongest objections and current decision |
| [Proposal](studies/resource-checkout/docs/proposal.md) | Customer need, alternatives and a proportionate request for critique |
| [Architecture](studies/resource-checkout/docs/architecture.md) | Exact delivery object, order binding, inventory, signer and recovery contract |
| [Experiment plan](studies/resource-checkout/docs/experiment-plan.md) | BTC funding, task completion, economics, privacy and stop conditions |
| [Mainnet usage](studies/resource-checkout/draft-0.5/draft-0.5-mainnet-usage.md) | How often accounts need Plasma, which route they use and how long a provider's QSR stays committed |
| [LND trial](studies/resource-checkout/draft-0.5/draft-0.5-lnd-regtest.md) | How the Lightning side behaves with real LND nodes on a private test network, and what an operator has to set up |
| [Critical review](studies/resource-checkout/docs/critical-review.md) | Corrections to earlier claims and remaining objections |
| [Ecosystem context](studies/resource-checkout/docs/ecosystem-context.md) | Relevant developments with source, release and activation kept distinct |
| [Sources](studies/resource-checkout/evidence/sources.md) | Public primary references and exact source scope; [JSON](studies/resource-checkout/evidence/sources.json) |
| [Supplement review](studies/resource-checkout/evidence/technical-supplement-review.md) | Draft 0.4 scope and limits; the [Draft 0.3 publication review](studies/resource-checkout/evidence/publication-review.md) is retained historically |
| [Historical Word export](studies/resource-checkout/exports/README.md) | Draft 0.2 retained for history; superseded by Draft 0.3 Markdown |

The repository contains research and offline fixtures. A deployed checkout, funded pilot and independent security review remain separate acceptance stages. This is an independent draft for possible discussion.

Original research documentation retains the [CC BY 4.0 license](LICENSE). Cited third party material retains its own terms. See the study's [contribution guidance](studies/resource-checkout/CONTRIBUTING.md), [notice](studies/resource-checkout/NOTICE.md) and [revision history](studies/resource-checkout/CHANGELOG.md).
