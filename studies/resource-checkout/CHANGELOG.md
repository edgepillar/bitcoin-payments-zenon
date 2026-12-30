# Changelog

## Draft 0.5.1 corrections

- Read the amounts, fees and times of a refund strictly. A fee that came as an empty text counted as 0, so a refund that had lost a small part could look complete, and an empty expiry could open a claim too early. LND does not send such answers.
- Refuse a refund invoice that is longer than LND can read before it becomes part of a request.
- Keep the limits of a refund and the reading of LND's numbers in files of their own. The refund reader no longer depends on the journal, so it can be reviewed without Zenon. It also checks the amount itself now, and stops at a ledger that does not return the times it needs. It no longer stops when an operator records a part of a refund while it handles a failure.
- Keep what an operator recorded with `recordPartialPayout()`. If that happened while the reader was handling a success, the reader closed the claim in full over it. Now only another decision changes a decision, also if everything arrived after all. Before, `confirmed` did that too. A part that was replaced this way in an older journal can still be corrected with a new decision. A 0 cannot, because the refund counts as confirmed there.
- Report a conflict if LND shows more for a former refund than was recorded and can still be recorded, for example because the rest is already approved with another refund. If an operator had decided about the first one, the reader used to ask only what had arrived.
- Report an answer that names no clear collected amount as invalid for such a refund. It used to come back without a number to compare.
- Say that LND gives up a part on purpose if the closing transaction has no output for it.
- Let the trial script wait until every node knows the other nodes and not only their channels. One run stopped at the first payment, probably because of that.
- Name the earlier reports in LND's own tracker. Several things that the trial showed had been reported there before.
- Count Fuses and cancellations on mainnet only inside the window. The momentum before it was read too. It held no block, so the totals stay the same. The script also checks `--days` before it asks a node.
- Name the LND version of the trial in the machine-readable evidence, and check it against the recorded answers.
- Add nothing new to the checkout until the card is decided.

## Draft 0.5.1 deliveries that are final

- Record that the Fuse of a delivery is final. A rollback of up to 30 momentums can still move or remove a delivered Fuse, so each one has to be checked again. The report did not show which ones were still waiting for that. Now it names the height for the check until the result is recorded or the cancellation starts.
- Refuse that record while the Fuse has another reclaim height than the journal, so a moved Fuse is noticed before its cancellation starts.
- Pay out an excess without another proof once its Fuse is recorded as final.
- Journals upgrade to v32 and v33.

## Draft 0.5.1 refunds after a restart

- Keep the invoice of a refund in the journal, together with its expiry, the channels that were closed at its check and the time at which a failure was first seen. An operator had to save the first three, and the last one was lost with the process. A job that starts a new process for every look never recorded a failure.
- Refuse a refund invoice at the approval if it belongs to another refund, or if the amount that is owed has changed since the check. LND would have paid it all the same.
- List every open refund in the report, so that a new process knows what to look up. The reader needs only the order and the refund.
- Remove the text of a refund invoice from the journal once the reader sees the payment in LND, so that nobody can send it again from there. If LND does not know such a payment any more, the reader reports it as forgotten. It used to look like one that was never sent.
- Refuse to record a refund as failed while its invoice can still be paid. An operator could do that by hand and approve a second one too early.
- Refuse an approval whose invoice still lives for more than 25 hours, because a failed refund blocks its claim for that long.
- Read the invoice of an older refund with a function instead of by hand.
- Journals upgrade to v30 and v31.

## Draft 0.5.1 claims that could not be closed

- Record money that a paid invoice collects later as owed beside the order, and refund it through the same approvals. It used to be reported again and again without a place in the journal.
- Record a refund that arrived only in part. The rest stays owed and can be approved once more. Such a claim used to stay open for good.
- Correct a refund that was recorded as failed or in part, as long as no other one was approved. A refund that arrived after all did not count before if the claim had changed in the meantime, and the customer could be paid twice. Every decision of an operator is kept, so a late repeat of an older one cannot undo a newer one.
- Let a provider keep an excess that is too small to pay out. The report shows what was kept. By default every excess is owed, as before.
- Journals upgrade to v28 and v29. Older claims, refunds and failures are kept.

## Draft 0.5.1 agent card on mainnet

- Count how many blocks on mainnet would have fitted the agent card. In 90 days it was 70 pairs with proof of work among all accounts, worth about 45 USD, or 255 with late receives, worth about 163 USD. In our judgement this speaks for stopping that card too, unless the interviews show a need that the chain does not.
- Correct what the mainnet page said about frequent senders. The ten busiest accounts appear to be nodes that update contracts on their own. They do not show that other frequent users have enough fused QSR, and the stop rule no longer says so.
- Name the busiest 30 days in a row in the stop rule instead of the busiest fixed period. It also says now how the ten accounts for a pilot are counted.

