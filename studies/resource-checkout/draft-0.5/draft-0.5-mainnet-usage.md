# Plasma needs visible on Zenon mainnet

90 full UTC days, 25 September to 23 December 2026 | Prepared by edgepillar

The interviews ask whether anyone needs the [receive card](draft-0.5-discovery-offer.md). The public chain already shows how often its task occurs. This count reads every block of 620,703 momentums from public nodes. It publishes totals only, without any address, hash or exact time.

**Result:** the task is rare. In 90 days, 47 accounts were sent ZNN by another account. In the last 30 days it was five. In our judgement this speaks for stopping the paid receive card, unless the interviews show a need that the chain does not.

## How often the task occurs

| Period | Accounts that signed a block | ZNN sends between accounts | Recipients |
| --- | ---: | ---: | ---: |
| Days 1 to 30 | 501 | 63 | 22 |
| Days 31 to 60 | 297 | 52 | 27 |
| Days 61 to 90 | 169 | 9 | 5 |
| All 90 days | 636 | 124 | 47 |

Each of the 124 sends had one outcome. The card's ten minutes start when the send is confirmed and the wallet is ready. The chain shows only the first of the two, so the count starts there.

| Outcome | Sends | Recipients |
| --- | ---: | ---: |
| Received in time with fused QSR | 65 | 20 |
| Received in time with proof of work | 18 | 12 |
| Received later with fused QSR | 26 | 9 |
| Received later with proof of work | 8 | 6 |
| Not received when the blocks were read | 7 | 6 |

## How many cases the card could address

These are upper limits. A late receive often just means that nobody opened the wallet.

| What counts as the task | Cases in 90 days | Accounts | Accounts in days 1 to 30, 31 to 60, 61 to 90 |
| --- | ---: | ---: | ---: |
| ZNN from another account, not received in time with fused QSR | 59 | 31 | 9, 20, 4 |
| Any ZNN receive, also of rewards, with proof of work or after ten minutes | 471 | 272 | 210, 74, 37 |

The second row is the wider definition that was written down before the blocks were read. It includes what contracts pay out, such as rewards, where nobody may be waiting for the receive. It counts receives, so it leaves out ZNN that nobody has collected yet. With that it would be 522 cases and 303 accounts. The first row was added afterwards, because it is closer to the card.

At 500 sats each, the first row would have brought in 29,500 sats in 90 days and the second 235,500. That is about 19 and 151 USD at the [price assumed for the card](draft-0.5-discovery-appendix.md#fixed-offer-economics-and-decision-gates).

## The free routes

- **Proof of work is built in.** The [Dart SDK](https://github.com/zenon-network/znn_sdk_dart/blob/9ea99f493a21ab1e976ab3441125d2932dab0ef9/lib/src/utils/block.dart#L134-L160) computes it without being asked when an account lacks Plasma. Of the 26 sends between accounts that were received that way, 18 were received in time.
- **Many accounts use it, but rarely.** 245 of the 636 accounts used proof of work, for 3% of all sends and receives. In the last 30 days it was 17 of 169 accounts.
- **Frequent senders already have fused QSR.** Ten accounts signed 59% of all sends, and none of these used proof of work.
- **Few fusions happen at all.** There were 28, of which 25 were for another account. They came from seven providers, and one of them made 60%.

## How long a provider's QSR is committed

The study asked others for [this measurement](https://github.com/edgepillar/bitcoin-payments-zenon/issues/1#issuecomment-7137516717). The chain answers most of it.

| Step | Observed |
| --- | --- |
| Fuse until the contract result | Median 20 seconds, at most 60, in 28 cases |
| 3,600 momentums until the QSR can be canceled | 10.7 to 16.6 hours, and about 15 hours since 15 November |
| CancelFuse until the QSR is spendable again | About a minute in the fastest case |
| Whole cycle from debit to spendable | 18 hours in the fastest of 19 complete cycles |

Most of the 19 cycles took days or weeks, because the owners canceled or collected late. That says little about providers in general, since 15 of them belong to one owner. Fusions that were still running, and cancellations of a Fuse from before the window, are not included.

A momentum took 11 seconds on average until 14 November and has taken 15 since then. The 30 momentums before a lot is free again took 5.7 minutes in the median and at most 14.3.

## What follows for the study

- **Pilot:** the [plan](../docs/experiment-plan.md#a-bounded-feasibility-pilot) wants at least ten paying participants within 30 days. In the last 30 days five accounts were sent ZNN by another account, and 37 fall under the wider reading. Ten payers look out of reach at that level. Earlier months were busier, with up to 27 and 210 accounts, so the count should be repeated before a final decision on a pilot.
- **Interviews:** they stay useful, because only people can describe a need that never reaches the chain. A [rule written before the first answer was evaluated](draft-0.5-discovery-appendix.md#when-the-card-stops) says which answers would keep the card alive and when it stops.
- **Development:** more work on this checkout should wait for such a need or for a much busier network. The Lightning recovery cases are useful without the card.

## Limits

- The chain does not show people who gave up before anyone sent them ZNN, or who never came to Zenon because of Plasma.
- An account is not a person. One person can hold many accounts and send between them. Only sends to the same account are left out.
- More than half of the 185 contract payouts that were received with proof of work fall on two days.
- The nodes belong to other people. The script checks that the momentums link to each other and carry all of their blocks. It does not verify signatures.
- A Claude Code agent repeated the count with its own code and got the same totals. Its review led to the two definitions above and to leaving out 12 sends to the same account. An agent of the same model family is no independent reviewer.

## Repeat the count

The [script](mainnet-usage.py) needs Python 3.9 or later and no packages. It opens one connection per node and takes about eight minutes for 90 days. The [totals](mainnet-usage.json) of this run are included. Its cache contains public addresses, so keep that directory private.

```sh
python3 -B mainnet-usage.py --start 2026-09-25 --days 90 --cache DIRECTORY
```
