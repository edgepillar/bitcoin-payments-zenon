# Capacity for two automated Zenon operations

Agent discovery card A1 | Draft 0.5.1 | Prepared by edgepillar

You already run an unattended bot, agent or backend with two intended Zenon operations on the same account. The account can independently sign both operations. This interview tests interest in a machine-readable Lightning checkout whose proposed L402 flow allocates provider-owned Plasma without a human approval step, CAPTCHA or requiring the buyer to hold QSR in a hot wallet.

| Term | Fixed scenario shown in discovery |
| --- | --- |
| Task | Confirm the original two account blocks and the intended result of each. Each operation must fit the ordinary account-block class at a base requirement of 21,000 Plasma or less. |
| Lot and price | One 24-QSR provider-owned fusion, or 2,400,000,000 QSR atoms, for 1,000 sats over Lightning. Any routing fees are separate. The same account uses the lot for both operations. |
| Availability | Offer the lot only when the current anchor, price and available capacity support the two-operation workload including its consumption order. Return a machine-readable refusal before payment if those checks fail. |
| Expiry and delivery | Accept payment for up to two minutes from quote creation. The proposed verified allocation deadline is the earlier of two minutes after observed settlement and ten minutes after the task is ready to run. |
| Completion and recovery | Both original operations should confirm within ten minutes of task readiness. Hold the lot through the task deadline and the quoted minimum cancellation height. The reference fixture uses Fuse execution height plus 3,600 momentums. Reuse requires the verified spendable return. |
| Remedy | A valid payment first observed at or after expiry, or a missed verified allocation deadline, creates a claim for the checkout principal. Reconciliation of an uncertain Fuse precedes any release of the lot. |
| Alternatives | Compare the same two-operation workload with existing stock, free sponsorship and unattended device proof of work. Record confirmations, waiting, retries and cost. |

These are hypothetical interview terms. Service availability, unattended execution, verified capacity for two operations and funded recovery require operator evidence. The two-operation outcome is recorded in its own cohort. [Discovery protocol](draft-0.5-discovery-interview-guide.md)