## Draft 0.5.1 stop rule

- Fix when the paid receive card stops, before any answer to the open question was evaluated. Until now only the conditions for going on were written down. Without a reported need the card stops on 10 January 2027. Otherwise it stops on 24 January, unless the gate for going on is met.

## Draft 0.5.1 refund rules in code

- Check a refund invoice before it is approved. LND pays whatever an invoice asks for, so a wrong amount used to cost money and leave a claim that the journal could not close. The check also refuses a reusable (AMP) invoice, one that LND already knows, and one that expires too soon or too late.
- Leave a reported failure to the operator if a channel of the node closed since that check. The customer may have been paid, and a second refund could then cost the provider the money again. The failure also has to stand for a minute, because LND can report it before it lists the channel.
- Report a second payment of an invoice whose settlement is already recorded. The journal has no claim for such money.

## Draft 0.5.1 trial with real LND nodes

- Run the LND adapter and the journal against three real LND v0.22.0-beta nodes on a private regtest network. The adapter never counted money that LND had not collected, even when a part was lost after the preimage was released, so it is unchanged. The script and the recorded answers are included, and CI replays them.
- Add a reader that records the outcome of a refund. The trial showed several ways to pay a customer twice or too little. The reader handles a success beside the reason of a failure, a success that lost a part, and a failed payment that is sent again. Two cases are left to the operator, because LND's answer does not show them: a refund that was deleted from LND, and one that was collected although LND reports a failure after a channel closed.
- Report a refund that was paid beside another one as `payout-conflict`. The journal used to stop with a general error.
- Document what LND's answers do not make obvious and what an operator has to set up. For example, a lookup shows the preimage of an unpaid invoice, and a node on the payment's way could take the money with it.

## Draft 0.5.1 mainnet usage

- Count how often the receive task occurs on mainnet, which Plasma route accounts use and how long a provider's QSR stays committed. In 90 days, 47 accounts were sent ZNN by another account, only five in the last 30 days. In our judgement this speaks for stopping the paid receive card, unless the interviews show a need that the chain does not.
- Add the observed time until a fusion can be canceled to the assumed one. Momentums have been slower since 15 November, so it now takes about 15 hours.

## Draft 0.5.1 reasons for refusals

- Name the reason when a Fuse, CancelFuse or receive cannot start. A receive used to return nothing, and a block with an outdated Plasma price was reported as a held account, so an operator could wait for something that never came.
- Let facts that show an open refund undo another wallet's receive after it counted as final. Such a lot stayed free although its QSR was not back. Facts from a node that lags behind the recorded receive no longer count.
- Document the next step for every reason, the fields of a shortfall claim, and what to check after an upgrade.

## Draft 0.5.1 small gaps in the tools

- Refuse a packaged test file without any test. Node counts such a file as one passing case, so two suites could have lost their only test unnoticed.
- List an order again whose invoice was recorded as canceled by mistake, as soon as the invoice is seen open. A later payment could otherwise stay unnoticed.
- Count affirmative customer answers whose task is unknown. Such a cohort used to look the same as one without the task.
- Name the broken rule when a random history fails, not only its seed and last steps.

## Draft 0.5.1 final returns and account heights

- Keep a returned lot committed until its receive is 30 momentums deep. A rollback could undo a return whose lot was already sold again, and nothing told the operator to look once more. A return that another wallet had received could not be undone at all. The account is still free as soon as the return is seen. Journals upgrade to v26 and v27, and the upgrade takes back a lot that was freed too early.
- Refuse a new operation on an account frontier below any recorded block, not only below a superseding one. After a rollback, or on a node that lags behind, two operations could be authorized for the same account height.
- Limit a promised cancellation height to 3,600 momentums above the current one, which every later Fuse meets. The former limit allowed promises that a Fuse on time could break.
- Refuse the first Fuse signature once a claim is recorded, even if the clock steps back. The payment could already be refunded.
- Require an anchor reader for journals with frontier checks or paired observers. Without one, several of their checks did nothing.
- Record the claim at once when a settlement from before v14 gets a Fuse below its promised height. It used to hold the account for good.
- Stop a process from writing after a newer version has upgraded its journal.

## Draft 0.5.1 new seeds in every run

- Explore 64 random histories on new seeds in every CI run, besides the 16 packaged ones.

## Draft 0.5.1 one block, one identity

- Bind each operation to the Plasma price that its block was built for. The block hash covers the charge, but the journal fixed the identity first and could then grant another charge. The published block would have had a different identity, so its delivery could not be recorded.
- Let a provider journal replace a block that was never cleared for signing. A Fuse can follow a moved account frontier or a higher price instead of ending in a refund.
- Name the operation in every signing check. A worker with an outdated block could otherwise use up the grant of the current one. Journals upgrade to v24 and v25 for the planned price.

