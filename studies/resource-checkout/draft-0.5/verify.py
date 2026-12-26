#!/usr/bin/env python3
"""Verify the study manifests and recorded relationships in the fixture package."""

import argparse
import hashlib
import json
from pathlib import Path, PurePosixPath
import re
import stat
import sys


STUDY = PurePosixPath("studies/resource-checkout/draft-0.5")
CORE_STUDY = STUDY.parent
CORE_MANIFEST = str(CORE_STUDY / "evidence/draft-manifest.json")
MANIFEST = str(STUDY / "manifest.json")
EVIDENCE = str(STUDY / "evidence.json")
FIXTURE = str(STUDY / "fixtures/provider-vm.json")
WORKFLOW = ".github/workflows/verify.yml"
OFFER = "draft-0.5-discovery-offer.md"
MAX_FILE_BYTES = 1024 * 1024
MAX_GO_OUTPUT_BYTES = 8 * MAX_FILE_BYTES
GO_PACKAGE = "github.com/zenon-network/go-zenon/vm/embedded/checkoutfixture"
GO_TEST = "TestCheckoutProviderNativePlasma"
GO_MARKER = "Checkout native provider evidence "


def require(condition, explanation):
    if not condition:
        raise ValueError(explanation)


def sha256(data):
    return hashlib.sha256(data).hexdigest()


def is_digest(value, length=64):
    return isinstance(value, str) and re.fullmatch("[0-9a-f]{%d}" % length, value)


def unique_keys(pairs):
    obj = {}
    for key, value in pairs:
        require(key not in obj, "Duplicate JSON key")
        obj[key] = value
    return obj


def parse_json(data):
    return json.loads(data.decode("utf-8"), object_pairs_hook=unique_keys)


def verify_entries(read_file, files, expected_paths, prefix=PurePosixPath()):
    entries = {}
    for entry in files:
        path = entry["path"]
        require(isinstance(path, str), "Invalid manifest path")
        require(
            all(part not in (".", "..") and re.fullmatch(r"[A-Za-z0-9_.-]+", part)
                for part in path.split("/")),
            "Invalid manifest path",
        )
        path = str(prefix / path)
        require(path in expected_paths, "Out-of-scope manifest path")
        require(path not in entries, "Duplicate manifest path " + path)
        require(
            type(entry["bytes"]) is int and 0 <= entry["bytes"] <= MAX_FILE_BYTES
            and is_digest(entry["sha256"]),
            "Invalid manifest byte count or SHA-256 for " + path,
        )
        entries[path] = entry

    require(set(entries) == expected_paths, "Manifest membership differs from the study files")
    data = {}
    for path, entry in entries.items():
        contents = read_file(path)
        require(
            len(contents) == entry["bytes"] and sha256(contents) == entry["sha256"],
            "Byte count or SHA-256 mismatch for " + path,
        )
        data[path] = contents
    return data


def verify_files(read_file, study_paths):
    manifest = parse_json(read_file(MANIFEST))
    require(manifest["schema"] == 1, "Unsupported fixture manifest schema")
    for field in ("base_commit", "base_tree"):
        require(is_digest(manifest[field], 40), "Invalid manifest " + field)
    expected = {"README.md", "LICENSE", WORKFLOW, *study_paths} - {MANIFEST}
    return manifest, verify_entries(read_file, manifest["files"], expected)


def verify_core_files(read_file, core_paths):
    manifest = parse_json(read_file(CORE_MANIFEST))
    require(manifest["schema_version"] == 2, "Unsupported core manifest schema")
    expected = set(core_paths) - {CORE_MANIFEST}
    data = verify_entries(read_file, manifest["files"], expected, CORE_STUDY)
    sources = parse_json(data[str(CORE_STUDY / "evidence/sources.json")])["sources"]
    require(isinstance(sources, list) and type(manifest["source_count"]) is int
            and manifest["source_count"] == len(sources), "Core manifest source count differs")
    return len(data)


def canonical_json(data):
    return json.dumps(
        data, ensure_ascii=False, sort_keys=True, separators=(",", ":"), allow_nan=False
    ).encode("utf-8")


