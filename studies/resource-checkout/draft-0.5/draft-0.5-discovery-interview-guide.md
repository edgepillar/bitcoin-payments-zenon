# Draft 0.5 discovery interview guide

Discovery protocol draft | Prepared by edgepillar

Study one already-intended Zenon task and one Lightning-priced offer for the resources to complete it. The proposed window is two weeks and at most three person-days, with up to ten prospective customer interviews and three provider interviews. Count preparation, interviews and synthesis against the time budget. Log elapsed work in person-hours using a day length chosen before the study. Keep successful free-route cases, declines and incomplete records in the cohort. [Discovery protocol](https://github.com/edgepillar/bitcoin-payments-zenon/blob/fd3030aafeeb6c75b7e1ec802563073c2594101a/studies/resource-checkout/docs/experiment-plan.md#first-establish-a-reason-to-pay)

## Recruit within the existing budget

Seek a mix of people who carry out the task manually and operators who automate the same task. Aim for up to five interviews in each group where recruitment allows. Use the same offer, alternatives and decision threshold. Record the intended task, expected frequency, existing route and completion condition. Summarize group counts descriptively, including unknowns and the number of people who saw the same card. A capacity bundle for repeated use changes the terms and needs its own offer card.

## Freeze one offer

Fill the card before the first interview. Use the same card with customers and providers. A changed price, lot, service term or task defines a different offer.

| Card field | Entry to complete |
| --- | --- |
| Task and completion | Short task description, existing prerequisites and evidence that the customer completed it |
| Alternatives | Available free sponsorship, device proof of work and existing native options for the same task |
| Lot and price | Exact provider-owned allocation in QSR atoms and a single price in whole sats paid over Lightning. State any additional expected costs |
| Delivery | Beneficiary receives the use of that fusion. State the matching fulfillment evidence and the delivery deadline. State minimum cancellation eligibility as a height rule for the profile |
| Unavailable stock or missed delivery | What the customer can expect, including any applicable remedy and expected support |
| Provider commitment | Dedicated lot and service conditions that fit the quote. Define what would establish spendable inventory for a later trial |

Store the completed English card privately and hash its exact bytes for `termsSha256`. Use cohort-local aliases for `profileId` and `taskClass`. `--pin-offer` returns the digest of those aliases, the terms hash, allocation and price. Record the digest of the card each person actually saw.

### Prepared receive offer

The local card specifies a 12-QSR lot at 500 sats for one already-intended receive. The case uses an exact task start, a common completion window and conditions providers can evaluate. On the released network 10 QSR already cover one receive, so be ready to explain the larger lot. [What applies today](draft-0.5-discovery-appendix.md#what-applies-on-the-released-network) If any terms change before interviews, hash the new card and use its own offer digest for all responses. [Prepared offer card](draft-0.5-discovery-offer.md)

```json
{
  "allocationAtoms": "1200000000",
  "priceSats": "500",
  "profileId": "fixture-e89-dynamic-plasma",
  "taskClass": "fixture-original-znn-receive",
  "termsSha256": "606663da93e54344175c013f89de2cf35f73fb363f306065bce413f527b4a38b"
}
```

The intake returns offer SHA-256 `d160e8f91e4018839ff5a33b451b1df0f1ec269429039eb5dda508db5c616b81` for these exact terms.

### Separate agent capacity offer A1

The [prepared agent card](draft-0.5-discovery-offer-agent.md) asks operators about one two-operation workload under a fixed 24-QSR, 1,000-sat offer. Discuss the original workload and alternatives before showing the card. Record whether the workload needed unattended execution, whether both operations completed and which constraint mattered.

```json
{
  "allocationAtoms": "2400000000",
  "priceSats": "1000",
  "profileId": "fixture-dynamic-plasma-agent-a1",
  "taskClass": "fixture-two-automated-zenon-operations",
  "termsSha256": "0c6e72dd58942405f4fa2d728886bd220a9615d26a775b8123775edeaaabfde6"
}
```

The intake returns offer SHA-256 `66536ef627cb5cd2f06e474282d83de8e071cc45703ebdd7e06b4bb519513c72`. Keep the receive and agent cohorts in separate snapshots, use each card's own digest and report each cohort separately. A response to one card cannot qualify for the other's customer or provider count. The receive cohort retains the original threshold and time and interview caps. The agent card is exploratory. Allocate any time and interviews for both cards within the agreed study budget before reopening recruitment.

## Customer prompts

1. Before showing the offer, ask for a specific task the person already wanted to finish. What would count as completed? By when did they need it to work and how reliably?
2. For that same task, ask what happened with free sponsorship, device proof of work and the best existing native route. Count buying and fusing their own QSR as a native route, and ask what stopped it. Which were available? How often did the person attempt and complete the task, and within what period? Capture both failures and successful use. For automated work, ask how waiting, resource limits and retries affect the task. Use the reported device and conditions when recording proof-of-work experience.
3. Show the single price and service conditions on the card. Ask what the person would choose for this task with existing routes available. Would they pay the stated price under these terms, decline or remain undecided? Record the shown offer even when the answer is a decline.
4. If the person would choose the offer, ask optionally how they would fund it. Use `existing-btc`, `fiat-conversion`, `incentive` or `unknown`. This is a report of intended funding. [Spiral's Bitcoin spending question](https://github.com/spiralxyz/bitcoin-payments/blob/5320295278e7ce3b5e1cb2d196def7a0fde3d729/README.md)

If a bot or agent operator declines the fixed card, optionally ask how many completed operations in a week or month would matter and what total price they would consider for a multi-operation capacity package. Record that as a qualitative note in the private worksheet. The primary intake keeps the original fixed-card choice and offer pin. For illustration, 500 sats over 1,000 verified completions is 0.5 sats per completion, and 2,000 sats over 400 is 5 sats per completion. These are pricing sensitivities for a different workload.

Record the task as `present`, `absent` or `unknown` based on the first prompt. For each route, record a relative delay or range and, where known, the number of reported attempts that met the requirement and the number tried. Use these notes to assign the route state.

| Route state | When to use it |
| --- | --- |
| `adequate` | The available route met the reported task conditions for delay and reliability. |
| `inadequate` | The route was available, and the reported experience or known constraint failed a stated condition. |
| `unavailable` | The route could not be used for this task under the reported circumstances. |
| `unknown` | Availability or fit remains unresolved. Record a route that has not been tried here when the interview provides no other basis for classification. |

The snapshot keeps the route classifications, while a short normalized worksheet can retain the timing and friction basis. If the offer was never shown, use `offerSha256: null` and `choice: "not-shown"`, or `terms: "unknown"` for a provider. Use `would-pay` for a stated choice of the exact card for this task.

## Provider prompts

1. For this exact card, how much of a dedicated QSR lot could you make deliverable within the stated time and price while keeping free service available?
2. Which delivery evidence, availability and remedy terms could you state today? When would you decline the quote or pause intake? How would you preserve capacity for your own Fuse, CancelFuse and receive work, and check that the exact returned QSR is spendable before offering it again?
3. Does the offer share stock, execution authority or acceptance decisions with another provider? Record the operational relationship with a cohort-local control alias.

Use `deliverable` when the provider states compatible inventory, delivery and remedy terms for the exact card. Use `declined` for explicit refusal and `unknown` for unresolved terms. `availableAtoms` is a reported capacity for this offer, expressed as a decimal string or null. Give records with common operational control the same `operatorAlias`. Use null where independence is unresolved. [Provider inventory and compensation](https://github.com/edgepillar/bitcoin-payments-zenon/blob/fd3030aafeeb6c75b7e1ec802563073c2594101a/studies/resource-checkout/docs/architecture.md#inventory-and-compensation)

## Record and read the counts

Use one cohort-local `fixture-*` interview alias per interview unit, including a row for a recorded decline or incomplete interview. Update that row if a point is clarified. Use generated aliases that carry no personal meaning. Document how repeat participation was resolved and disclose what remains uncertain. Keep only the fields needed to evaluate the card. Use only a voluntary funding category, relative timing and cohort-local aliases. Limit interview worksheets to normalized task, route, funding and capacity fields. Keep per-interview rows and worksheets private. Omit direct identifiers, wallet and invoice data, and stable linkage hashes from reporting. Publish aggregate counts after reviewing small cells, overlapping categories and successive releases together for re-identification risk.

The intake counts customers with an already-intended task, no adequate existing route, resolved route classifications and an affirmative choice on the exact offer without a reported incentive. It reports intended existing BTC, fiat and unknown funding among those customers. It also reports adequate free routes, unresolved alternatives, absent and unknown tasks, affirmative answers whose task is unknown, undecided answers and offers that were not shown. For providers it separates refusals, unresolved terms and stock below the lot. Missing evidence therefore stays distinct from a negative answer. A provider counts at the exact offer when its stated deliverable inventory covers the lot and its reported control group is distinct.

The proposed filter requires **three customers with unmet need at the same offered price and two reported independent providers able to state deliverable inventory and terms**. Before considering prototype planning, review the offer card, time and interview caps, unknowns, adequacy of the free alternatives and any shared control. Close the paid hypothesis for the studied need if free routes already meet its declared conditions. At the end of the window, record which counts were met, which offers were declined or incompatible, and where evidence remains inconclusive. A different task or paid service requires its own card and comparator. The counts describe statements made in discovery. A later feasibility pilot has separate operator, payment, delivery and funding evidence requirements. [Discovery and feasibility rules](https://github.com/edgepillar/bitcoin-payments-zenon/blob/fd3030aafeeb6c75b7e1ec802563073c2594101a/studies/resource-checkout/docs/experiment-plan.md)

If a later pilot has sufficient reporting coverage, record the aggregate sats providers report spending again within 30 days of receipt and the amount of eligible retained receipts their reports cover. Give the covered denominator, the total eligible receipts and the number of contributing providers. Provider reporting and the chosen attribution convention limit what the ratio can show for fungible balances. Keep it descriptive and keep customer funding evidence and provider margin as separate outcomes.

## Run the local intake

Use Node.js 22 and the journal directory. Put the completed offer object in `offer.json` and the bounded cohort in `discovery-snapshot.json`. The report emits counts and the declared source. Use `interview-recorded` for a cohort of recorded interviews and `synthetic` for an exercise. The source label records the caller's classification.

```sh
node qsr-discovery-intake.mjs --pin-offer < offer.json
node qsr-discovery-intake.mjs < discovery-snapshot.json
```

This synthetic example reports one qualifying customer statement and one provider control group. The illustrated quantity, price and terms hash are fixture values.

```json
{
  "version": 1,
  "source": "synthetic",
  "offer": {
    "profileId": "fixture-discovery-profile",
    "taskClass": "fixture-discovery-task",
    "termsSha256": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    "allocationAtoms": "10000000000",
    "priceSats": "1200"
  },
  "customers": [
    {
      "interviewId": "fixture-customer-a",
      "priorTask": "present",
      "routes": { "sponsorship": "unavailable", "deviceProofOfWork": "inadequate", "existingNative": "inadequate" },
      "offerSha256": "35ee6d572e7ddbec8d872f1d76497a64014d1c34890e3257d5d1397e815efb71",
      "choice": "would-pay",
      "fundingIntent": "unknown"
    }
  ],
  "providers": [
    {
      "interviewId": "fixture-provider-a",
      "operatorAlias": "fixture-operator-a",
      "offerSha256": "35ee6d572e7ddbec8d872f1d76497a64014d1c34890e3257d5d1397e815efb71",
      "terms": "deliverable",
      "availableAtoms": "10000000000"
    }
  ]
}
```

[Intake implementation](qsr-checkout-journal/qsr-discovery-intake.mjs) · [Synthetic checks](qsr-checkout-journal/qsr-discovery-intake.test.mjs)
