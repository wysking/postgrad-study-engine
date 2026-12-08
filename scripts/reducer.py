"""Rebuild current learner state from append-only learning events."""

from __future__ import annotations

from collections import defaultdict
from datetime import datetime, timedelta, timezone
from typing import Any

from scripts.contracts import parse_datetime, validate_event_sequence, validate_knowledge_unit


MODEL_VERSION = "heuristic-evidence-0.2"
DIMENSIONS = ("comprehension", "recall", "independent", "transfer", "delayed", "timed")
SOLVING_ACTIVITIES = {"solve", "variant", "timed_practice"}


def _unassisted_success(event: dict[str, Any]) -> bool:
    attempt = event["attempt"]
    return (
        attempt["result"] == "correct"
        and attempt["answer_mode"] in {"independent", "recalled"}
        and attempt["process_check"] == "clean"
        and attempt["assistance_level"] == 0
    )


def _clean_independent_success(event: dict[str, Any]) -> bool:
    return (
        _unassisted_success(event)
        and event["attempt"]["answer_mode"] == "independent"
        and event["activity"] in SOLVING_ACTIVITIES
    )


def _qualified_positive(event: dict[str, Any], dimension: str) -> bool:
    """Activity nominates a dimension; observable response fields qualify it."""
    attempt = event["attempt"]
    if dimension == "comprehension":
        # Supported explanations retain value without claiming independence.
        return (
            attempt["result"] == "correct"
            and attempt["answer_mode"] != "guess"
            and attempt["process_check"] == "clean"
        )
    if dimension in {"independent", "transfer", "timed"}:
        return _clean_independent_success(event) and (
            dimension != "timed" or "time_minutes" in attempt
        )
    if dimension == "delayed" and event["activity"] in SOLVING_ACTIVITIES:
        return _clean_independent_success(event)
    return _unassisted_success(event)


def _unit_review_success(event: dict[str, Any], unit: dict[str, Any]) -> bool:
    if _clean_independent_success(event):
        return True
    # A recall-only unit can close retrieval work without pretending it solved
    # a mathematical problem. Transfer and timing are also solving targets.
    targets = set(unit["evidence_targets"])
    return (
        not targets.intersection({"independent", "transfer", "timed"})
        and event["activity"] in {"recall", "review"}
        and _unassisted_success(event)
        and any(dimension in targets and _qualified_positive(event, dimension)
                for dimension in _evidence_dimensions(event))
    )


def _diagnosis_completion_success(event: dict[str, Any], unit: dict[str, Any]) -> bool:
    if not _unit_review_success(event, unit):
        return False
    # Complete only work on a nominated, qualified target. One relevant
    # solving target suffices; no single attempt must cover every dimension.
    targets = set(unit["evidence_targets"])
    relevant = targets.intersection({"independent", "transfer", "timed"}) or targets
    return any(dimension in relevant and _qualified_positive(event, dimension)
               for dimension in _evidence_dimensions(event))


def _iso(value: datetime) -> str:
    return value.astimezone(timezone.utc).isoformat().replace("+00:00", "Z")


def load_units(payload: Any) -> dict[str, dict[str, Any]]:
    """Validate and index a knowledge-unit registry list or wrapper object by unit_id."""
    if payload is None:
        return {}
    if isinstance(payload, dict) and "units" in payload:
        items = payload["units"]
    else:
        items = payload
    if not isinstance(items, list):
        raise ValueError("knowledge-unit registry must be an array or an object with a units array")
    result: dict[str, dict[str, Any]] = {}
    for item in items:
        validate_knowledge_unit(item)
        unit_id = item["unit_id"]
        if unit_id in result:
            raise ValueError(f"duplicate unit_id: {unit_id}")
        result[unit_id] = item
    return result