def verify_go_output(stream, fixture_bytes):
    raw = stream.read(MAX_GO_OUTPUT_BYTES + 1)
    require(0 < len(raw) <= MAX_GO_OUTPUT_BYTES and raw.endswith(b"\n"),
            "Expected complete Go test output within the byte limit")
    passing = []
    fragments = []
    for line in raw.splitlines():
        try:
            event = parse_json(line)
            action = event["Action"]
        except (TypeError, KeyError, ValueError):
            raise ValueError("Expected Go test JSON events") from None
        require(action not in ("fail", "skip", "build-fail"), "Go test reported a failure or skip")
        if event.get("Package") != GO_PACKAGE:
            continue
        test = event.get("Test")
        if action == "pass":
            passing.append(test)
        if action == "output" and test == GO_TEST:
            fragment = event.get("Output")
            require(isinstance(fragment, str), "Invalid Go fixture output event")
            fragments.append(fragment)
    require(passing == [GO_TEST, None], "Expected passing Go fixture and package results")
    observed = [line.split(GO_MARKER, 1)[1]
                for line in "".join(fragments).splitlines() if GO_MARKER in line]
    require(len(observed) == 1, "Expected one provider VM transcript")
    try:
        captured_fixture = canonical_json(parse_json(observed[0].encode("utf-8")))
    except (TypeError, ValueError):
        raise ValueError("Invalid provider VM transcript") from None
    require(captured_fixture == canonical_json(parse_json(fixture_bytes)),
            "Go transcript differs from the supplied replay fixture")
    return sha256(captured_fixture)


def verify_operations(fixture):
    operations = fixture["operations"]
    base_costs = {"Fuse": 52500, "CancelFuse": 73500, "Receive": 21000}
    require([op["operation"] for op in operations] == list(base_costs), "Unexpected operation order")

    charges = {}
    previous_block = None
    for op in operations:
        name = op["operation"]
        before, exhausted, resumed = (op[key] for key in ("before", "exhausted", "resumed"))
        base_cost = base_costs[name]
        price = before["nextFusionPrice"]
        charge = (base_cost * price + 999) // 1000
        require(price == 1102 and all(
            view["basePlasma"] == base_cost and view["nextFusionPrice"] == price
            and view["requiredPlasma"] == charge
            and view["chainId"] == "fixture-zenon-chain" and view["owner"] == "fixture-provider"
            for view in (before, exhausted, resumed)
        ), name + " has inconsistent Plasma inputs")
        require(
            before["availablePlasma"] >= charge and before["workDifficulty"] == 0
            and exhausted["availablePlasma"] == charge - 1 and exhausted["workDifficulty"] > 0
            and op["rejectedAtBoundary"] is True
            and resumed["availablePlasma"] >= charge and resumed["workDifficulty"] == 0
            and op["signedPlasma"] == charge and op["signedWork"] == 0
            and op["signedAndConfirmed"] is True,
            name + " has inconsistent boundary or signing evidence",
        )
        require(
            before["anchorId"] == exhausted["anchorId"] and before["height"] == exhausted["height"]
            and before["frontierId"] != exhausted["frontierId"]
            and exhausted["frontierHeight"] == before["frontierHeight"] + 1
            and exhausted["frontierHeight"] == resumed["frontierHeight"]
            and exhausted["frontierId"] == resumed["frontierId"] == op["predecessorId"]
            and resumed["height"] > exhausted["height"]
            and op["confirmationHeight"] > resumed["height"]
            and op["blockId"] != op["predecessorId"]
            and (previous_block is None or before["frontierId"] == previous_block),
            name + " has inconsistent anchor or account frontier evidence",
        )
        charges[name] = charge
        previous_block = op["blockId"]
    return charges


