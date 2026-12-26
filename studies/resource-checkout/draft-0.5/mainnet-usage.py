#!/usr/bin/env python3
"""Count how Zenon mainnet accounts pay for Plasma, and how long fused QSR stays committed.

Reads public blocks from public nodes and prints totals only. It never prints an address, a hash or an exact time, and it
rounds the durations of single fusions.
The cache directory holds public chain data that names addresses, so keep it out of the repository.

    python3 -B mainnet-usage.py --start 2026-09-25 --days 90 --cache DIRECTORY
"""

import argparse
import base64
import datetime
import gzip
import json
import pathlib
import queue
import statistics
import threading
import time
import urllib.request
from collections import Counter, defaultdict

NODES = ("my.hc1node.com", "node.zenonhub.io", "node.atsocy.com")
ZNN = "zts1znnxxxxxxxxxxxxx9z4ulx"
QSR = "zts1qsrxxxxxxxxxxxxxmrhjll"
PLASMA = "z1qxemdeddedxplasmaxxxxxxxxxxxxxxxxsctrp"
CONTRACT_PREFIX = "z1qxemded"
FUSE, CANCEL = "5ac942e8", "f9ca9dc3"  # SHA3-256 of Fuse(address) and CancelFuse(hash), first four bytes
UPDATE = "20093ea6"  # the same of Update(), which the node of a block producer sends to contracts by itself
USER_SEND, USER_RECEIVE, CONTRACT_SEND, CONTRACT_RECEIVE = 2, 3, 4, 5
SUCCESS = 1  # result that a contract writes into its receive block
PAGE = 500
DEADLINE = 600  # the ten-minute deadline of the receive card
EXPIRY = 3600  # momentums between a Fuse and its earliest cancellation
FINAL = 30  # momentums that a node can still replace
MONTH = 30 * 86400
ROUND_THE_CLOCK = 20  # different UTC hours of the day with a block, because a program does not sleep


def call(node, method, params):
    body = json.dumps({"jsonrpc": "2.0", "id": 1, "method": method, "params": params}).encode()
    headers = {"Content-Type": "application/json", "User-Agent": "research-client", "Accept-Encoding": "gzip"}
    request = urllib.request.Request(f"https://{node}:35997", body, headers)
    with urllib.request.urlopen(request, timeout=60) as response:
        raw = response.read()
        if response.headers.get("Content-Encoding") == "gzip":
            raw = gzip.decompress(raw)
    reply = json.loads(raw)
    if reply.get("error") or reply.get("result") is None:
        raise RuntimeError(f"{node} refused {method}: {reply.get('error')}")
    return reply["result"]


def compact(block):
    paired = block.get("pairedAccountBlock")
    confirmed = (paired or {}).get("confirmationDetail") or {}
    return {
        "k": block["blockType"], "h": block["hash"], "a": block["address"], "n": block["height"],
        "to": block["toAddress"], "amt": block["amount"], "z": block["tokenStandard"], "data": block["data"],
        "d": block["difficulty"],
        "p": paired and {
            "h": paired["hash"], "a": paired["address"], "k": paired["blockType"], "z": paired["tokenStandard"],
            "amt": paired["amount"], "t": confirmed.get("momentumTimestamp"), "m": confirmed.get("momentumHeight"),
        },
    }


def ranges(low, high):
    return [(first, min(PAGE, high - first + 1)) for first in range(low, high + 1, PAGE)]


def page_file(cache, first, count):
    return cache / f"{first}-{count}.json"


def fetch(nodes, cache, low, high):
    """One connection per node, with a short pause after each page. Finished pages are kept, so a second run resumes."""
    pages, failures = queue.Queue(), []
    for first, count in ranges(low, high):
        if not page_file(cache, first, count).exists():
            pages.put((first, count))

    def work(node):
        while True:
            try:
                first, count = pages.get_nowait()
            except queue.Empty:
                return
            for attempt in range(6):
                try:
                    page = call(node, "ledger.getDetailedMomentumsByHeight", [first, count])["list"]
                    if len(page) != count:
                        raise RuntimeError(f"{node} is behind the requested range")
                    break
                except (OSError, RuntimeError, ValueError):
                    time.sleep(2 * (attempt + 1))
            else:
                failures.append(first)
                continue
            rows = [[m["momentum"]["height"], m["momentum"]["timestamp"], m["momentum"]["hash"],
                     m["momentum"]["previousHash"], len(m["momentum"]["content"]),
                     [compact(block) for block in m["blocks"]]] for m in page]
            partial = cache / f"{first}.part"
            partial.write_text(json.dumps({"rows": rows}))
            partial.rename(page_file(cache, first, count))
            time.sleep(0.1)

    threads = [threading.Thread(target=work, args=(node,)) for node in nodes]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()
    if failures:
        raise SystemExit(f"{len(failures)} pages are missing. Run the same command again.")