def _new_unit_state(unit_id: str, subject: str, registry: dict[str, dict[str, Any]]) -> dict[str, Any]:
    spec = registry.get(unit_id, {})
    return {
        "unit_id": unit_id,
        "subject": subject,
        "title": spec.get("title", unit_id),
        "exam_weight": float(spec.get("exam_weight", 0.5)),
        "estimated_minutes": int(spec.get("estimated_minutes", 20)),
        "prerequisites": list(spec.get("prerequisites", [])),
        "evidence_targets": list(spec.get("evidence_targets", DIMENSIONS)),
        "mastery": {},
        "evidence_counts": {dimension: 0 for dimension in DIMENSIONS},
        "qualified_positive_counts": {dimension: 0 for dimension in DIMENSIONS},
        "_independent_questions": set(),
        "_unassisted_successes": 0,
        "attempts": {"total": 0, "correct": 0, "partial": 0, "incorrect": 0, "unanswered": 0},
        "clean_independent_correct": 0,
        "flagged_correct": 0,
        "assisted_attempts": 0,
        "confidence": {"samples": 0, "absolute_error_sum": 0.0, "overconfident_errors": 0},
        "time_minutes": 0.0,
        "last_event_at": None,
        "last_event_id": None,
    }


def _evidence_dimensions(event: dict[str, Any]) -> list[str]:
    activity = event["activity"]
    attempt = event["attempt"]
    dimensions: list[str] = []
    if activity in {"learn", "explain"}:
        dimensions.append("comprehension")
    if activity in {"recall", "review"}:
        dimensions.append("recall")
    if activity in SOLVING_ACTIVITIES:
        dimensions.append("independent")
    if activity == "variant":
        dimensions.append("transfer")
    if activity == "timed_practice":
        dimensions.append("timed")
    if attempt.get("delayed_days", 0) > 0:
        dimensions.append("delayed")
    return list(dict.fromkeys(dimensions or ["comprehension"]))


def _update_mastery(unit: dict[str, Any], event: dict[str, Any]) -> None:
    attempt = event["attempt"]
    result = attempt["result"]
    mode = attempt["answer_mode"]
    assistance = attempt["assistance_level"]
    suspicious = attempt["process_check"] == "suspicious"
    dimensions = _evidence_dimensions(event)
    positive = result == "correct"
    alpha = {"correct": 0.22, "partial": 0.08, "incorrect": 0.18, "unanswered": 0.12}[result]
    if positive:
        if mode == "guess":
            alpha = 0.0
        elif mode == "uncertain":
            alpha *= 0.5
        elif mode in {"recalled", "assisted"}:
            alpha *= 0.7
        alpha *= max(0.25, 1.0 - 0.15 * assistance)
        if suspicious:
            alpha *= 0.5

    for dimension in dimensions:
        old = float(unit["mastery"].get(dimension, 0.5))
        if positive:
            qualified = _qualified_positive(event, dimension)
            new = old + alpha * (1.0 - old) if qualified else old
            if qualified:
                unit["qualified_positive_counts"][dimension] += 1
        else:
            # Preserve failures, including their original assistance context.
            new = old * (1.0 - alpha)
        unit["mastery"][dimension] = round(max(0.0, min(1.0, new)), 4)
        unit["evidence_counts"][dimension] += 1

    if _unassisted_success(event):
        unit["_unassisted_successes"] += 1
    if _clean_independent_success(event):
        unit["_independent_questions"].add(attempt["question_id"])
    targets = unit["evidence_targets"]
    observed = [target for target in targets if unit["evidence_counts"][target]]
    supported = [target for target in targets if unit["qualified_positive_counts"][target]]
    repeated = (
        len(unit["_independent_questions"]) >= 2 if "independent" in targets
        else unit["_unassisted_successes"] >= 2
    )
    sufficient = len(supported) == len(targets) and repeated
    unit["evidence_coverage"] = {
        "observed_targets": observed,
        "supported_targets": supported,
        "missing_targets": [target for target in targets if target not in observed],
        "unverified_targets": [target for target in observed if target not in supported],
        "independent_questions": len(unit["_independent_questions"]),
        "sufficient_for_overall": sufficient,
    }
    if sufficient:
        unit["mastery_overall"] = round(sum(unit["mastery"][key] for key in targets) / len(targets), 4)
    else:
        unit["mastery_overall"] = None