def verify_earlier_recovery(evidence):
    earlier = evidence["earlier_recovery"]
    return_input = earlier["go_return_input"]
    go_vm = evidence["go_vm"]
    require(
        return_input["revision"] == go_vm["revision"]
        and return_input["capture_sha256"] == evidence["offer"]["buyer_case_capture_sha256"]
        and is_digest(return_input["fixture_sha256"])
        and return_input["fixture_sha256"] != go_vm["canonical_fixture_sha256"],
        "Inconsistent earlier Go return input",
    )
    joined = earlier["joined_checkout"]
    replicas = earlier["three_process_recovery"]
    for run in (joined, replicas):
        require(
            type(run["actual_exit"]) is int and run["actual_exit"] == 0
            and run["output_complete"] is True and run["passed_cases"] == 2
            and run["node"] == evidence["linked_sqlite"]["node"]
            and type(run["capture_bytes"]) is int and run["capture_bytes"] > 0
            and run["return_fixture_sha256"] == return_input["fixture_sha256"]
            and all(is_digest(run[key]) for key in (
                "capture_sha256", "input_pins_sha256", "journal_source_sha256", "test_source_sha256"
            )),
            "Inconsistent earlier checkout recovery record",
        )
    require(joined["journal_source_sha256"] == replicas["journal_source_sha256"],
            "Earlier recovery runs reference different journal sources")


def verify_fixture(manifest, data):
    evidence = parse_json(data[EVIDENCE])
    fixture = parse_json(data[FIXTURE])
    require(
        evidence["schema"] == fixture["version"] == 1
        and evidence["snapshot"] == "local-offline-fixture"
        and fixture["scenario"] == "provider-native-plasma"
        and evidence["base_commit"] == manifest["base_commit"],
        "Unexpected evidence snapshot",
    )
    go_vm, replay = (evidence[key] for key in ("go_vm", "linked_sqlite"))
    require(evidence["packaged_checks"]["workflow"] == WORKFLOW, "Unexpected CI workflow")
    suites = evidence["packaged_checks"]["ci_suites"]
    suite_files = set()
    require(isinstance(suites, dict) and suites, "Expected packaged CI suites")
    for suite in suites.values():
        name = suite["file"]
        require(isinstance(name, str) and name.endswith(".test.mjs")
                and str(STUDY / name) in data and name not in suite_files
                and type(suite["cases"]) is int and suite["cases"] > 0,
                "CI suite must name a unique manifest test file and a positive case count")
        suite_files.add(name)
    require({str(STUDY / name) for name in suite_files} == {path for path in data if path.endswith(".test.mjs")},
            "Every packaged test file must belong to a CI suite")
    fixture_bytes = canonical_json(fixture)
    require(
        sha256(fixture_bytes) == go_vm["canonical_fixture_sha256"]
        == replay["canonical_fixture_sha256"]
        and go_vm["capture_sha256"] == replay["native_capture_sha256"],
        "Go and SQLite evidence reference different fixture inputs",
    )
    runs = evidence["previous_offline_runs"]
    for run in (go_vm, replay, *runs.values()):
        require(type(run["actual_exit"]) is int and run["actual_exit"] == 0
                and run["output_complete"] is True, "A recorded run did not complete successfully")
    require(go_vm["passed_cases"] == replay["passed_cases"] == 1, "Unexpected linked case count")
    require(
        runs["lnd_observer"]["passed"] == 5 and runs["plasma_bot"]["passed"] == 3
        and runs["go_receipt_replay"]["passed"] == 6,
        "Unexpected earlier fixture case count",
    )
    campaign = runs["journal_regression"]
    require(
        campaign["distinct_cases"] == 80 and campaign["rounds"] == 20
        and campaign["passed_executions"] == campaign["distinct_cases"] * campaign["rounds"],
        "Inconsistent journal campaign counts",
    )

    verify_earlier_recovery(evidence)
    charges = verify_operations(fixture)
    fuse, cancel, receive = fixture["operations"]
    debit, eligible, cancellation, spendable = (
        fixture[key] for key in ("debitHeight", "eligibility", "cancelExecution", "spendableHeight")
    )
    require(
        fixture["fuseId"] == fuse["blockId"] and fixture["cancelId"] == cancel["blockId"]
        and fixture["receiveId"] == receive["blockId"]
        and len({fixture[key] for key in ("fuseId", "cancelId", "returnId", "receiveId")}) == 4
        and fuse["confirmationHeight"] == debit and eligible == debit + 3600
        and eligible <= cancel["confirmationHeight"] <= cancellation < spendable
        and receive["confirmationHeight"] == spendable
        and (go_vm["debit_height"], go_vm["eligibility_height"], go_vm["cancellation_height"],
             go_vm["spendable_height"]) == (debit, eligible, cancellation, spendable),
        "Inconsistent Fuse, cancellation or spendability record",
    )
    initial, debited, restored = (
        int(fixture[key]) for key in ("initialQsrAtoms", "afterDebitQsrAtoms", "restoredQsrAtoms")
    )
    principal = fixture["lotQsr"] * 100_000_000
    require(
        0 <= debited < initial == restored and restored - debited == principal
        and go_vm["restored_qsr_atoms"] == str(principal)
        and replay["intervening_frontier_committed_qsr"] == fixture["lotQsr"]
        and replay["intervening_frontier_journal_returns"] == 0,
        "Inconsistent QSR balance or journal hold",
    )

    trial = evidence["reference_profiles"]["lightning-trial"]
    recorded = data[str(STUDY / trial["fixture"])]
    answers = parse_json(recorded)
    require(
        trial["fixtureSha256"] == sha256(recorded) and trial["date"] == answers["date"]
        and answers["lnd"] == trial["release"][1:] + " commit=" + trial["release"]
        and answers["bitcoind"] == "/Satoshi:" + trial["bitcoinCore"][1:] + "/",
        "The trial record does not match its recorded answers",
    )

    offer = evidence["offer"]
    require(
        offer["card"] == OFFER and offer["terms_sha256"] == sha256(data[str(STUDY / OFFER)])
        and offer["allocation_qsr"] == 12 and offer["checkout_sats"] == 500
        and offer["buyer_case_available_plasma"] >= offer["buyer_case_receive_charge"]
        == charges["Receive"],
        "Inconsistent fixed-offer record",
    )
    return charges


