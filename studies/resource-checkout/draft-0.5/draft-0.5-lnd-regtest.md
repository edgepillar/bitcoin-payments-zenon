# The Lightning side against real LND nodes

Trial on 24 December 2026 with LND v0.22.0-beta | Prepared by edgepillar

So far the [LND adapter](qsr-checkout-profiles/lnd-lookup.mjs) had only seen answers that we wrote ourselves. This trial runs it and the journal against three real LND nodes. They share a private Bitcoin test network (regtest) on one computer, so no real money is involved.

**Result:** the adapter handled every answer correctly and needed no change. The trial also showed several things about LND that an operator has to know and that this study did not mention. One of them could lead to a second refund, so there is now a [reader for refunds](qsr-checkout-profiles/lnd-payout.mjs) as well.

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
| 200 of 500 sats lost with a channel | `CANCELED`, 300 sats kept | Refunds 300 sats |
| 100 of 600 sats lost with a channel | `CANCELED`, 500 sats kept | Delivers, because the price was collected |
| Everything lost with a channel | `CANCELED`, nothing kept | Closes the order |
| Collected on the chain after the channel closed | `SETTLED` | Delivers |
| The invoice was never created | No such invoice | Waits |

The four cases with a lost channel are the hard ones. The customer's node went away just before the provider released the preimage, and then closed the channel. Until now this handling rested only on reading LND's source.

## What LND's answers do not make obvious

- **`ACCEPTED` can mean two things.** Either the payment is only held and can still be canceled, or the preimage is out and the money is on its way. By default LND [shows both the same way](https://github.com/lightningnetwork/lnd/blob/116a9f6049b8d537ed6d0cfb04336501b7daf447/lnrpc/invoicesrpc/utils.go#L337-L349). The field [`preimage_released`](https://github.com/lightningnetwork/lnd/blob/116a9f6049b8d537ed6d0cfb04336501b7daf447/lnrpc/lightning.proto#L4156-L4166) tells them apart, and so does the option `--invoices.usestatuspendingsettle`. The adapter waits in both cases.
- **A preimage does not prove that the provider was paid.** In the case where everything was lost, the preimage was released and the provider got nothing. A customer who shows a preimage may have paid nothing.
- **The customer knows first.** The customer's node reported success 0.4 to 0.8 seconds before the provider's node reported `SETTLED`, in ten payments. With more load on the computer it took up to 1.6 seconds. A payment in the last moment of a quote can therefore end as a refund.
- **LND does not limit overpayment to twice the price.** It accepted three times the price. The limit is a rule of the journal.
- **The total of a canceled invoice is no evidence.** After the provider canceled a held payment, LND still showed 500 sats as paid although it had returned them. The adapter counts only the parts that are `SETTLED`.
- **A lookup shows the preimage of an unpaid invoice.** Even a credential that can do nothing else gets it. Whoever sees it can claim to have paid.

## Refunds

The provider paid refund invoices of the customer. This checks the [rules for failed payouts](README.md#failed-payouts).

| Case | What LND said |
| --- | --- |
| Never sent, or the invoice had expired | LND does not know the payment |
| Paid, then sent again | `invoice is already paid` |
| Failed, then sent again | The second attempt **paid**, so a failed refund must never be sent again once another one is approved |
| Provider's node restarted while the payment was on its way | `IN_FLIGHT`, a second attempt was refused, and the first one paid later |
| Time limit reached while the customer's node held the payment | `IN_FLIGHT`, and a second attempt was refused |
| The same payment, accepted by the customer later | `SUCCEEDED`, and moments later also `FAILURE_REASON_TIMEOUT` |
| The same payment, rejected by the customer later | `FAILED` |

The accepted payment after the time limit is a trap. A program that reads `failure_reason` would call a paid refund failed and pay it twice. Only `status` counts.

The new reader follows these rules. It records a refund as paid only if the payment hash and the amount match the approval and the preimage fits the hash. It records a failure only for the status `FAILED`, and never because LND does not know a payment. Two claims from the trial went through it on the real nodes:

- **1,500 sats, paid at three times the price.** The first refund failed because the customer had canceled its invoice, and the claim was open again. The second one ran into its time limit, succeeded and closed the claim.
- **300 sats, kept after a part was lost.** The refund went over the other channel and closed the claim.

One detail only showed up on the real node. The request for a payment needs the hash in URL-safe base64 with its padding. Without it LND answers with HTTP 400.

## What an operator has to set up

1. **Create the invoice first and record the quote second.** Show the invoice to the customer only after both. If the process stops in between, an invoice is left that nobody knows, and it expires. In the other order an order can be left without an invoice. LND then answers that it has none, and the order stays in `openInvoices` for good. If it is certain that no invoice was ever created, close such an order with `recordCanceledInvoice()`.
2. **Let the invoice expire a few seconds before the quote.** LND canceled an unpaid invoice within a second of its expiry and refused a payment from then on. The margin leaves time to collect and observe a payment that arrives last.
3. **Do not let LND delete canceled invoices.** With `--gc-canceled-invoices-on-startup` or `--gc-canceled-invoices-on-the-fly` LND forgets unpaid invoices, so their orders can stay open in the journal. Invoices that had collected money were kept.
4. **Give the observer a credential that can only look up invoices.** LND can create one for `uri:/lnrpc.Lightning/LookupInvoice`, and a payment with it was refused. Remove `r_preimage` from the answer before it reaches a log.
5. **Only HTTP 404 with code 5 means that LND has no such invoice.** A refused credential gives HTTP 500. If an invoice that was created is missing, stop: the observer may ask the wrong node, or the node lost its data.
6. **Keep observing after a channel closes.** All four cases were final within six blocks here. Larger amounts can take until their time lock ends, which is hours or days.

## Limits

- One LND version on one computer, with three nodes and no load. The times say nothing about the public network.
- The cases with a lost channel used hold invoices, so that the release could be timed. For an ordinary invoice LND releases the preimage by itself as soon as all parts have arrived.
- The lost parts had 100 to 250 sats. They were lost because they are too small for an own output in the closing transaction. A larger part that times out on the chain was not tested.
- On the real chain, LND may not collect 500 sats from a closed channel, because the fee can be higher.
- The adapter still reads one node's answer as the truth. It has no connection code of its own, and nothing here was reviewed by an independent person.

## Repeat the trial

The [script](lnd-regtest.mjs) needs Node.js, `bitcoind` and the LND program. It starts everything on 127.0.0.1 in a new directory, stops it at the end and takes a few minutes. The recorded run used Bitcoin Core v32.1.0 and the [official LND release](https://github.com/lightningnetwork/lnd/releases/tag/v0.22.0-beta).

```sh
node lnd-regtest.mjs /path/to/lnd /path/to/new-directory
```

The [recorded answers](fixtures/lnd-regtest.json) hold only the fields that the adapter reads and the few that explain them. The preimages of the customers' payments were removed. Those of the refunds are kept, because they are the receipts. A [packaged test](qsr-checkout-profiles/lnd-regtest.test.mjs) replays them in every CI run.
