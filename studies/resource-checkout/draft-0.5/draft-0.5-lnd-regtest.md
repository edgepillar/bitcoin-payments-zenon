# The Lightning side against real LND nodes

Trial on 24 December 2026 with LND v0.22.0-beta | Prepared by edgepillar

So far the [LND adapter](qsr-checkout-profiles/lnd-lookup.mjs) had only seen answers that we wrote ourselves. This trial runs it and the journal against three real LND nodes. They share a private Bitcoin test network (regtest) on one computer, so no real money is involved.

**Result:** the adapter never counted money that LND had not collected, and needed no change. Refunds are the weak side. Several situations can lead to a second refund, so there is now a [reader for refunds](qsr-checkout-profiles/lnd-payout.mjs) and a list of what an operator has to set up.

## Customer payments

The price is 500 sats in every case. The provider has one channel to the customer and one to a third node, so a payment can arrive in two parts.

| Case | LND's last answer | What the journal does |
| --- | --- | --- |
| Exact amount, in one or two parts | `SETTLED` | Delivers |
| 750 sats | `SETTLED` | Delivers and owes back 250 sats afterwards |
| 1,500 sats | `SETTLED` | Refunds everything |
| 1 msat below the price | `OPEN`, because LND refuses the payment | Waits |
| Paid after the quote expired | `SETTLED` | Refunds |
| Never paid, or one part never came | `CANCELED` once the invoice expires | Closes the order |
| Held and then canceled by the provider | `CANCELED` | Closes the order |
| The invoice was never created | No such invoice | Waits |

In four more cases the customer's node went away just before the provider released the preimage, and then closed its channel. Until now the handling of these cases rested only on reading LND's source.

| Case | LND's last answer | What the journal does |
| --- | --- | --- |
| 200 of 500 sats lost | `CANCELED`, 300 sats kept | Refunds 300 sats |
| 100 of 600 sats lost | `CANCELED`, 500 sats kept | Refunds 500 sats, because the quote has expired by then |
| Everything lost | `CANCELED`, nothing kept | Closes the order |
| Collected on the chain | `SETTLED` | Refunds, because the quote has expired by then |