def verify(read_file, study_paths, go_output=None):
    manifest, data = verify_files(read_file, study_paths)
    charges = verify_fixture(manifest, data)
    report = {"manifest_files": len(data), "recorded_signed_plasma": charges}
    if go_output is not None:
        report["go_output_fixture_sha256"] = verify_go_output(go_output, data[FIXTURE])
    return report


def directory_at(root, relative):
    for part in relative.parts:
        root = root / part
        require(stat.S_ISDIR(root.lstat().st_mode), "Expected a regular study directory")
    return root


def study_files(root, section=STUDY, *, exclude=None):
    pending = [directory_at(root, section)]
    while pending:
        for child in pending.pop().iterdir():
            relative = child.relative_to(root)
            if relative == exclude:
                continue
            mode = child.lstat().st_mode
            if stat.S_ISDIR(mode):
                pending.append(child)
            else:
                require(stat.S_ISREG(mode), "Expected a regular study file")
                yield relative.as_posix()


def regular_bytes(root, name):
    relative = PurePosixPath(name)
    path = directory_at(root, relative.parent) / relative.name
    require(stat.S_ISREG(path.lstat().st_mode), "Expected a regular file for " + name)
    with path.open("rb") as stream:
        data = stream.read(MAX_FILE_BYTES + 1)
    require(len(data) <= MAX_FILE_BYTES, "File exceeds byte limit for " + name)
    return data


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check-go-output", action="store_true",
                        help="compare Go test JSON from standard input with the replay fixture")
    args = parser.parse_args()
    here = Path(__file__).absolute().parent
    try:
        root = here.parents[len(STUDY.parts) - 1]
        require(here == root / STUDY, "Run the verifier in the Draft 0.5 study directory")
        go_output = sys.stdin.buffer if args.check_go_output else None

        def read_file(name):
            return regular_bytes(root, name)

        report = verify(read_file, study_files(root), go_output)
        report["core_manifest_files"] = verify_core_files(read_file, study_files(root, CORE_STUDY, exclude=STUDY))
        print(json.dumps(report, sort_keys=True))
    except OSError:
        print("Verification failed. Unable to read a required file or directory.", file=sys.stderr)
        return 1
    except (ValueError, TypeError, KeyError, IndexError) as error:
        print("Verification failed. " + str(error), file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