## Draft 0.5.1 evidence from a single observer

- Check the contract result, the fusion entry, the refund and the receive that a single observer passes along. Until now the journal ignored them, even when they contradicted the reported step.

## Draft 0.5.1 failed payouts

- Record a refund that failed for good and open its claim for one new approval. Until now a refund without a route or with an expired invoice could never be completed. Journals upgrade to v22 and v23 to keep the failed payouts.

## Draft 0.5.1 remaining dead ends

- Close a CancelFuse that the contract rejected and start it again. Until now it held the provider account for good.
- Refuse to sign or publish a CancelFuse while the chain is below its reclaim height, and refuse a new operation on an account frontier below a recorded final block. Both could end in the same permanent hold.
- Refuse the first Fuse signature after the delivery deadline in every guarded profile, not only in the provider profile.
- Close a dead Fuse of a settlement from before v14, which has no recorded deadline.
- Refuse a promised cancellation height that no Fuse can reach, and a policy that guards the receive but not its cancellation.
- Record one claim when the clock steps back between a missed deadline and a late delivery.

## Draft 0.5.1 discovery counts and CI

- Report absent and unknown tasks, undecided answers, offers that were not shown and the reasons why a provider did not count. Two cohorts without evidence and with negative answers used to give the same report.
- Refuse provider terms without the offer that was shown.
- Run both command line tools when their path contains a symbolic link. They used to exit successfully without doing anything.
- Fail CI when fewer cases pass than the evidence record names, and list the workflow and the license in the manifest.

## Draft 0.5.1 collected Lightning amounts

- Count only the HTLCs that LND reports as settled. Since v0.22.0-beta an invoice can end as canceled while the node keeps part of the payment. Until now nothing recorded that money.
- Record a payment that collected less than the price as a refund claim. Journals upgrade to v20 and v21 for it.
- List every unpaid order whose invoice can still be paid. After a restart, a payment just before expiry could stay unnoticed. An invoice that LND reports as canceled closes the entry and frees its reservation.
- Repeat an observation with a conflicting settlement time before approving it, because an approval turns a deliverable order into a refund.

## Draft 0.5.1 chain rollbacks

- Follow a recorded Fuse to its new cancellation height when a rollback confirms it in another momentum. Until now paired observers could never cancel such a lot.
- Let a superseding block close a Fuse or a return that was already recorded. A delivered Fuse that a rollback removed now leaves a claim for the full payment and frees its lot. An undone return takes its lot back.
- Pay out an excess, and record a buyer's receive, only when 30 momentums make them final.
- Treat an account frontier below the recorded one as a lagging view and not as a conflict.

## Draft 0.5.1 operator actions

- List delivered lots and the height from which each can be reclaimed in the pending report. Until now an operator had to track them separately or leave the QSR locked.
- Document the next step for every reported stage.

## Draft 0.5.1 concurrent replicas

- Wait for another writer from the first read when a journal is opened. A replica that started during a commit could fail with a locked database.
- Race three replicas for every payment, Fuse and refund authority, and run the random histories on two replicas.

## Draft 0.5.1 experience question

- Link a public question about recent Plasma experience that names no offer or price, and state when the released contract can reject an operation.

## Draft 0.5.1 approved time conflicts

- Let an operator approve a paid invoice whose settlement time conflicts with its order. It becomes a refund claim and is never delivered. Journals upgrade to v18 and v19 to keep the approval.

## Draft 0.5.1 superseded operations

- Close a Fuse, CancelFuse or Receive that can never be applied once another block holds its account height at least 30 momentums deep. This frees a dead Fuse's lot, restarts recovery and releases the provider account.
- Adopt another wallet's verified receive of a refund behind such a block, and upgrade journals to v16 and v17.

## Draft 0.5.1 random journal histories

- Check seeded random histories against a model of payments, claims, lots and the account hold, including the paired-observer recovery path that had no packaged coverage.

## Draft 0.5.1 current rules and economics

- State what the released node charges for a receive and that Dynamic Plasma still has a placeholder spork identifier.
- Compare the checkout price with buying QSR outright, and ask about that route in interviews.

## Draft 0.5.1 fair admission and overpayment

- Deliver on-time payments of up to twice the price, as BOLT 4 allows, and owe back only the excess.
- Add an optional minimum delivery time that closes payment before a task deadline.
- Stop an order for another beneficiary from blocking an incoming send, and name paid invoices whose settlement time cannot be accepted.

## Draft 0.5.1 separate claims and stock

