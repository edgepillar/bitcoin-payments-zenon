# Draft 0.5.1 discovery and offline evidence

Independent research by **edgepillar**. Lightning settles the BTC invoice. The service is one provider-owned QSR fusion that supplies Plasma capacity for the buyer's wallet to publish the already-intended receive. The buyer signs with their own wallet. The proposed benefit is avoiding a separate QSR acquisition when the buyer's existing routes cannot complete that receive within its deadline. The operator controls delivery, cancellation and compensation. The 12-QSR, 500-sat card fixes terms for discovery interviews.

A [count of all mainnet blocks over 90 days](draft-0.5-mainnet-usage.md) shows how rare the receive task is: 47 accounts were sent ZNN by another account, only five in the last 30 days. The agent card would have fitted 70 pairs of blocks with proof of work in the 90 days. In our judgement this speaks for stopping both paid cards, unless the interviews show a need that the chain does not. [When the card stops](draft-0.5-discovery-appendix.md#when-the-card-stops) was fixed before the first answer was evaluated. It stops on 10 January 2027 unless somebody reports a need, and otherwise on 24 January unless the gate for going on is met. Until then the checkout gets corrections but nothing new.

Start with the [fixed 12-QSR, 500-sat offer](draft-0.5-discovery-offer.md), [interview protocol](draft-0.5-discovery-interview-guide.md) and [evidence and measurement plan](draft-0.5-discovery-appendix.md). The [architecture](../docs/architecture.md), [experiment plan](../docs/experiment-plan.md) and [source register](../evidence/sources.md) provide the preceding study baseline. The experiment tests one use case within Spiral's broader Bitcoin adoption question. It compares the same intended receive and deadline with free sponsorship, existing native resources and device proof of work available. Track Lightning settlement, verified fusion, confirmed wallet credit and voluntary funding reports separately. [Spiral's pinned report](https://github.com/spiralxyz/bitcoin-payments/blob/5320295278e7ce3b5e1cb2d196def7a0fde3d729/README.md)

## Checkout boundaries

| Step | Requirement |
| --- | --- |
| Quote and payment | Reserve the exact lot in an atomic payable quote. Check invoice hash, issuer, network and quoted invoice value. Count only what was finally collected. Refund a payment that collected less than the price. Deliver an on-time payment of up to twice the price, which [BOLT 4](https://github.com/lightning/bolts/blob/c278aa94a61d63c8b8bda796eac63d1b2c73c8b7/04-onion-routing.md#L378-L379) lets a payer send, and record the excess as a liability once the delivery is verified. A larger payment, or any payment first observed at or after expiry, becomes a liability for the full observed amount without authorizing delivery. |
| Fuse and delivery | Check the provider's own execution capacity and account frontier. Store the original publication identity and signed payload before sending. Delivery requires the successful contract result and matching owner entry, beneficiary, amount and cancellation floor. Paired observers have to prove them. A single observer vouches for them, and contract facts that it passes along have to prove them too. |
| CancelFuse and recovery | Keep the commitment through cancellation eligibility and the linked refund and receive. Release inventory only when the returned QSR is spendable, the account frontier of its receive matches and that receive is 30 momentums deep. Hold the original intent through ambiguous results. |
| Compensation | Bind each eligible refund to the original payment liability, approved claimant and one payout destination. Keep uncertainty outstanding until the original payout is observed or has failed for good. A missed delivery deadline creates a liability for the full payment, even while a Fuse may still be delivered. The approval must name that Fuse. |

For new settlements the journal keeps the payment timestamp, local observation timestamp and observed amount. The LND adapter tolerates one second of clock skew in either direction. A settlement reported before the order's creation within that tolerance is recorded at the creation time. A paid invoice outside it is reported with the reason `settlement-time`. The journal then waits for an operator's `timeApprovalId`, because an invoice settled before its order existed may belong to something else. An approved payment becomes a refund claim and is never delivered. Quote expiry uses the first valid local observation. The delivery deadline is the earlier of two minutes after that observation and the caller-supplied task deadline when present. The fixed receive offer requires the caller to supply the ten-minute task deadline. The first verified observation on the journal clock decides whether a delivery met that deadline.

The LND adapter adds up the HTLCs that LND [reports as settled](https://github.com/lightningnetwork/lnd/blob/116a9f6049b8d537ed6d0cfb04336501b7daf447/lnrpc/lightning.proto#L4051-L4058) and ignores the invoice total, which can include pending ones. Since v0.22, LND reports `SETTLED` only after it has collected every part. If a part is lost after the preimage was released, the invoice ends as [`CANCELED` and the node keeps the rest](https://github.com/lightningnetwork/lnd/blob/116a9f6049b8d537ed6d0cfb04336501b7daf447/lnrpc/lightning.proto#L4072-L4079). The adapter reports that amount as a partial payment. Below the price it becomes a claim with the reason `underpaid`. Earlier LND releases report `SETTLED` as soon as they release the preimage, so a part that is lost afterwards is the provider's loss. A [trial with real LND v0.22 nodes](draft-0.5-lnd-regtest.md) on a private network confirmed the handling for that version and lists what an operator has to set up.

A quote can promise a cancellation height of at most 3,600 momentums above the current one. The contract keeps every Fuse for that long after its confirmation, so each Fuse after the quote meets the promise. Only a rollback below the height of the quote can make it fall short. A journal with frontier checks or paired observers needs an anchor reader for such height checks and does not open without one. A plain journal without that reader accepts any promise and frees a returned lot at its first sight.

Money that a paid invoice collects later is owed beside the order. `recordLaterPayment()` records it, and its refund is approved with the reason `paid-again`. Its amount is fixed once it is approved. If more money arrives in the meantime, the call answers `waits-for-refund`, and the report does not show that money yet. Call it again once the outcome of the refund is known.

`minDeliveryMs` defaults to 0 and can be set up to the two-minute delivery window. It closes payment that long before the task deadline, so a paid order keeps time for its Fuse. The operator must measure a suitable value.

### Claims, lots and the provider account

The journal tracks three things separately, so an open question about one does not block the others.

| Record | Opens when | Closes when |
| --- | --- | --- |
| Customer claim | The payment is late, above twice the price or has an approved time conflict, an overpaid order is delivered, or the delivery deadline passes without a verified delivery. Also when a rollback removes a delivered Fuse for good. With shortfall compensation enabled, also when the delivered Fuse becomes cancellable before the quoted height. | A payout is confirmed, or recorded parts add up to what was owed. |
| Committed lot | An accepted payment creates a job. | The deadline passes and no Fuse can have been signed, the Fuse is superseded, or the original QSR return is spendable and its receive is 30 momentums deep. |
| Provider account hold | A Fuse or CancelFuse intent is created, or a rollback removes a recorded return for good. | The Fuse is confirmed at or above the quoted height, superseded, or times out without ever being cleared for signing. A cancellation holds the account until it is superseded or its return is first seen as spendable. |

A claim that is still open does not delay reclaim, and a committed lot does not delay a refund. `readReconciliation()` reports the open claim as `stage` and the lot behind it as `lotStage`. [Operator actions](#operator-actions)

`maxFusionPrice` defaults to `null`. A configured safe integer of at least 1,000 requires current priced evidence for new quotes and new Fuse intents. An unavailable price holds admission. The guarded provider profile checks the ceiling again before granting the first Fuse signing authority. If the price rises after a Fuse began, the caller can [replace its block](#one-block-one-identity) for the new price, up to the ceiling. Otherwise the original identity and inventory hold remain until the delivery deadline. Provider budget and frontier checks still apply to recovery above that ceiling.

Every guarded profile refuses the first Fuse signature from the delivery deadline on, and as soon as a claim is recorded. It also refuses to sign or publish a CancelFuse while the chain is below the reclaim height. The guarded provider profile records each grant of signing authority. An intent that never received a grant, because the price rose or the account frontier moved, can be [replaced](#one-block-one-identity) until the deadline. Without a replacement it releases its lot and the provider account when it times out. After a grant both stay held, even if no signed payload was stored, and the original bytes can still be published after the deadline. If the process stops between the publication grant and the broadcast, the same bytes can be granted again while the observed account frontier has not moved. Once it moves, the journal grants nothing further and the original operation must be reconciled. Other policies do not record the grant, so a timeout never releases their unresolved Fuse.

`snapshot()` and `readReconciliation()` count expired but unswept unpaid reservations against available inventory. `expireQuote()` or a successful quote sweep releases them. Schema v12 was the ordinary fixture and v13 added provider Plasma accounting for databases created with that policy. Later versions keep that parity. Even versions are ordinary and odd versions account for provider Plasma. Reopening upgrades ordinary journals to v32 and provider journals to v33 while retaining the original policy and records. Stop every older process before an upgrade. Versions before v26 do not notice it and would go on with their old rules. From v26 on, a process stops writing once a newer version has upgraded the file. A historical settlement keeps its quoted amount for reconciliation. Its missing first-observation time cannot establish an automatic delivery timeout, so a Fuse that falls short of the quoted height creates its claim at once. Before v26 the first sight of a return freed its lot. The upgrade commits a lot again whose return is not yet 30 momentums deep, so it needs a readable anchor. If that lot was already sold again, the available stock is negative until then. Older versions never looked at a return again. After the upgrade, check once that every earlier receive is still on the chain, and treat a missing one like [after a rollback](#after-a-rollback).

### One block, one identity

A Fuse, CancelFuse or Receive is identified by its block hash. That hash [covers](https://github.com/zenon-network/go-zenon/blob/e8986a63f164259053e0342ceaf9a68cb85d649e/chain/nom/account_block.go#L177-L196) the previous account block, the acknowledged momentum and the Plasma charge. All of them have to be fixed before the identity exists. The caller builds the block first. It then starts the operation with the identity and the `plasmaPrice` that the block was built for. A provider journal requires that price. The journal grants signing only while the account frontier is unchanged and that price still covers the current one. The signing check names the identity, so a worker with an outdated block gets no grant.

In the guarded provider profile, a block that was never cleared for signing can be replaced. The caller builds a new one and names the old identity in `replaces`. A Fuse can then follow a moved frontier or a higher price and still arrive before its deadline. The old block is given up even if the journal refuses the new one, and the order is `ready` again. An operation that began before v24 has no recorded price. It is not signed any more, so its block has to be replaced. After a grant, or in any other profile, a signature may exist. The block then stays, and only a [superseding block](#superseded-operations) can close it.

### Superseded operations

A foreign block, a lost signature or a crash can leave a Fuse, CancelFuse or Receive that will never be applied. `recordSupersededOperation()` closes it once that is proven. Another block must hold the account height that the operation needs, with at least 30 momentums on top. A younger block proves nothing. A node can still [replace an unconfirmed block](https://github.com/zenon-network/go-zenon/blob/e8986a63f164259053e0342ceaf9a68cb85d649e/chain/account_pool.go#L104-L112) at the same height and [roll back up to 30 momentums](https://github.com/zenon-network/go-zenon/blob/e8986a63f164259053e0342ceaf9a68cb85d649e/protocol/chain_bridge.go#L240-L243). After that it [refuses any other block at that height](https://github.com/zenon-network/go-zenon/blob/e8986a63f164259053e0342ceaf9a68cb85d649e/chain/account_pool.go#L57-L61).

| Operation | What follows |
| --- | --- |
| Fuse | The lot and the account are released. The delivery deadline must have passed. The customer is owed the full payment, and the claim is recorded if it was not yet. |
| CancelFuse | A new cancellation may start under a new identity. |
| Receive | A new receive may start on the current account frontier. If another wallet on the account already received the refund, that verified receive returns the lot instead. |

A CancelFuse that the account chain includes but the [contract rejected](https://github.com/zenon-network/go-zenon/blob/e8986a63f164259053e0342ceaf9a68cb85d649e/vm/embedded/implementation/plasma.go#L111-L119) changed nothing. It is closed the same way, with its own final block as evidence.

If nothing holds the height yet, the operator can first publish any other block from the account. The closed operation keeps its identity, payload hash and evidence, and neither its identity nor its payload can be used again. The check needs a recorded account frontier. Policies without frontier checks cannot use it. In such a journal an operation that can never be applied stays open, and so does a return that a rollback removed together with its cancellation.

### After a rollback

When a longer branch appears, a go-zenon node [replaces up to 30 momentums](https://github.com/zenon-network/go-zenon/blob/e8986a63f164259053e0342ceaf9a68cb85d649e/protocol/chain_bridge.go#L228-L262). It [drops the removed blocks](https://github.com/zenon-network/go-zenon/blob/e8986a63f164259053e0342ceaf9a68cb85d649e/chain/account_pool.go#L312-L317) and does not send them again. The journal records a result at its first verified observation, so for 30 momentums a rollback can still change what it recorded.

A journal that checks the account frontier of both the Fuse and the CancelFuse refuses a new operation on a frontier below any recorded block. Either the node lags behind, or a rollback removed that block and it may still be sent again. Each account height is therefore granted to one operation only. The provider profile offers no quote either until the frontier is current.

| After the rollback | What to do |
| --- | --- |
| A recorded Fuse is confirmed in another momentum, which [moves its cancellation height](https://github.com/zenon-network/go-zenon/blob/e8986a63f164259053e0342ceaf9a68cb85d649e/vm/embedded/implementation/plasma.go#L56-L65). | Observe it again with the contract facts. The new height replaces the old one. A single observer that only vouches is not enough here, because the new height contradicts the recorded one. The first observation still decides about claims. |
| A Fuse, CancelFuse or Receive is missing. | Publish the original bytes again. The journal allows this while the account frontier is where the operation needs it, the signed Plasma price still covers the current one and a CancelFuse is due. New operations wait. |
| The missing operation can no longer be applied, for example because the [momentum it acknowledges](https://github.com/zenon-network/go-zenon/blob/e8986a63f164259053e0342ceaf9a68cb85d649e/verifier/account_block.go#L82-L85) is gone. | Take its account height with any other block from the account, so that new operations can go on. If several blocks are missing, take each of their heights. Then close every missing operation with `recordSupersededOperation()`, a receive before its CancelFuse. A delivered Fuse leaves a claim for the full payment. A recorded return is undone, even if it already counted as final. |
| A CancelFuse is confirmed in another momentum, so the contract [created a new refund block](https://github.com/zenon-network/go-zenon/blob/e8986a63f164259053e0342ceaf9a68cb85d649e/vm/vm.go#L251-L265). | Replace the receive of the old refund if it was never cleared for signing. Otherwise close it once another block at its account height is final, then start one for the new refund. |
| Another wallet's receive of a refund is missing. | Observe the receive that the chain has now, or start an own receive with facts that show the open refund. If the lost receive already counted as final, only such facts undo it, from a chain that is 30 momentums past it. |

Three results wait until a rollback can no longer change them. The payout of an excess needs proof that its Fuse is at least 30 momentums deep, because until then the full payment may still be owed. A buyer's receive is recorded at the same depth. A recorded return frees the account at once but its lot only at that depth, so no lot is sold twice. An account frontier below the recorded one withholds authority but is not a conflict, because the missing block may come back or the node may only lag behind.

### Operator actions

`readReconciliation()` with `includePending` lists every order that still needs a step, in `openInvoices` every unpaid order whose invoice was not reported as canceled, and in `openRefunds` every approved refund without a known outcome. When a claim is open and its lot is still committed, both `stage` and `lotStage` need one.

| Report shows | Next step |
| --- | --- |
| `ready` | Start the Fuse on the current account frontier with `beginFulfillment()`. |
| `fuse-unresolved` | Sign, publish and verify the original Fuse. Never start another one, unless the block was [never cleared for signing](#one-block-one-identity). |
| Either of these at the delivery deadline | Record the customer's claim with `recordDeliveryTimeout()`. |
| `delivered`, `shortfall-stock-held` | Observe the Fuse once more at `finalHeight` and record that it is final with `recordFinalFuse()`. The report then drops that field, as it does once the cancellation has started. If the Fuse moved or is gone, go on as [after a rollback](#after-a-rollback). Wait for `reclaimHeight`, then start the cancellation with `beginCancellation()`. Until then the QSR stays locked. |
| `cancel-unresolved` | Sign and publish the CancelFuse. Once its refund is verified, start the receive with `beginReturnReceive()`. If the contract rejected it, close it with `recordSupersededOperation()` and start again. |
| `receive-unresolved` | Sign and publish the receive, then record the spendable return with `observeReclaim()`. |
| `returned` | Observe the return again at `finalHeight`. The lot is free once an observation with the current anchor shows its receive 30 momentums deep. If the receive is gone, go on as [after a rollback](#after-a-rollback). |
| `payment-liability` | Approve one payout with `beginCompensation()`. Name the claim's reason and amount, less the `returnedMsat` that already arrived, and any Fuse the order has. A `delivery-shortfall` also needs its `shortfallHeight` and `minEligibleHeight`. An excess also needs proof that its Fuse is 30 momentums deep, unless that was recorded with `recordFinalFuse()`. |
| `compensation-unresolved` | Find the original payout and record it with `observeCompensation()`. For Lightning, the [refund reader](#failed-payouts) does that for each entry of `openRefunds`. Never send a refund again that LND knows. If it [failed for good](#failed-payouts), record that, and approve a new one. |
| An entry in `laterPayments` | A paid invoice collected more. This is a claim of its own with the same two stages, whatever the stage of its order is. Approve its refund with the reason `paid-again`. |
| `inconsistent` | Stop and investigate. No sequence of journal calls should produce this. |
| Provider account `held` | Finish the one open operation first. If another block holds its account height, use `recordSupersededOperation()`. |
| Order in `openInvoices` | Observe its invoice until LND reports it as settled or canceled, even after the quote expired. A late payment is recorded only when it is observed. An order whose cancellation was recorded by mistake returns to the list when its invoice is seen open. If LND has no such invoice, see [what to set up](draft-0.5-lnd-regtest.md#what-an-operator-has-to-set-up). |
| `settlement-time` from the Lightning observer | Repeat the observation first, because a Lightning clock that runs ahead clears by itself. If the conflict stays, confirm that the invoice belongs to the order and repeat the observation with a `timeApprovalId`. The payment is then refunded and not delivered. |

A call that starts an operation names the reason when it refuses. `beginFulfillment()` returns it as `status`. `beginCancellation()` and `beginReturnReceive()` set a field with that name.

| Reason | Next step |
| --- | --- |
| `account-held`, `accountHeld` | Another operation has no known outcome yet. Finish that one first. |
| `plasma-unavailable`, `plasmaUnavailable` | The block was built for a price below the current one or above the ceiling, the account has too little Plasma, or the view of the account is outdated. Build the block for the current price and frontier and begin again. |
| `frontier-unobserved`, `frontierUnobserved` | The account frontier is missing or below a recorded block. Wait until the node has caught up. If a [rollback](#after-a-rollback) removed the block, publish it again or take its height with another one. |
| `heightTaken` | Another block stands behind the CancelFuse, often the receive of another wallet. Once it is 30 momentums deep, close the height with `recordSupersededOperation()` for `Receive`, even though no receive was started. Then record the receive of that wallet or start an own one. |
| `observationUnverified` | The facts are missing, outdated or do not prove this step. Observe again. |
| `refundReplaced` | The recorded receive belongs to an older refund. [Replace or close it](#after-a-rollback). |
| `fusion-price-held` | The task price is unknown or above the ceiling. Begin again when it fits. |
| `delivery-timeout` | The deadline has passed. Record the claim with `recordDeliveryTimeout()`. |

After a crash during a write, open the journal once before reading a report. The report uses a read-only connection, which cannot roll the interrupted write back.

`reserved`, `released`, `recovered` and `compensated` need no other step for the order itself. `compensationPaid` adds up all money that customers collected as refunds. Its count holds the closed claims, except later payments that were closed by recorded parts alone. `expireQuote()` or the next quote releases an expired reservation, and `recordCanceledInvoice()` releases one whose invoice can no longer be paid.

### Failed payouts

A refund can fail, for example without a route or when its invoice expired. `observeCompensation()` with the state `failed` closes that payout and opens the claim for one new approval. The failed payout and its approval cannot be used again.

Record a failure only when the payout can never succeed. The [refund reader](qsr-checkout-profiles/lnd-payout.mjs) asks LND and follows these rules:

| Answer of the reader | Meaning and next step |
| --- | --- |
| `payout-confirmed` | The customer collected the approved amount, and the preimage fits. The claim is closed. |
| `payout-partly-paid` | LND reports `SUCCEEDED`, but a part failed, for example when its channel closed. The customer may still have collected that part, so nothing is recorded. [Ask what arrived](#refunds-that-arrived-in-part). Once that is recorded, the answer carries it as `recordedMsat`. |
| `payout-in-flight` | Wait. Only the `status` of the payment counts, never its `failure_reason`. A refund that ran into its time limit can still succeed, and then [LND shows both](draft-0.5-lnd-regtest.md#refunds). |
| `payout-failed-waiting` | LND reports `FAILED`, so [no HTLC is in flight and none was settled](https://github.com/lightningnetwork/lnd/blob/116a9f6049b8d537ed6d0cfb04336501b7daf447/payments/db/payment_status.go#L206-L230). But LND [allows a failed payment to be tried again](https://github.com/lightningnetwork/lnd/blob/116a9f6049b8d537ed6d0cfb04336501b7daf447/payments/db/payment_status.go#L75-L77). Never do that. No other refund can be approved until one minute after the invoice has expired and one minute after the reader first saw the failure. The journal keeps that time through a restart. |
| `payout-failed` | The failure is recorded, and the claim is open for one new approval. The customer can still have been paid if a channel between other nodes closed, which the provider's node does not show. The provider then pays only once. If the customer reports that, [record it](#refunds-that-arrived-in-part) before another refund is approved. |
| `payout-failed-channel-closed` | A channel of the node closed since the refund invoice was checked, so the customer [may have been paid](draft-0.5-lnd-regtest.md#refunds) although LND reports a failure. Nothing is recorded. [Ask what arrived](#refunds-that-arrived-in-part). |
| `payout-unknown` | LND does not know the payment. An open refund was never sent, its request is still on its way, or LND lost it before the reader saw it. See [when to send it](#a-refund-after-a-restart). If it is certain that it was never sent and its invoice has expired, record the failure with `observeCompensation()`. |
| `payout-forgotten` | The reader saw this payment in LND before, and now LND does not know it. It was deleted, or another node answers. Nothing is recorded. Never send it again. Look first on the node that sent it. If the payment is lost there, [ask what arrived](#refunds-that-arrived-in-part). |
| `refund-invoice-missing` | LND reports `FAILED`, but the open refund was approved without its invoice, for example before v30. Nothing is recorded. [Add the invoice](#a-refund-after-a-restart). |
| `payout-conflict` | A refund that is not the open one was paid or is on its way, LND shows more for a former one than was recorded and can still be recorded, or LND reports a paid one as failed. Stop and compare LND's payments with the journal. The customer may be paid twice. Do not approve another refund before that is clear. If a former refund arrived and less is still owed than it paid, use `recordPartialPayout()` with what is still owed, plus what was already recorded for this refund. This closes the claim, and the surplus is a loss that the journal does not show. |
| `invalid-observation` | The answer does not fit the approval, for example because the refund invoice asked for another amount. Nothing changes in the journal, and the operator has to look into it. |

Check the refund invoice with `checkLndFixtureRefundInvoice()` before `beginCompensation()`. It refuses another amount, a reusable (AMP) invoice, one that LND already knows, and one that expires in less than five minutes or more than 25 hours. Its answer holds the `payoutId` and the `refundInvoice`. Pass both to `beginCompensation()`. It refuses an invoice of another refund, and one for another amount than is owed now.

### A refund after a restart

The journal keeps the refund invoice with the approval: its text, its expiry and the channels that were closed at the check. So a new process needs no notes of an old one. Pass each entry of `openRefunds` to the reader. If the answer is `payout-unknown`, the refund may never have been sent. Send it only if all of this holds:

- The reader asks the node that sends the refunds, no payment was ever deleted from it, and it was not restored from a backup.
- The invoice is still valid.
- The [other rules for sending](draft-0.5-lnd-regtest.md#what-an-operator-has-to-set-up) are met.

If the invoice has expired, see `payout-unknown` in the table above. If anything else is in doubt, ask the customer first. A refund that LND has forgotten would fail when it is sent again, because the customer's node refuses a paid invoice. It would then look like one that never arrived, and the customer would be paid twice.

Send the `refundInvoice.paymentRequest` that `readPayoutStatus()` returns, and run the reader right after it. The journal knows that a refund was sent only from the reader. If an earlier request was only slow, LND refuses one of the two, because it [starts no payment twice](https://github.com/lightningnetwork/lnd/blob/116a9f6049b8d537ed6d0cfb04336501b7daf447/payments/db/payment_status.go#L57-L83) unless the first one failed.

Once the reader sees the payment in LND, or the refund has an outcome, the journal removes the text. Nobody can send that refund again from there. An invoice names the customer's node, so [keep the journal private](../docs/architecture.md).

A refund that was approved without its invoice, for example before v30, cannot be sent from the journal, and the reader cannot record its failure. Read the invoice with `readLndFixtureRefundInvoice()` and repeat the approval with the same fields and the `payoutId` and `refundInvoice` of the answer. `readPayoutStatus()` returns the original `approvalId` and `destination`. If the text of the invoice is lost, LND shows it as the `payment_request` of the payment. Nobody knows any more which channels were closed before that refund, so every closed one leaves a failure to the operator. The journal also does not know whether the reader saw such a refund before its invoice was added. An invoice that names no amount or still lives for more than 25 hours is refused, and the outcome has to be recorded by hand.

### Refunds that arrived in part

LND cannot say for certain what a customer collected once a channel closed. Wait until the closing is resolved, then ask the customer.

| The customer collected | Record |
| --- | --- |
| Nothing | The failure, with `observeCompensation()` and the state `failed`. |
| A part | The amount, with `recordPartialPayout()` and a new `decisionId`. The rest stays owed and can be approved once more. |
| Everything | The payout as `confirmed`, with `observeCompensation()`. |

Record nothing while the refund can still be on its way. Neither LND nor the customer's node may show it as pending, and "nothing" counts only one minute after the refund invoice has expired. The journal refuses it before that. If it does not have the invoice, wait that long yourself.

Both of the last two need a `receiptId`. It is the preimage of the refund, encoded with `lndFixturePaymentId()`. The reader returns it if LND knows it. Otherwise ask the customer for it, and check that its SHA-256 is the payment hash.

Once this is recorded with `recordPartialPayout()`, the operator's word counts, whatever LND says about this refund. A program may still hold an older answer, so the journal lets only another decision change this one. If the reader then shows a higher `collectedMsat` than `recordedMsat`, clear that up before you approve the rest. If the difference can no longer be recorded, for example because the rest is already approved with another refund, the reader reports `payout-conflict` instead.

A refund that was recorded as failed or in part can turn out to be wrong. Record what is true:

- **More or less arrived:** use `recordPartialPayout()` with a new `decisionId`, also if it was everything.
- **Nothing arrived, although a part was recorded:** use `recordPartialPayout()` with the amount 0. The refund then counts as failed.

This works only while no other refund of the claim is approved, because the amount of an approved refund is fixed. Otherwise the journal reports a conflict. If the other refund fails, the first one can be recorded again. A refund that was confirmed cannot be corrected, and neither can one of the order's own claim whose rest was already paid. If less arrived than such a record says, the journal has no place for the difference, so note it and pay it by hand.

### Open design limits

These behaviors are known. Each needs a decision before a funded trial.

- Quotes need no payment or proof of control. An unpaid quote can fill a reservation slot, or block the same beneficiary's quote for the same incoming send, until it expires. A gateway must limit quote requests.
- An excess can be too small to pay out. The policy `minRefundMsat` keeps a smaller one, and the report shows it as `keptExcess`. The default is 0, so every excess is owed. It is fixed when the journal is created, so an upgraded journal keeps 0. It covers only the excess of a delivered order. The rest of a partial refund and a later payment stay owed, however small they are. A provider that sets it has to say so in the offer.
- The observer stops reading an invoice once its settlement is recorded. LND v0.22 refuses an ordinary second payment, but [collects one that carries the preimage](draft-0.5-lnd-regtest.md#what-lnds-answers-do-not-make-obvious). `findLaterPayment()` reports it, but only if an operator asks. How long and how often to ask is open.
- Lateness follows the first verified observation. An observer outage can make a Fuse that landed on time refundable.
- The journal shows which deliveries nobody has checked again yet, but it does not insist on that check. Without an anchor reader it cannot record one. A single observer that skips it can cancel a moved Fuse too early. The contract rejects that, and the cancellation has to be closed and started again.
- A Fuse that the account chain includes but the contract rejects stays unresolved, because its refund still has to be received. The released [contract](https://github.com/zenon-network/go-zenon/blob/e8986a63f164259053e0342ceaf9a68cb85d649e/vm/embedded/implementation/plasma.go#L47-L50) rechecks a Fuse only for what the [node checks on the send](https://github.com/zenon-network/go-zenon/blob/e8986a63f164259053e0342ceaf9a68cb85d649e/vm/vm.go#L138-L142), so a valid Fuse should not fail there.
- A node that follows a losing branch for more than 30 momentums has to be resynced by hand, and what it confirmed was wrong. Paired observers catch this only if their nodes are independent. A lot whose return was wrong may already be sold again, and the available stock is then negative until the refund is back.
- The readers of one journal should ask the same node. If several nodes stand behind a reader, one on a losing branch can make a CancelFuse look due too early. The contract then rejects it, and it has to be closed and started again.
- If a Fuse disappears after the excess of its payment was approved or paid out in full, the journal cannot close the order, and the operator has to refund the price by hand. An excess is approved on the record of `recordFinalFuse()` alone if no current block is passed, even if the Fuse is gone by then. This takes such a losing branch, or an approval from before v20, when an excess did not wait for a final Fuse.
- The provider account must have one writer. The journal can adopt another wallet's receive of a refund, but not another writer's cancellation of a sold lot.

## Reproduce the two fixtures

The Go tests use in-process mock state and deterministic fixture accounts. The retained run used Go 1.27.2 on macOS arm64, Clang, a local SDK, existing offline module inputs and a source overlay bound to the pinned Git tree. For an independent check, use an isolated checkout at [go-zenon e89f91f](https://github.com/zenon-network/go-zenon/tree/e89f91f68b922a65370b7ffd9cfe860045a99b29) with the same toolchain profile. Copy the four included Go test files into a fresh vm/embedded/checkoutfixture package. Confine temporary files and the writable build cache to the chosen workspace and deny network access.

From the root of that checkout, set CHECKOUT_VERIFY to the absolute path of the included verify.py and use a shell with pipefail. The pipeline checks the passing test and package records and compares the normalized output with the supplied SQLite replay input.

    set -o pipefail
    GOENV=off GOFLAGS= GOWORK=off GOTOOLCHAIN=local CGO_ENABLED=1 \
      GOPROXY=off GOSUMDB=off GOVCS='*:off' GOAUTH=off \
      go test -json -count=1 -p=2 -mod=readonly -vet=off -buildvcs=false -trimpath \
      -ldflags='-s -w' -timeout=300s -run '^TestCheckoutProviderNativePlasma$' ./vm/embedded/checkoutfixture \
      | python3 -B "$CHECKOUT_VERIFY" --check-go-output

The linked replay uses the supplied [normalized Go transcript](fixtures/provider-vm.json), a 5-sat fixture invoice and a simulated publisher. The recorded Node v26.5.0 capture used its original dependency pins. Use Node.js 22.23.5 to run the current packaged replay. In an owned writable directory, supply provider-vm.json and the two empty regular files provider-vm-replay.sqlite and provider-vm-replay.sqlite-journal. Run from the supplement directory with network access denied. Node 22 emits an experimental notice for the built-in SQLite module.

    SPV_TASK_SCRATCH="$CHECKOUT_REPLAY_DIRECTORY" node --test --test-reporter=tap qsr-checkout-native/qsr-provider-vm-replay.test.mjs

## Packaged test coverage

| Check | Scope |
| --- | --- |
| Discovery intake | Four cases, including the CLI stderr check, run with Node 22's SQLite module disabled. |
| Exposure | Five cases with SQLite disabled cover verified duration, unresolved lower bounds, journal release, invalid traces and CLI refusal. |
| LND lookup | Eight cases cover the creation second, a stale second, exact millisecond validation, SQLite reopen, first observation at expiry, unpaid, pending and canceled invoices, pending duplicates, canceled invoices that kept part or all of the price, and a second payment after the settlement. |
| Recorded LND answers | Fifteen cases replay what real LND nodes answered in the [regtest trial](draft-0.5-lnd-regtest.md): paid, split, late, excess, unpaid and canceled invoices, payments that lost a part after the preimage was released, and the refunds of four claims. |
| LND refunds | Fifteen cases cover the reader on a small ledger without the journal, a ledger that breaks its rules, the refund of a later payment, a restart before and after a refund was sent, a payment that LND has forgotten, an invoice that does not fit its approval or is added later, one that arrived although it was recorded as failed, the check of a refund invoice, a failure beside a closed channel, paid, failed, unknown and unfinished refunds, a success beside the reason of a failure, a success that lost a part, a failed refund whose invoice can still be paid, answers that do not fit the approval, and refunds that were paid after a recorded failure or beside another one. |
| Lightning checkout accounting | Twenty cases cover invoice constraints, overpayment within and beyond the BOLT 4 bound, payment windows, approved time conflicts, expiry, timeout, claims beside unresolved or late work, clock skew in both directions, compensation identities, failed and partial payouts, later payments and their refunds, corrected outcomes, the smallest refund, and SQLite upgrades from v12, v18 and v26. |
| Zenon Plasma controls | Nine cases cover price ceilings and recovery, task price rounding and lot limits, timeout of a Fuse that never received signing authority, retained holds and repeatable publication once it did, holds when it is not recorded, priced task checks, settled invoice replay after a delivery shortfall, buyer receive and reconciliation, and provider schema upgrade. |
| Journal guards | Eight cases cover quote admission and its limits, required readers, blocks that are replaced before signing, single-use signing grants and payloads, reclaim eligibility, return identity reuse, a process that another version overtakes, and observer agreement. |
| Superseded operations and rollbacks | Thirty-two cases cover the required depth and account height, paired observers, retained claims, restarted cancellations and receives, adopted receives, and upgrades from v14, v15 and v17. They also cover a Fuse that moves or disappears after its delivery, the record that it is final, a return that waits for its final receive or is undone, account heights that a recorded block keeps, an excess that waits for a final Fuse, a rejected or early cancellation, outdated and lagging account frontiers, settlements without a deadline, a clock that steps back, contract facts from a single observer, recovery blocks that are replaced before signing, and a closed order that must not start again. |
| Concurrent replicas | One case lets three worker threads request the same quote, settlement, Fuse, signing grant, publication, timeout and refund at the same moment. Exactly one may win each authority. A signing grant races with the replacement of the same block, and a failed payout with the next approval. The threads also open and upgrade an older journal while another writer holds it. |
| Random journal histories | Five cases run 16 seeded histories that interleave orders with foreign account blocks, chain rollbacks, Plasma price moves, lost replies, failed and partial payouts, refunds that arrive after all, second payments, clock jumps and reopens on two replicas, with and without paired observers and receive authority. After every step a small model checks payments, claims, refunds, lots, the account hold and the list of open orders. No lot may be sold twice, and no account height may be granted twice. Every history must then wind down to an idle account with all stock returned. Set `JOURNAL_HISTORY_OFFSET` to explore other seeds. |
| Linked SQLite replay | One case exercises the original commitment and the changed receive frontier using the supplied Go transcript. |
| Provider VM | One manually runnable Go mock case with pinned source and separate toolchain requirements. |

The [verification workflow](../../../.github/workflows/verify.yml) checks both manifests and both discovery offer pins, and runs all 124 Node cases on pushes and pull requests. A last step compares the number of passed cases with the [recorded count](evidence.json) and refuses a test file without any test, so a suite cannot drop out unnoticed. Every run also explores 64 random histories on new seeds. It derives each offer pin from the card's exact bytes and checks it against the expected digest. The workflow pins Node.js 22.23.5 and prepares empty scratch files for the SQLite cases. The SQLite suite permits the exact built-in SQLite notice. All other Node warnings fail the check.

| Component | Coverage boundary |
| --- | --- |
| [Lightning checkout corpus](qsr-checkout-profiles/lnd-checkout-core.test.mjs) | Service-neutral settlement, timeout, compensation and replay scenarios for a future L402 service. It currently exercises the shared fixture journal without Zenon observers or a native VM. |
| [Zenon Plasma controls](qsr-checkout-journal/zenon-plasma-controls.test.mjs) | Synthetic pricing, Fuse authority, reclaim and buyer receive facts. The linked SQLite test separately replays the historical Go transcript. |
| [Agent discovery card](draft-0.5-discovery-offer-agent.md) | Separate multi-operation cohort. The card describes a proposed L402 flow and supplies no transport, agent execution or demand evidence. |

The [machine-readable evidence](evidence.json) identifies the earlier recorded campaign, profile and recovery runs separately. Their original suites and dependency pins belong to the recorded execution scope. The included replay uses the normalized transcript with the current packaged source. Runtime deployment, customer demand, elapsed provider recovery and operator acceptance are separate study gates.

## Verify the snapshot

From the repository root, run the included [Python verifier](verify.py). It checks file sizes and SHA-256 hashes against the core study and fixture manifests. It also checks the fixed offer, that every packaged test file belongs to a CI suite, and consistency between the recorded Go and SQLite inputs, including the shared input of the earlier recovery runs. The version and date of the LND trial have to match its recorded answers. The fixture checks cover the three signed Plasma charges, the one-unit-short refusals and the QSR inventory hold. The runtime reproduction commands are in the preceding section.

```sh
python3 -B studies/resource-checkout/draft-0.5/verify.py
```