def load(cache, low, high):
    """Return every momentum of the range, or stop if one is missing, unlinked or without all of its blocks."""
    rows = []
    for first, count in ranges(low, high):
        rows += json.loads(page_file(cache, first, count).read_text())["rows"]
    for (height, _, own, _, content, blocks), following in zip(rows, rows[1:] + [None]):
        if content != len(blocks):
            raise SystemExit(f"Momentum {height} does not carry all of its blocks")
        if following and (following[0] != height + 1 or following[3] != own):
            raise SystemExit(f"Momentum {height} does not link to the next one")
    if rows[0][0] != low or rows[-1][0] != high:
        raise SystemExit("The cached range is incomplete")
    return rows


def payload(block):
    return base64.b64decode(block["data"] or "")


def core(address):
    """The 20 bytes behind a bech32 address, as a contract call carries them."""
    alphabet = "qpzry9x8gf2tvdw0s3jn54khce6mua7l"
    value = bits = 0
    out = bytearray()
    for character in address[address.rindex("1") + 1:-6]:
        value = (value << 5 | alphabet.index(character)) & 0xFFFF
        bits += 5
        if bits >= 8:
            bits -= 8
            out.append(value >> bits & 255)
    return bytes(out)


def spread(values, scale=1, digits=None):
    if not values:
        return None
    ordered = sorted(values)
    pick = {"min": ordered[0], "median": statistics.median(ordered), "p99": ordered[int(0.99 * len(ordered))],
            "max": ordered[-1]}
    return {name: round(value / scale, digits) for name, value in pick.items()}


def group(blocks):
    """Count blocks and accounts, and how many of both used proof of work."""
    worked = [block for _, block in blocks if block["d"] > 0]
    return {"blocks": len(blocks), "accounts": len({block["a"] for _, block in blocks}),
            "proof_of_work_blocks": len(worked), "proof_of_work_accounts": len({block["a"] for block in worked})}


def card_task(sends, received):
    """The card's task, read narrowly: ZNN that one account sent to another. Each send gets exactly one outcome."""
    outcomes, recipients = Counter(), defaultdict(set)
    for moment, block in sends:
        if not between_accounts(block):
            continue
        answer = received.get(block["h"])
        if answer:
            route = "proof_of_work" if answer[1]["d"] > 0 else "fused"
            outcome = f"{route}_{'within' if answer[0] - moment <= DEADLINE else 'after'}_deadline"
        else:
            outcome = "received_after_the_window" if block["p"] else "not_received"
        outcomes[outcome] += 1
        recipients[outcome].add(block["to"])
    unmet = [name for name in outcomes if name != "fused_within_deadline"]
    return {
        "sends": sum(outcomes.values()),
        "recipients": len(set().union(*recipients.values())),
        "outcomes": {name: {"sends": outcomes[name], "recipients": len(recipients[name])} for name in sorted(outcomes)},
        "all_but_fused_within_deadline": {"sends": sum(outcomes[name] for name in unmet),
                                          "recipients": len(set().union(*(recipients[name] for name in unmet)))},
    }


def between_accounts(block):
    return (block["z"] == ZNN and int(block["amt"]) > 0 and block["to"] != block["a"] and
            not block["to"].startswith(CONTRACT_PREFIX))


def most_recipients(sends, start, end):
    """The highest number of accounts that were sent ZNN by another account within 30 days in a row."""
    if end - start < MONTH:
        return None
    task = [(moment, block["to"]) for moment, block in sends if between_accounts(block)]
    return max(len({to for moment, to in task if first <= moment < first + MONTH})
               for first in range(start, end - MONTH + 1, 86400))


def node_update(block):
    return block["k"] == USER_SEND and block["to"].startswith(CONTRACT_PREFIX) and payload(block).hex() == UPDATE


def fits_agent_card(block):
    """The card covers blocks that need 21,000 Plasma: every receive, and a send without data to another user."""
    return block["k"] == USER_RECEIVE or not (block["to"].startswith(CONTRACT_PREFIX) or payload(block))