- Record the customer's claim at every missed delivery deadline, as the agent card states, including a Fuse that may still be delivered or is first verified late.
- Track claims, committed lots and the provider account hold separately. A confirmed shortfall no longer blocks other paid orders, and an unpaid claim no longer blocks reclaim.

## Draft 0.5.1 recoverable observations

- Tolerate one second of LND clock lag, matching the existing forward bound, so a payment made just after the quote is recorded.
- Let an interrupted publication repeat its identical signed bytes while the account frontier has not moved.

## Draft 0.5.1 guard tests

- Add packaged cases for quote admission, signing grants, payload identity, reclaim eligibility, return reuse and observer agreement. Journal behavior is unchanged.

## Draft 0.5.1 timeout follow-up

- Let a Fuse intent that provably never received signing authority time out into a refundable liability, and refuse first signing authority from the delivery deadline on.
- Reject a compensation reason that contradicts a recorded quote-expiry liability.
- List open design limits, correct the discovery status and architecture scope, and allow more time for the manual Go check.

## Draft 0.5.1 offline checkout hardening

- Journal the full amount of terminal overpayments, route unstarted delivery timeouts to compensation and retain stock when Fuse authority is unresolved.
- Bound LND forward clock skew at one second and apply an optional Dynamic Plasma price ceiling to new quote and Fuse admission.
- Preserve prior offline evidence, add packaged accounting and exposure controls, and verify the original offer pin.
- Prepare a separate agent capacity card, update the Moonshot source pin and record three unexecuted interoperability research gates.

## Draft 0.5 discovery and fixture qualification

- Add the fixed 12-QSR, 500-sat receive card and bounded discovery protocol.
- Include the signed Go mock fixture and linked synthetic SQLite replay with explicit input and execution scope.
- Handle the reported LND creation second at the adapter boundary and keep the discovery intake independent of SQLite.
- Run the packaged Node 22 cases and manifest check on pushes and pull requests.
- Document held inventory, pinned cadence and rollback references, and the separate qualitative question for multi-operation demand.

## Draft 0.4 technical supplement 2026 10 28

- Preserve the core Draft 0.3 proposal and discovery-first decision.
- Add optional HTLC/PTLC/Lightning boundaries, PR #216 reclaim authorization and eight unexecuted future fault vectors.
- Add protocol, signer and node capability distinctions, including sign-and-publish versus detached signing and scheme-specific settlement/replay rules.
- Add an explicit changed-quote/resource replay case without restricting legitimate credential reuse.
- Append eleven reviewed public sources as S63-S73, retaining S01-S62 and their original observation meaning.
- Keep the historical Word export and prior publication review unchanged. No implementation, product execution, funds or external submission is included.

## Draft 0.3 publication review 2026 10 28

- Add a reviewer brief and state the limited fit with Spiral's adoption-scale question.
- Distinguish a native cancellation eligibility height from automatic expiry and a longer provider promise.
- Specify payment-to-order binding, recoverable authorization, signer response loss, owner-indexed entry lookup and late-payment liabilities.
- Separate self-reported BTC funding from fiat-funded Lightning routing and unknown funding; disclose pseudonymous enrollment and Sybil limits.
- Strengthen the comparison, missing-outcome policy, cost accounting and bounded discovery scope.
- Refresh and pin reviewed public sources, correct the Loupe and faucet descriptions, and retain branch-specific wallet evidence limits.
- Credit existing Plasma Bot execution, reconciliation and queue work rather than present those categories as new inventions.
- Label the Word export as historical, with current Markdown as the authoritative draft.
- Review reachable repository history, all candidate files and the Word package for publication privacy. This is document review, not an independent product security audit.

## Draft 0.2 repository edition 2026 10 28

- Organize the reviewed proposal as Markdown with separate architecture, experiment and critical review documents.
- Retain the 56 public primary citations with explicit source scope and reference types.
- Add a claim ledger separating source observations, reported results, proposed work and unestablished claims.
- Preserve the previously reviewed Word document as a supplementary export. Markdown is the working format.
- Keep the work a research draft with no payment adapter implementation or executed pilot.

## Draft 0.2 2026 10 28

- Narrow the proposal to a BTC checkout for an existing Zenon resource service.
- Use existing Lightning capabilities as the baseline and existing Plasma Bot work as a reuse candidate.
- Remove generic ZVM escrow from the initial critical path.
- Separate intended task completion, BTC payment share, automation and commercial feasibility.
- Keep adequate free alternatives available and account for inventory, capital, support and compensation.

## Draft 0.1 2026 10 28

- Explore a broader bitcoin funded service economy and optional Zenon coordination.
- Identify source, integration, activation and production evidence as separate boundaries.
- Replace the broad initial framing with the narrower testable proposal in Draft 0.2. The earlier local documents are preserved outside this repository edition.

These entries describe document revisions, not software releases or executed experiments.