def _review_time(event: dict[str, Any]) -> datetime:
    attempt = event["attempt"]
    timestamp = parse_datetime(event["timestamp"])
    if attempt["result"] != "correct":
        return timestamp
    if attempt["answer_mode"] in {"guess", "uncertain"} or attempt["process_check"] != "clean":
        return timestamp
    if attempt["assistance_level"] > 0 or attempt["answer_mode"] == "assisted":
        return timestamp + timedelta(days=1)
    if not _clean_independent_success(event) and event["activity"] not in {"recall", "review"}:
        return timestamp
    if event.get("recommended_review_at"):
        return max(timestamp, parse_datetime(event["recommended_review_at"], "recommended_review_at"))
    if attempt.get("variant_level") == "isomorphic":
        return timestamp + timedelta(days=3)
    if attempt.get("variant_level") in {"near_transfer", "boundary"}:
        return timestamp + timedelta(days=7)
    if attempt.get("variant_level") == "mixed_transfer":
        return timestamp + timedelta(days=14)
    if attempt.get("delayed_days", 0) > 0:
        return timestamp + timedelta(days=max(7, attempt["delayed_days"] * 2))
    if event["activity"] == "timed_practice":
        return timestamp + timedelta(days=14)
    return timestamp + timedelta(days=3)


def _queue_task(
    queue: dict[str, dict[str, Any]],
    unit: dict[str, Any],
    event: dict[str, Any],
    kind: str,
    reason: str,
    due_at: datetime,
    *,
    diagnosis_id: str | None = None,
    error_tags: list[str] | None = None,
) -> None:
    suffix = f"{diagnosis_id}:{unit['unit_id']}" if diagnosis_id else unit["unit_id"]
    task_id = f"{kind}:{suffix}"
    queue[task_id] = {
        "task_id": task_id,
        "task_type": kind,
        "subject": unit["subject"],
        "unit_id": unit["unit_id"],
        "activity": "variant" if kind == "targeted_variant" else ("solve" if kind in {"diagnostic", "correction"} else "review"),
        "due_at": _iso(due_at),
        "estimated_minutes": unit["estimated_minutes"],
        "reason": reason,
        "source_event_id": event["event_id"],
        "diagnosis_id": diagnosis_id,
        "error_tags": error_tags or [],
    }


def _handle_attempt_queue(queue: dict[str, dict[str, Any]], unit: dict[str, Any], event: dict[str, Any]) -> None:
    attempt = event["attempt"]
    unit_id = unit["unit_id"]
    if _unit_review_success(event, unit):
        for key in (f"diagnostic:{unit_id}", f"correction:{unit_id}"):
            queue.pop(key, None)
        # Diagnosis-specific work is rebuilt from validated per-unit
        # completions below, not cleared by the presence of a parent string.
        _queue_task(queue, unit, event, "review", "delayed confirmation after qualified unassisted success", _review_time(event))
        return
    if attempt["result"] != "correct":
        _queue_task(queue, unit, event, "correction", "incorrect or incomplete attempt needs diagnosis and correction", _review_time(event))
        return
    _queue_task(queue, unit, event, "diagnostic", "correct result was guessed, uncertain, assisted, or process-suspicious", _review_time(event))


