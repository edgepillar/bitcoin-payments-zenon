# Receive an existing Zenon transfer

Draft 0.5 | Local interview scenario | Prepared by edgepillar

You already have a confirmed incoming ZNN transfer you intend to accept. You can sign with the receiving wallet. This offer tests whether paying over Lightning for the remaining Zenon resources would help you finish that receive on time. Free sponsorship, device proof of work and your existing native options are available for comparison.

| Term | Scenario shown in discovery |
| --- | --- |
| Task | Confirm the wallet-signed receive of the original incoming send and verify that the intended wallet was credited. Use an incoming send the participant already intended to receive. |
| Start and deadline | Start when the original send is confirmed and the wallet is ready to sign. Count completion within ten minutes of that point. The proposed delivery deadline is the earlier of two minutes after observed settlement and the task deadline. |
| Lot and checkout price | One provider-owned 12-QSR fusion, or 1,200,000,000 QSR atoms, allocated to the receiving wallet. The stated checkout price is 500 sats over Lightning. Sender routing fees, when applicable, are a separate customer cost. |
| Resource availability | The provider offers the lot when the selected profile's observed capacity covers the task and the provider's dedicated inventory can deliver it. Its receipt binds the original Fuse, beneficiary, amount and cancellation eligibility height. |
| Recovery | Keep the lot allocated through the task deadline and the quoted minimum cancellation height. The reference fixture derives eligibility from the execution height plus 3,600 momentums. The provider waits for the matching spendable QSR return before reusing the lot. |
| Expiry and delivery shortfall | Under the proposed terms, settlement first observed at or after expiry or a covered delivery shortfall creates a claim for the checkout principal. The provider would authenticate the claimant and destination against the original order and reconcile the original payout. |
| Alternatives | Compare the same original receive and deadline on free sponsorship, existing native resources and device work. Record which route was feasible, whether it completed, its delay and its cost. |

The unit of analysis is one original receive. Preserve the original task when a participant retries, changes routes or declines. Ask customers which route they would choose at these terms and optionally how they would fund payment. Ask providers whether they can state dedicated inventory, delivery, recovery and remedy terms for this same offer. [Discovery prompts and counts](draft-0.5-discovery-interview-guide.md)

The 500-sat price and deadlines are interview inputs. The 12-QSR lot comes from the pinned Go mock case in which the buyer's available 25,200 Plasma covered a 23,142-Plasma receive under the second price rise. The selected operator would verify the actual price, resources, settlement lookup and deadline before a funded trial. [Matched price experiment](draft-0.5-discovery-appendix.md#dynamic-plasma-quote-under-load), [Provider execution budget](draft-0.5-discovery-appendix.md#provider-execution-budget)
