# Plasma needs visible on Zenon mainnet

90 full UTC days, 25 September to 23 December 2026 | Prepared by edgepillar

The interviews ask whether anyone needs the [receive card](draft-0.5-discovery-offer.md). The public chain already shows how often its task occurs. This count reads every block of 620,703 momentums from public nodes. It publishes totals only, without any address, hash or exact time.

**Result:** the task is rare. In 90 days, 47 accounts were sent ZNN by another account. In the last 30 days it was five. The agent card would have fitted 70 pairs of blocks with proof of work. In our judgement this speaks for stopping both paid cards, unless the interviews show a need that the chain does not.

## How often the task occurs

| Period | Accounts that signed a block | ZNN sends between accounts | Recipients |
| --- | ---: | ---: | ---: |
| Days 1 to 30 | 501 | 63 | 22 |
| Days 31 to 60 | 297 | 52 | 27 |
| Days 61 to 90 | 169 | 9 | 5 |
| All 90 days | 636 | 124 | 47 |

The periods are fixed. The busiest 30 days in a row had 30 recipients. The first column includes 20 accounts that only sent [node updates](#how-many-cases-the-agent-card-could-address).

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

## How many cases the agent card could address

The [agent card](draft-0.5-discovery-offer-agent.md) sells Plasma for two operations of an unattended program. Each may need at most 21,000 Plasma, which leaves out every call of an embedded contract. The chain does not show which accounts are programs, so the first column counts all of them.

| In 90 days, without node updates | All accounts | Accounts that look automated |
| --- | ---: | ---: |
| Accounts | 616 | 6 |
| Signed blocks | 6,455 | 986 |
| Of these with proof of work | 600 | 4 |
| Pairs of blocks that fit the card, with proof of work | 70, from 46 accounts | 0 |
| The same, counting receives after ten minutes too | 255, from 132 accounts | 49, from 6 accounts |

At 1,000 sats each, 70 pairs are worth about 45 USD in 90 days and 255 pairs about 163 USD. Proof of work already served the first group for free, and many late receives may only have waited for someone to open the wallet. The two blocks of a pair can be weeks apart.

The 70 pairs became rarer towards the end: 25 in days 1 to 30, 30 in days 31 to 60 and 11 in days 61 to 90, from 18, 24 and 8 accounts. Pairs that span two periods are missing in these numbers.

- **Node updates are left out.** 13,912 blocks, 68% of all, only tell a contract to update itself. The node of a block producer [sends them on its own](https://github.com/zenon-network/go-zenon/blob/e89f91f68b922a65370b7ffd9cfe860045a99b29/pillar/worker_updater.go#L20-L41), and they appear to come from 22 such nodes. The node [does not compute proof of work](https://github.com/zenon-network/go-zenon/blob/e89f91f68b922a65370b7ffd9cfe860045a99b29/vm/supervisor.go#L404-L413) for them, none of these blocks used it, and they are too large for the card.
- **What looks automated:** an account with at least one block per day on average, or with blocks in at least 20 of the 24 hours of the day.
- **What this does not show:** a program that lacked Plasma and sent nothing, waiting before a send, and who runs an account.
- **A correction by the recount:** the first version of this section called 23 accounts automated. A Claude Code agent repeated the count with its own code, got the same numbers and found that 22 of them appear to be nodes. The limits for "automated" were written down before the count. The node updates and the card's limit of 21,000 Plasma were only taken into account afterwards. Without that limit it would be 257 pairs with proof of work.

## The free routes

- **Proof of work is built in.** The [Dart SDK](https://github.com/zenon-network/znn_sdk_dart/blob/9ea99f493a21ab1e976ab3441125d2932dab0ef9/lib/src/utils/block.dart#L134-L160) computes it without being asked when an account lacks Plasma. Of the 26 sends between accounts that were received that way, 18 were received in time.
- **Many accounts use it, but rarely.** 245 of the 636 accounts used proof of work, for 3% of all sends and receives, or 9% without the updates that nodes send on their own. In the last 30 days it was 17 of 169 accounts.
- **The busiest senders appear to be nodes.** Ten accounts signed 59% of all sends without any proof of work, but nearly all of these are node updates. They say nothing about other users. Without them the ten busiest senders signed 18% of the sends, 11 of 629 with proof of work.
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
- **Agent card:** 70 pairs of blocks with proof of work fit it in 90 days, among all accounts, and 255 with late receives. In our judgement this speaks for stopping this card too.
- **Interviews:** they stay useful, because only people can describe a need that never reaches the chain. A [rule written before the first answer was evaluated](draft-0.5-discovery-appendix.md#when-the-card-stops) says which answers would keep the card alive and when it stops.
- **Development:** more work on this checkout should wait for such a need or for a much busier network. The Lightning recovery cases are useful without the card. On 25 December the journal still got one part that only a Zenon provider needs, a record of final deliveries. Until the card is decided, the checkout gets corrections but nothing new.

## Limits

- The chain does not show people who gave up before anyone sent them ZNN, or who never came to Zenon because of Plasma.
- An account is not a person. One person can hold many accounts and send between them. Only sends to the same account are left out.
- More than half of the 185 contract payouts that were received with proof of work fall on two days.
- The nodes belong to other people. The script checks that the momentums link to each other and carry all of their blocks. It does not verify signatures.
- A Claude Code agent repeated the count with its own code and got the same totals. Its review led to the two definitions above and to leaving out 12 sends to the same account. An agent of the same model family is no independent reviewer.

## Repeat the count

The [script](mainnet-usage.py) needs Python 3.9 or later and no packages. It opens one connection per node and takes about eight minutes for 90 days. The [totals](mainnet-usage.json) of this run are included. Compare the accounts that look automated only between windows of 90 days. Its cache contains public addresses, so keep that directory private.

```sh
python3 -B mainnet-usage.py --start 2026-09-25 --days 90 --cache DIRECTORY
```