def rebuild_state(events: list[dict[str, Any]], registry: dict[str, dict[str, Any]] | None = None) -> dict[str, Any]:
    """Deterministically reduce events into heuristic-evidence-0.2 learner state.

    Tracks six evidence dimensions, gates overall mastery on target coverage and
    repeated unassisted solves, restricts error_patterns to confirmed diagnoses,
    and emits an auditable review_queue.
    """
    registry = registry or {}
    # Direct callers have the same per-event boundary as inbox/ledger readers.
    validate_event_sequence(events)
    # Stable sorting preserves append order for revisions at the same instant.
    ordered = sorted(events, key=lambda item: parse_datetime(item["timestamp"]))
    units: dict[str, dict[str, Any]] = {}
    diagnoses: dict[str, dict[str, Any]] = {}
    queue: dict[str, dict[str, Any]] = {}
    completed_variants: dict[tuple[str, str], tuple[datetime, int]] = {}
    event_order = {event["event_id"]: (parse_datetime(event["timestamp"]), index) for index, event in enumerate(ordered)}
    minimum_order = (datetime.min.replace(tzinfo=timezone.utc), -1)
    attempt_questions: dict[str, str] = {}
    warnings: list[str] = []

    for unit_id, spec in sorted(registry.items()):
        if spec.get("status", "active") == "active":
            units[unit_id] = _new_unit_state(unit_id, spec["subject"], registry)

    for event in ordered:
        for unit_id in event["unit_ids"]:
            if unit_id not in units:
                units[unit_id] = _new_unit_state(unit_id, event["subject"], registry)
            elif units[unit_id]["subject"] != event["subject"]:
                raise ValueError(f"unit {unit_id} appears under multiple subjects")
        if event["event_type"] == "attempt":
            attempt = event["attempt"]
            attempt_questions[event["event_id"]] = attempt["question_id"]
            if attempt.get("parent_diagnosis_id"):
                diagnosis_id = attempt["parent_diagnosis_id"]
                parent = diagnoses.get(diagnosis_id)
                matching = (
                    set(event["unit_ids"]) & set(parent["unit_ids"])
                    if parent and parent["status"] != "rejected" else set()
                )
                if not matching:
                    warnings.append(f"Attempt {event['event_id']} cannot complete unmatched parent diagnosis {diagnosis_id}.")
                for unit_id in sorted(matching):
                    if not _diagnosis_completion_success(event, units[unit_id]):
                        continue
                    key = (diagnosis_id, unit_id)
                    completed_variants[key] = max(
                        completed_variants.get(key, minimum_order),
                        event_order[event["event_id"]],
                    )
            for unit_id in event["unit_ids"]:
                unit = units[unit_id]
                unit["attempts"]["total"] += 1
                unit["attempts"][attempt["result"]] += 1
                if _clean_independent_success(event):
                    unit["clean_independent_correct"] += 1
                elif attempt["result"] == "correct":
                    unit["flagged_correct"] += 1
                if attempt["assistance_level"] > 0:
                    unit["assisted_attempts"] += 1
                if "time_minutes" in attempt:
                    unit["time_minutes"] = round(unit["time_minutes"] + float(attempt["time_minutes"]), 2)
                if "confidence_before" in attempt and attempt["result"] in {"correct", "incorrect"}:
                    target = 1.0 if attempt["result"] == "correct" else 0.0
                    confidence = float(attempt["confidence_before"])
                    unit["confidence"]["samples"] += 1
                    unit["confidence"]["absolute_error_sum"] = round(unit["confidence"]["absolute_error_sum"] + abs(confidence - target), 4)
                    if target == 0.0 and confidence >= 0.8:
                        unit["confidence"]["overconfident_errors"] += 1
                unit["last_event_at"] = event["timestamp"]
                unit["last_event_id"] = event["event_id"]
                _update_mastery(unit, event)
                _handle_attempt_queue(queue, unit, event)
        else:
            diagnosis = dict(event["diagnosis"])
            diagnosis["event_id"] = event["event_id"]
            diagnosis["timestamp"] = event["timestamp"]
            diagnosis["subject"] = event["subject"]
            diagnosis["unit_ids"] = list(event["unit_ids"])
            diagnoses[diagnosis["diagnosis_id"]] = diagnosis

    error_patterns: dict[str, dict[str, Any]] = defaultdict(lambda: {"count": 0, "diagnosis_ids": [], "unit_ids": [], "subjects": []})
    for diagnosis_id, diagnosis in sorted(diagnoses.items()):
        if diagnosis["status"] == "rejected":
            continue
        confirmed = diagnosis["status"] == "confirmed"
        tags = (diagnosis.get("error_tags") or ["unclassified"]) if confirmed else []
        if confirmed:
            for tag in tags:
                pattern = error_patterns[tag]
                pattern["count"] += 1
                pattern["diagnosis_ids"].append(diagnosis_id)
                pattern["unit_ids"] = sorted(set(pattern["unit_ids"]) | set(diagnosis["unit_ids"]))
                pattern["subjects"] = sorted(set(pattern["subjects"]) | {diagnosis["subject"]})
        for unit_id in diagnosis["unit_ids"]:
            unit = units[unit_id]
            # Replace only the generic task for this diagnosed attempt, leaving
            # unrelated attempts and other diagnoses on the same unit intact.
            for kind in ("correction", "diagnostic"):
                key = f"{kind}:{unit_id}"
                task = queue.get(key)
                if task and event_order[task["source_event_id"]] <= event_order[diagnosis["event_id"]] and (
                    task["source_event_id"] in diagnosis.get("evidence_refs", [])
                    or (
                        attempt_questions.get(task["source_event_id"]) == diagnosis["question_id"]
                        and event_order[task["source_event_id"]] <= event_order[diagnosis["event_id"]]
                    )
                ):
                    queue.pop(key)
            event_stub = {"event_id": diagnosis["event_id"]}
            if completed_variants.get((diagnosis_id, unit_id), minimum_order) >= event_order[diagnosis["event_id"]]:
                continue
            _queue_task(
                queue,
                unit,
                event_stub,
                "targeted_variant" if confirmed else "diagnostic",
                diagnosis.get("next_action", "verify confirmed diagnosis with a targeted variant" if confirmed else "check the unresolved diagnosis without assuming a confirmed error"),
                parse_datetime(diagnosis["timestamp"]),
                diagnosis_id=diagnosis_id,
                error_tags=tags,
            )

    for unit in units.values():
        del unit["_independent_questions"]
        del unit["_unassisted_successes"]
        samples = unit["confidence"]["samples"]
        unit["confidence"]["mean_absolute_error"] = round(unit["confidence"]["absolute_error_sum"] / samples, 4) if samples else None
        del unit["confidence"]["absolute_error_sum"]

    generated = parse_datetime(ordered[-1]["timestamp"]) if ordered else datetime(1970, 1, 1, tzinfo=timezone.utc)
    return {
        "schema_version": "1.0",
        "model_version": MODEL_VERSION,
        "generated_at": _iso(generated),
        "event_count": len(ordered),
        "units": dict(sorted(units.items())),
        "diagnoses": dict(sorted(diagnoses.items())),
        "error_patterns": dict(sorted(error_patterns.items())),
        "review_queue": sorted(queue.values(), key=lambda item: (item["due_at"], item["subject"], item["task_id"])),
        "warnings": warnings + ["Mastery values are heuristic evidence summaries, not calibrated probabilities."],
    }