def agent_card(signed, start, end):
    """Blocks with proof of work that the agent card could have covered, for all accounts and for likely programs.

    The updates that a node sends by itself are left out. They cannot use proof of work and are too large for the card.
    """
    own = defaultdict(list)
    for moment, block in signed:
        if not node_update(block):
            own[block["a"]].append((moment, block))
    days = (end - start) / 86400
    likely = [account for account, blocks in own.items() if len(blocks) >= days or
              len({moment // 3600 % 24 for moment, _ in blocks}) >= ROUND_THE_CLOCK]

    def late(moment, block):
        return block["k"] == USER_RECEIVE and moment - block["p"]["t"] > DEADLINE

    def pairs(accounts, needed, first=start, last=end):
        """The card covers two operations of one account. Count the pairs and the accounts that have at least one."""
        found = [sum(fits_agent_card(block) and needed(moment, block) for moment, block in own[account]
                     if first <= moment < last) // 2 for account in accounts]
        return {"pairs": sum(found), "accounts": sum(number > 0 for number in found)}

    def worked(_, block):
        return block["d"] > 0

    def report(accounts):
        blocks = [(moment, block) for account in accounts for moment, block in own[account]]
        return {"accounts": len(accounts), "blocks": len(blocks),
                "proof_of_work_blocks": sum(worked(*item) for item in blocks),
                "receives_after_deadline": sum(late(*item) for item in blocks),
                "fitting_with_proof_of_work": pairs(accounts, worked),
                "fitting_with_proof_of_work_or_late":
                    pairs(accounts, lambda moment, block: worked(moment, block) or late(moment, block))}

    busiest = Counter({account: sum(block["k"] == USER_SEND for _, block in blocks) for account, blocks in own.items()})
    updates = [block for _, block in signed if node_update(block)]
    return {"node_updates": {"blocks": len(updates), "accounts": len({block["a"] for block in updates})},
            "all_accounts": report(list(own)) | {"periods": [
                pairs(own, worked, first, min(first + MONTH, end)) for first in range(start, end, MONTH)]},
            "at_least_one_block_per_day_or_in_20_hours_of_the_day": report(likely),
            "ten_busiest_senders": {
                "share_of_sends": round(sum(n for _, n in busiest.most_common(10)) / max(1, sum(busiest.values())), 2),
                "sends": sum(n for _, n in busiest.most_common(10)),
                "sends_with_proof_of_work": sum(block["k"] == USER_SEND and block["d"] > 0
                                                for account, _ in busiest.most_common(10) for _, block in own[account])}}


def measure(rows, start, end):
    window = [row for row in rows if start <= row[1] < end]
    times = [row[1] for row in window]
    signed = [(row[1], block) for row in window for block in row[5] if block["k"] in (USER_SEND, USER_RECEIVE)]
    sends = [item for item in signed if item[1]["k"] == USER_SEND]
    receives = [item for item in signed if item[1]["k"] == USER_RECEIVE]
    received = {block["p"]["h"]: (moment, block) for moment, block in receives}

    znn = [item for item in receives if item[1]["p"]["z"] == ZNN and int(item[1]["p"]["amt"]) > 0]
    from_contracts = [item for item in znn if item[1]["p"]["k"] != USER_SEND]
    # The same task, read widely: any ZNN receive, also rewards, that used proof of work or came after the deadline.
    wide = [(moment, block) for moment, block in znn if block["d"] > 0 or moment - block["p"]["t"] > DEADLINE]

    def period(first):
        last = min(first + MONTH, end)

        def within(blocks):
            return [item for item in blocks if first <= item[0] < last]

        task = card_task(within(sends), received)
        return {"days": (last - first) // 86400,
                "accounts": len({block["a"] for _, block in within(signed)}),
                "accounts_with_proof_of_work": len({block["a"] for _, block in within(signed) if block["d"] > 0}),
                "znn_sends_between_accounts": task["sends"], "recipients": task["recipients"],
                "all_but_fused_within_deadline": task["all_but_fused_within_deadline"],
                "any_znn_receive_with_proof_of_work_or_late": {
                    "receives": len(within(wide)), "accounts": len({block["a"] for _, block in within(wide)})}}

    fuses, cancels, results, refunds = {}, [], {}, defaultdict(list)
    for height, moment, _, _, _, blocks in window:
        for block in blocks:
            if block["k"] == USER_SEND and block["to"] == PLASMA:
                data = payload(block)
                if data[:4].hex() == FUSE:
                    fuses[block["h"]] = (moment, height, block, data[-20:])
                elif data[:4].hex() == CANCEL:
                    cancels.append((moment, height, block, data[4:36].hex()))
            elif block["k"] == CONTRACT_RECEIVE and block["a"] == PLASMA and block["p"]:
                results[block["p"]["h"]] = (moment, height, int.from_bytes(payload(block), "big"))
            elif block["k"] == USER_RECEIVE and block["p"]["a"] == PLASMA and block["p"]["z"] == QSR:
                refunds[block["a"], block["p"]["m"], block["p"]["amt"]].append((moment, height))
    # Lots of the same size that one owner cancels in one momentum are interchangeable here.
    cycles = []
    for moment, _, block, entry in cancels:
        fuse, result = fuses.get(entry), results.get(block["h"])
        accepted = result and result[2] == SUCCESS
        waiting = fuse and accepted and refunds.get((block["a"], result[1], fuse[2]["amt"]))
        if waiting:
            back = waiting.pop(0)
            cycles.append({"owner": block["a"], "debit": back[0] - fuse[0], "collected": back[0] - moment})
    owners = Counter(cycle["owner"] for cycle in cycles)
    sponsored = [fuse for fuse in fuses.values() if fuse[3] != core(fuse[2]["a"])]
    providers = Counter(fuse[2]["a"] for fuse in sponsored)

    weekly = defaultdict(list)
    for moment, following in zip(times, times[1:]):
        weekly[(moment - start) // (7 * 86400)].append(following - moment)
    busiest = Counter(block["a"] for _, block in sends).most_common(10)
    worked = Counter(block["a"] for _, block in signed if block["d"] > 0)
    return {
        "momentums": {
            "count": len(window),
            "seconds_between": spread([b - a for a, b in zip(times, times[1:])]),
            "mean_seconds_per_week": [round(statistics.mean(values), 1) for _, values in sorted(weekly.items())],
            "hours_for_3600": spread([b - a for a, b in zip(times, times[EXPIRY:])], 3600, 1),
            "minutes_for_30": spread([b - a for a, b in zip(times, times[FINAL:])], 60, 1),
        },
        "accounts": {
            "signed_a_block": len({block["a"] for _, block in signed}),
            "first_block_in_window": sum(block["n"] == 1 for _, block in signed),
            "used_proof_of_work": len(worked),
            "used_proof_of_work_more_than_five_times": sum(count > 5 for count in worked.values()),
        },
        "sends": group(sends) | {"share_of_ten_busiest_accounts": round(sum(n for _, n in busiest) / len(sends), 2)},
        "receives": group(receives),
        "znn_receives_from_contracts": group(from_contracts),
        "any_znn_receive_with_proof_of_work_or_late": {
            "receives": len(wide), "accounts": len({block["a"] for _, block in wide})},
        "znn_sends_between_accounts": card_task(sends, received),
        "most_recipients_in_30_days_in_a_row": most_recipients(sends, start, end),
        "agent_card": agent_card(signed, start, end),
        "periods": [period(first) for first in range(start, end, MONTH)],
        "fusions": {
            "fuses": len(fuses), "for_another_account": len(sponsored), "providers": len(providers),
            "beneficiaries": len({fuse[3] for fuse in sponsored}),
            "share_of_busiest_provider": sponsored and round(max(providers.values()) / len(sponsored), 2) or None,
            "seconds_from_fuse_to_result": spread([results[own][0] - fuse[0] for own, fuse in fuses.items()
                                                   if own in results]),
            "cancellations": len(cancels),
        },
        "complete_cycles": {
            "cycles": len(cycles), "owners": len(owners),
            "cycles_of_busiest_owner": max(owners.values(), default=0),
            "hours_from_debit_to_spendable_min": cycles and round(min(c["debit"] for c in cycles) / 3600) or None,
            "minutes_from_cancellation_to_spendable_min":
                cycles and max(1, round(min(c["collected"] for c in cycles) / 60)) or None,
        },
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--start", required=True, type=datetime.date.fromisoformat, help="first UTC day")
    parser.add_argument("--days", type=int, default=90)
    parser.add_argument("--cache", required=True, type=pathlib.Path)
    parser.add_argument("--nodes", default=",".join(NODES))
    options = parser.parse_args()
    if options.days < 1:
        parser.error("--days must be positive")
    nodes = options.nodes.split(",")
    start = int(datetime.datetime.combine(options.start, datetime.time(), datetime.timezone.utc).timestamp())
    end = start + options.days * 86400
    options.cache.mkdir(parents=True, exist_ok=True)
    if call(nodes[0], "ledger.getFrontierMomentum", [])["timestamp"] < end:
        raise SystemExit("The window has not ended yet")
    low, high = (call(nodes[0], "ledger.getMomentumBeforeTime", [moment])["height"] for moment in (start, end))
    fetch(nodes, options.cache, low, high)
    result = {"first_day": options.start.isoformat(), "days": options.days, "deadline_seconds": DEADLINE}
    print(json.dumps(result | measure(load(options.cache, low, high), start, end), indent=2))


if __name__ == "__main__":
    main()