- **These cases end long after the quote.** LND [waits for three to six blocks](https://github.com/lightningnetwork/lnd/blob/116a9f6049b8d537ed6d0cfb04336501b7daf447/lnwallet/confscale_prod.go#L8-L26) after a channel closes, depending on its size. That is half an hour or more on the real chain. If the answer came before the quote expired, the journal would deliver in the second and fourth case.
- **Small lost parts go to the miners.** Such a part is too small for an own output in the closing transaction, so it becomes part of the fee. When everything is lost, the customer has paid 500 sats and gets neither the service nor a refund, because the provider received nothing.

## What LND's answers do not make obvious

- **`ACCEPTED` can mean two things.** Either the payment is only held and can still be canceled, or the preimage is out and the money is on its way. By default LND [shows both the same way](https://github.com/lightningnetwork/lnd/blob/116a9f6049b8d537ed6d0cfb04336501b7daf447/lnrpc/invoicesrpc/utils.go#L337-L349). The field [`preimage_released`](https://github.com/lightningnetwork/lnd/blob/116a9f6049b8d537ed6d0cfb04336501b7daf447/lnrpc/lightning.proto#L4156-L4166) tells them apart, and so does the option `--invoices.usestatuspendingsettle`. The adapter waits in both cases.
- **A preimage does not prove that the provider was paid.** Where everything was lost, the provider had released the preimage and got nothing.
- **The customer knows first.** The customer's node reported success 0.3 to 0.6 seconds before the provider's node reported `SETTLED`, in ten payments. An idle computer was faster, and a busier one took longer. A payment in the last moment of a quote can therefore end as a refund.
- **A lookup shows the preimage of an unpaid invoice.** Even a credential that can do nothing else gets it. This is more than a leak. A node on the payment's way that knows the preimage can keep the money, while the customer's node reports success. A separate check with these nodes confirmed that.
- **A paid invoice can be paid again.** LND refuses an ordinary second payment. If the payer has the preimage and sends it along, LND collects the money, even though it was not told to accept such payments. The journal no longer looks at a paid invoice. `findLaterPayment()` does, and it found the second payment in the trial. The journal can then record it as owed.
- **LND does not limit overpayment to twice the price.** It accepted three times the price. The limit is a rule of the journal.
- **The total of a canceled invoice is no evidence.** After the provider canceled a held payment, LND still showed 500 sats as paid although it had returned them. The adapter counts only the parts that are `SETTLED`.

## Refunds

The provider paid refund invoices of the customer.

| Case | What LND said |
| --- | --- |
| Never sent, or the invoice had expired | LND does not know the payment |
| Paid, then deleted from LND | The same, as if it had never been sent |
| Paid, then sent again | `invoice is already paid` |
| Failed, then sent again | The second attempt **paid** |
| Provider's node restarted while the payment was on its way | `IN_FLIGHT`, a second attempt was refused, and the first one paid later |
| Time limit reached while the customer's node held the payment | `IN_FLIGHT`, and a second attempt was refused |
| The same payment, accepted by the customer later | `SUCCEEDED`, and moments later also `FAILURE_REASON_TIMEOUT` |
| The same payment, rejected by the customer later | `FAILED` |
| 500 sats sent in two parts, and the channel with 200 of them closed | `SUCCEEDED`, although the customer collected only 300 sats |
| 300 sats collected by the customer while the provider's node was off, and the channel closed before it learned the preimage | `FAILED`, although the customer collected everything |

Several of these rows can mislead a program into paying twice or too little:

- **A success with the reason of a failure.** A program that reads `failure_reason` would call a paid refund failed. The new reader goes by `status`, the collected parts and the preimage.
- **A success that is not complete.** The amount of a payment is only what was asked for. The reader adds up the parts that succeeded and reports `payout-partly-paid` if something is missing. The customer may still have collected the missing part, as the case after the next one shows.
- **A failure that is not final.** Whoever controls the node can send a failed payment again. The reader therefore opens the claim for another refund only one minute after the refund invoice has expired. Until then it reports `payout-failed-waiting`.
- **A failure that is wrong.** If a channel closes while a refund is on its way, the customer may have been paid although LND reports `FAILED`. LND's answer does not show it. If it was a channel of the provider and the part was too small for an own output in the closing transaction, the provider's money is gone, and a second refund costs it again. Otherwise the money comes back to the provider, and a node in between bears the loss. The reader compares the closed channels with those before the refund. If there is a new one, it reports `payout-failed-channel-closed` and leaves the claim to the operator. A separate check showed that LND can report the failure a few milliseconds before it lists the channel. So the reader also waits for one minute after it first saw the failure. It cannot see channels between other nodes.
- **A payment that LND has forgotten.** LND's answer is the same as for a refund that was never sent. The journal remembers whether the reader ever saw the payment. If it did, the reader reports `payout-forgotten`, otherwise `payout-unknown`. It changes nothing in both cases.

If a refund turns out to be paid beside another one, the reader reports `payout-conflict`.

Four claims from the trial went through the reader on the real nodes. The journal was opened again for every look at a refund, as after a restart. The 1,500 sats were refunded in the second attempt, after the customer had canceled the first invoice. The second attempt ran into its time limit and still succeeded. A claim of 500 sats was refunded over the other channel. The other two are the last two rows of the table. The reader left both claims to the operator, the last one even after the invoice had expired.

## What LND's tracker already had

We searched it on 26 December 2026, after the trial. Several of these points had been reported before:

| Point | Earlier report |
| --- | --- |
| A success with the reason of a failure | [#8884](https://github.com/lightningnetwork/lnd/issues/8884), open since 2024. LND's developers call it expected and [advise to go by `status`](https://github.com/lightningnetwork/lnd/issues/8884#issuecomment-2753345520). It also happens with `FAILURE_REASON_CANCELED`, and [#11829](https://github.com/lightningnetwork/lnd/issues/11829) reported it again in December 2026. |
| A payment on its way that looks failed | [#7621](https://github.com/lightningnetwork/lnd/issues/7621), closed as a misunderstanding. One user reported that a second attempt only said the invoice had expired. The user then paid back another way, and the first attempt completed later. |
| The preimage of an unpaid invoice | [#11196](https://github.com/lightningnetwork/lnd/issues/11196), open. According to its author, LND's security team does not see a security issue, because it takes a credential in the first place. |
| The total of a canceled invoice | [#9436](https://github.com/lightningnetwork/lnd/issues/9436), open since 2025 |
| No limit on overpayment | [#7634](https://github.com/lightningnetwork/lnd/issues/7634), open since 2023. The rule in BOLT 4 is only a recommendation. |
| A paid invoice that is paid again | [#2208](https://github.com/lightningnetwork/lnd/issues/2208) from 2018 and [#6791](https://github.com/lightningnetwork/lnd/issues/6791) from 2022, both closed. Payments without the secret of the invoice could do that. LND has refused them since invoices require it, unless the preimage comes along as in this trial. |

We found no report of a second payment through the preimage, nor of the two refunds with a closed channel: the success that is not complete, and the failure although the customer collected everything. That does not make them new, and it does not mean that LND is wrong. Both lost parts were too small for an own output in the closing transaction. LND [fails such a part at once](https://github.com/lightningnetwork/lnd/blob/116a9f6049b8d537ed6d0cfb04336501b7daf447/contractcourt/channel_arbitrator.go#L1903-L1907), and its code says so. Nothing on the chain could show later whether the customer collected it.

## Review the refund reader without Zenon

The reader needs neither the journal nor anything from Zenon. It is one [file of about 200 lines](qsr-checkout-profiles/lnd-payout.mjs) with three short ones beside it: the [limits](qsr-checkout-journal/refund-rules.mjs), the [reading of numbers](qsr-checkout-profiles/lnd-values.mjs), and the [names in the fixtures](qsr-checkout-journal/fixture-profiles.mjs), where only `network` and `receiver` matter here. The tests wrap each answer of LND with these two names, for example as `{ network, issuer, payment }`. The reader asks its ledger for three things:

| Call | What it is for |
| --- | --- |
| `readPayoutStatus()` | What was approved, what is recorded, how much more can still be recorded (`recordableMsat`), when the refund invoice expires, which channels were closed before the refund, and since when it is seen as failed |
| `notePayoutSeen()` | To save that LND knew the refund, so that nobody sends it again, and when it failed first. A new attempt clears that time. |
| `observeCompensation()` | To record a success or a final failure. If an operator has recorded another amount with `recordPartialPayout()` in the meantime, the journal keeps it and answers with a `PayoutDecidedError`. |

This describes the reader for a review. It is no specification for a ledger of your own. The reader accepts only a payment of the approved amount and stops at a missing expiry, but it relies on the ledger for the rest. For example, a claim must never have two approved refunds at a time, a refund must be sent only once, and a success that shows up after a recorded failure must still count, unless an operator has decided otherwise. The [journal](qsr-checkout-journal/journal.mjs) does that, and its [rules for failed refunds](README.md#failed-payouts) say what an operator has to do. Two of the [packaged cases](qsr-checkout-profiles/lnd-payout.test.mjs) run the reader on a small ledger in memory, which leaves these rules out.

One question we cannot answer ourselves: when does an operator of LND treat a refund as failed for good? [Answers are welcome in issue #41](https://github.com/edgepillar/bitcoin-payments-zenon/issues/41).

## What an operator has to set up

1. **Create the invoice first and record the quote second.** Show the invoice to the customer only after both. If the process stops in between, an invoice is left that nobody knows, and it expires. In the other order an order can be left without an invoice, and it stays in `openInvoices` for good. If it is certain that no invoice was ever created, close such an order with `recordCanceledInvoice()`. A refused quote leaves an unused invoice too, so limit quote requests first.
2. **Let the invoice expire before the quote.** The quote can end early because of the task deadline, so work out the invoice's expiry from the same deadline. The margin has to cover the difference between LND's clock and the journal's, and the time to collect and observe a payment that arrives last. It cannot cover a restart of LND. A payment that is delayed by one becomes a refund.
3. **Never delete payments from LND, and look refunds up on the node that sent them.** Otherwise a paid refund looks like one that was never sent. Use one journal per LND node. Two journals can approve the same refund invoice, LND pays it once, and both claims are closed.
4. **Send a refund in one part.** With `max_parts` set to 1 it cannot be paid in part. Set a fee limit too, because the customer's invoice can influence the route. If the reader reports `payout-partly-paid` or `payout-failed-channel-closed`, [ask the customer what arrived](README.md#refunds-that-arrived-in-part). The journal can record a part, and the rest stays owed. A customer can still be paid twice if a channel between other nodes closed. The provider then pays only once.
5. **Do not let LND delete canceled invoices.** With `--gc-canceled-invoices-on-startup` or `--gc-canceled-invoices-on-the-fly` LND forgets unpaid invoices, so their orders can stay open in the journal. Invoices that had collected money were kept.
6. **Check a refund invoice before you approve it.** LND pays whatever the invoice asks for, and the journal cannot close a claim with another amount. `checkLndFixtureRefundInvoice()` refuses another amount, a reusable (AMP) invoice, one that LND already knows, and one that expires in less than five minutes or more than 25 hours. Pass the `payoutId` and the `refundInvoice` of its answer to `beginCompensation()`. The journal keeps the invoice, so send the text that [it returns](README.md#a-refund-after-a-restart), which is exactly the one that was checked.
7. **Send a refund only while the node's channels are active.** In an earlier run, which is not part of the record, LND had just restarted and marked a refund as failed at once, because its channel was not ready. Reconnecting can take minutes.
8. **Give the observer a credential that can only look things up.** LND can create one for `uri:/lnrpc.Lightning/LookupInvoice`. A payment with it was refused, and so was the lookup of a refund. For refunds the readers also need `TrackPaymentV2` of `routerrpc.Router`, and `DecodePayReq`, `PendingChannels` and `ClosedChannels` of `lnrpc.Lightning`. Treat the credential and every answer as secret, and remove `r_preimage` at once.
9. **Go by LND's message when something is missing.** Only `unable to locate invoice`, `there are no existing invoices` and `payment isn't initiated` mean that. An unknown path also gives HTTP 404 with code 5. If an invoice that was created is missing, stop: the observer may ask the wrong node, or the node lost its data.
10. **Keep observing after a channel closes.** Larger amounts can take until their time lock ends, which is hours or days.
11. **Look for later payments of paid invoices from time to time.** `findLaterPayment()` reports money that the journal does not know yet, and `recordLaterPayment()` records it as owed. Approve its refund with the reason `paid-again`.

## Limits

- One LND version on one computer, with three nodes and no load. The times say nothing about the public network.
- The cases with a lost channel used hold invoices, so that the release could be timed. For an ordinary invoice LND releases the preimage by itself as soon as all parts have arrived.
- The lost parts of customer payments had 100 to 250 sats, and those of refunds 200 and 300. Larger ones were checked separately and are not part of the record. The customer took back 20,000 and 50,000 sats on the chain after the time lock, and LND and the journal behaved the same way. A refund of 20,000 sats was reported as `FAILED` although the customer had collected it.
- On the real chain, LND may not collect 500 sats from a closed channel, because the fee can be higher.
- The adapter and the reader take one node's answer as the truth. They have no connection code of their own, and nothing here was reviewed by an independent person.

## Repeat the trial

The [script](lnd-regtest.mjs) needs Node.js, `bitcoind` and the LND program. It starts everything on 127.0.0.1 in a new directory, stops it at the end and takes a few minutes. The recorded run used Bitcoin Core v32.1.0 and the [official LND release](https://github.com/lightningnetwork/lnd/releases/tag/v0.22.0-beta).

```sh
node lnd-regtest.mjs /path/to/lnd /path/to/new-directory
```

The [recorded answers](fixtures/lnd-regtest.json) hold only the fields that the readers use and the few that explain them. The preimages of customer payments were removed. Those of the refunds are the receipts, and they are worthless outside this test network. Real ones [must stay private](../docs/architecture.md). A [packaged test](qsr-checkout-profiles/lnd-regtest.test.mjs) replays the answers in every CI run.