def build_context_capsule(state: dict[str, Any], *, as_of: datetime | None = None, max_items: int = 20) -> str:
    """Render a compact Markdown session capsule summarizing due work and evidence."""
    as_of = as_of or parse_datetime(state["generated_at"], "state.generated_at")
    lines = [
        "# Postgrad Codex Context Capsule",
        "",
        f"- Model: `{state['model_version']}`",
        f"- Events: {state['event_count']}",
        f"- As of: {_iso(as_of)}",
        "",
        "## Due Work",
    ]
    due = [item for item in state["review_queue"] if parse_datetime(item["due_at"]) <= as_of]
    if due:
        for item in due[:max_items]:
            lines.append(f"- `{item['task_id']}` [{item['subject']}] {item['reason']} ({item['estimated_minutes']} min)")
    else:
        lines.append("- None")
    lines.extend(["", "## Confirmed Error Patterns"])
    if state["error_patterns"]:
        for tag, item in sorted(state["error_patterns"].items(), key=lambda pair: (-pair[1]["count"], pair[0]))[:max_items]:
            lines.append(f"- `{tag}`: {item['count']} confirmed; units: {', '.join(item['unit_ids'])}")
    else:
        lines.append("- None")
    lines.extend(["", "## Unit Evidence"])
    ranked = sorted(
        state["units"].values(),
        key=lambda item: (item.get("mastery_overall") is not None, -(1.0 - (item.get("mastery_overall") or 0.0)), item["unit_id"]),
    )
    if ranked:
        for unit in ranked[:max_items]:
            score = "unknown" if unit.get("mastery_overall") is None else f"{unit['mastery_overall']:.2f}"
            lines.append(
                f"- `{unit['unit_id']}` [{unit['subject']}]: mastery={score}, attempts={unit['attempts']['total']}, "
                f"clean_correct={unit['clean_independent_correct']}, flagged_correct={unit['flagged_correct']}"
            )
    else:
        lines.append("- None")
    lines.extend(["", "> Only confirmed diagnoses are durable error evidence. Heuristic mastery is not a mastery declaration.", ""])
    return "\n".join(lines)
