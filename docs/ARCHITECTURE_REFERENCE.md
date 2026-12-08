# Architecture & Protocol Reference (AI & Developer Index)

> **License & Public Boundary**  
> Code (`.py`, `.js`, `.mjs`, `.gs`) is licensed under [MIT](../LICENSE). Documentation, schemas, protocols, templates, `llms.txt`, and non-code fictional examples are licensed under [CC BY 4.0](../LICENSE-DOCS-CC-BY-4.0) (`MIT AND CC-BY-4.0`, file-based allocation; see [NOTICE.md](../NOTICE.md)).  
> All examples and benchmarks in this repository use **wholly fictional data**. Personal study vaults, target schools, private mnemonics, and third-party copyrighted textbooks or question banks never belong here ([AGENTS.md](../AGENTS.md)).

This reference maps **Postgrad Study Engine** (`v0.5.1`) capabilities directly to verified source symbols and `file:line` locations for software architects, AI agent builders, and `xerj ask --corpus wysking--postgrad-study-engine` queries.

---

## 1. Capability Matrix (Implemented / Optional / Explicit Non-Goals)

| Tier | Component | Runtime & Dependencies | Status & Scope Limits |
| :--- | :--- | :--- | :--- |
| **Core (Implemented)** | Dual append-only ledgers (`events/learning_events.jsonl`, `records/study_records.jsonl`) + 14 JSON Schemas | Python 3.12 stdlib only | Preserves original file prefix bytes (BOM/CRLF); open `save_study_record` notes never auto-convert into formal assessments |
| **Core (Implemented)** | Idempotent inbox/outbox pipeline (`process_inbox.py`) | Python 3.12 stdlib + OS kernel file lock | 9 structured operations; SHA-256 request hash deduplication; temp staging; receipt published last; rejects full chat transcripts |
| **Core (Implemented)** | 6-dimension evidence qualification & state reducer (`heuristic-evidence-0.2`) | Python 3.12 stdlib only | Separates `comprehension`, `recall`, `independent`, `transfer`, `delayed`, `timed`; heuristic scores, **not** calibrated probabilities |
| **Core (Implemented)** | Error diagnosis state machine & ambiguous-draft gate | Python 3.12 stdlib only | Linear `supersedes_event_id` revision chain; `confirmed` `draft_check` blocked when source has `transcription_uncertainty` without clear corroboration |
| **Core (Implemented)** | Half-life forgetting-curve MAP, skill risk & synthetic calibration (`learning-models-0.2`) | Python 3.12 stdlib only | Bounded log-half-life MAP (`[0.125, 365]` days, 3-day prior); prequential Brier/Log-Loss; 24-learner synthetic sanity check only (**not human calibration**) |
| **Core (Implemented)** | Constrained cross-subject prerequisite scheduler (`constrained-priority-0.2`) | Python 3.12 stdlib only | Bounded DP (`beam_limit=20000`, `optimality_claim: "none"`); enforces time, timezone-aware `as_of`, phase, activation, prerequisites, subject share, fatigue |
| **Core (Implemented)** | CLI (`scripts.study`), course DAG probes & zero-JS HTML dashboard | Python 3.12 stdlib only | 11 CLI subcommands (`demo`, `init`, `course`, `record`, `retry`, `today`, `fit`, `evaluate`, `fsrs`, `dashboard`, `tutor`); inline SVG curves |
| **Optional Module** | Pinned Py-FSRS adapter (`py-fsrs-6.3.2-adapter-0.1`) | `fsrs==6.3.2` (`fsrs[optimizer]==6.3.2` for `--optimize`) | Requires explicit observed 1–4 ratings and complete intervening exposure history; fuzzing disabled; does **not** alter the global scheduler |
| **Optional Module** | OpenAI Responses teaching adapter (`teaching.py`) & Agent Skill | Python 3.12 stdlib + explicit `OPENAI_API_KEY` | Opt-in `--provider openai`; omits raw history, learner ID, and paths; `store: false`; zero write tools; no retries on paid calls |
| **Optional Module** | Gemini Google-Native serverless bridge (`Code.gs`) | Google Apps Script V8 + Drive v3 + Gmail | No paid LLM API, no remote MCP, no public `doPost`; 5-min sync, Drive v3 in-place overwrite, local Schema v0.5.1 check, single-repo PAT |
| **Optional Module** | AnkiWeb / AnkiDroid + FSRS companion (`integrations/ankiweb-sync/`) | `anki` package (sync) + Python 3.12 stdlib (`anki_adaptive.py`) | `sync_anki_vocab.py` is **strictly read-only** (`upload=False`, SQLite `mode=ro`); `anki_adaptive.py` + `anki_vocab_studio.py` perform opt-in incremental-only updates (`newLimit` / `Private_Hook`), unconditionally refusing `full_upload` and never changing FSRS weights |
| **Explicit Non-Goals** | Human retention calibration, counterfactual schedule validation, hosted web server, BKT/DKT models, cross-learner pooling, automatic promotion of free text to formal mastery | — | Documented research/adoption gates only ([ROADMAP](MEMORY_AND_SCHEDULING_MODEL_ROADMAP.md), [CALIBRATION_REPORT_0_5_0.md](CALIBRATION_REPORT_0_5_0.md)) |

---

## 2. Subsystem Architecture & `file:line` Reference

### 2.1 Dual-Ledger Data Model & JSON Schemas

Postgrad Study Engine decouples **public Core logic** from a learner's **private Git Vault**, enforcing contracts across 14 JSON Schemas in [`schemas/`](../schemas/README.md) with zero-dependency runtime validation in [`scripts/contracts.py`](../scripts/contracts.py).

- **Contract constants & validators** ([`scripts/contracts.py`](../scripts/contracts.py)):
  - Enumerations & regexes (`L16-L56`): `SUBJECTS` (`math`, `english`, `materials`, `politics`, `physical_chemistry`, `math_contest`), `EVENT_TYPES` (`attempt`, `diagnosis`), `REQUEST_OPERATIONS` (9 ops), `ACTIVITIES`, `RESULTS`, `ANSWER_MODES`, `PROCESS_CHECKS`, `DIAGNOSIS_STATUSES`, `CONFIRMATION_METHODS`, `VARIANT_LEVELS`, `EVIDENCE_TARGETS`, `UNIT_ID_RE`, `EVENT_ID_RE`, `REQUEST_ID_RE`, `SHA256_RE`.
  - Validators: `validate_knowledge_unit` (`L131`), `validate_diagnosis` (`L168`), `validate_learning_event` (`L206`), `validate_source_reference` (`L249`), `validate_mobile_request` (`L269`), `validate_study_record_payload` (`L287`, normalizes optional `subject` alias into `subject_label` on a copy without changing request hash), `validate_study_record` (`L322`), `validate_mobile_response` (`L343`), `validate_attempt` (`L367`).
  - Atomic ledger I/O: `load_json` (`L403`), `dump_json_atomic` (`L409`), `load_jsonl` (`L428`), `append_events_atomic` (`L518`, preserves exact existing byte prefix including BOM/CRLF/no-trailing-newline).
- **Compact unassessed observations** ([`scripts/study_records.py`](../scripts/study_records.py)):
  - `RECORDS_RELATIVE = Path("records/study_records.jsonl")` (`L17`), `INDEX_RELATIVE = Path("exports/study_records.json")` (`L18`).
  - `save_record` (`L83-L133`) appends idempotently while keeping the first observed `received_at` on recovery, computes `records_revision` SHA-256, and writes `build_index` (`L65-L80`, recent 20 records with 300-char excerpt).
  - Recognizes only `StudyRecordIndexError` (`L21`) as a degradable projection failure (`status: "unavailable"` index while retaining the source record).
- **Schema catalog** (`schemas/*.schema.json`):
  - Core ledger & operations: `learning_event.schema.json`, `knowledge_unit.schema.json`, `diagnosis.schema.json`, `derived_state.schema.json`, `mobile_request.schema.json`, `mobile_response.schema.json`, `scheduler_request.schema.json`, `source_reference.schema.json`, `study_record.schema.json`.
  - v0.5.0 learning-loop objects: `learner_identity.schema.json`, `course_package.schema.json`, `learning_model.schema.json`, `fsrs_ratings.schema.json`, `calibration_check.schema.json`.

### 2.2 Idempotent Inbox/Outbox Transaction Pipeline

All remote and CLI mutations pass through [`scripts/process_inbox.py`](../scripts/process_inbox.py):

- **Runtime lock & checkout pinning** ([`scripts/validate_engine_lock.py`](../scripts/validate_engine_lock.py#L18-L37), [`scripts/study.py`](../scripts/study.py#L33-L53)):
  - `validate_engine_lock` checks `repository`, `version`, 40-char SHA-1 `commit`, and `event_schema == "1.0"`.
  - `runtime_commit()` (`scripts/study.py:L33`) runs `git status --porcelain` on runtime paths and refuses dirty checkouts; `verify_runtime()` (`L49`) asserts checkout parity with `engine.lock.json`.
- **Supported operations** (`process_request` at [`scripts/process_inbox.py:L260-L369`](../scripts/process_inbox.py#L260-L369)):
  - `save_study_record`, `record_attempt`, `record_diagnosis`, `save_session_result`, `register_unit`, `request_schedule`, `update_source_reference`, `record_contest_baseline`, `project_change_request`.
  - `_reject_transcript_fields` (`L145`) recursively blocks keys such as `transcript`, `messages`, `conversation`, and `chat_history`.
- **Concurrency, staging, receipts & recovery** (`process_file` at [`scripts/process_inbox.py:L460-L513`](../scripts/process_inbox.py#L460-L513)):
  - `_vault_writer` (`L433-L457`) acquires a non-blocking OS kernel lock (`.study-inbox.lock` via `msvcrt` on Windows / `fcntl.flock` on POSIX).
  - Request hash (`_request_hash`, `L68`) enforces strict idempotency against `outbox/<request_id>.json`; conflicting payload hashes fail without overwriting history.
  - Execution copies `DURABLE_OUTPUTS` (`L47-L57`) into a temporary directory, runs `process_request`, writes the receipt last via `_publish_outputs` (`L401-L429`), and rolls back modified files on caught publication errors.
  - `--retry-failed --request inbox/<id>.json` (`main` `L516`) permits reviewed single-request recovery while preserving the prior failed receipt under `result.recovery`.

### 2.3 Six-Dimension Evidence Qualification & State Reducer

[`scripts/reducer.py`](../scripts/reducer.py) implements `MODEL_VERSION = "heuristic-evidence-0.2"` (`L12`):

- **Dimensions** (`L13`): `("comprehension", "recall", "independent", "transfer", "delayed", "timed")`.
- **Qualification rules** (`_qualified_positive` `L35-L51`, `_unit_review_success` `L54-L66`, `_update_mastery` `L149-L205`):
  - Activities nominate dimensions (`_evidence_dimensions` `L130-L146`), while observable attempt fields qualify positive updates:
    - `comprehension` allows supported explanations (`result == "correct"`, `answer_mode != "guess"`, `process_check == "clean"`).
    - `independent`, `transfer`, and `timed` require `_clean_independent_success` (`L27-L32`: `answer_mode == "independent"`, `assistance_level == 0`, `process_check == "clean"`, `activity in SOLVING_ACTIVITIES`, plus `time_minutes` for `timed`).
  - `mastery_overall` stays `null` until **all** `evidence_targets` have `qualified_positive_counts > 0` **and** repeated unassisted evidence exists (`>= 2` distinct independent questions when `"independent"` is in targets, or `>= 2` unassisted successes otherwise).
  - Heuristic outputs explicitly warn: `"Mastery values are heuristic evidence summaries, not calibrated probabilities."` (`L419`).
- **Deterministic state & context export**: `rebuild_state` (`L278-L420`) produces `units`, `diagnoses`, `error_patterns` (confirmed diagnoses only), and `review_queue` (`_review_time` `L208-L231`); `build_context_capsule` (`L423-L462`) renders `exports/latest.md`.

### 2.4 Error Diagnosis State Machine & Admission Gates

- **Linear revision chain** ([`scripts/contracts.py:L449-L475`](../scripts/contracts.py#L449-L475)): `validate_event_sequence` enforces unique `event_id` values and requires repeated `diagnosis_id` updates to reference the latest `event_id` via `supersedes_event_id` with non-decreasing timestamps.
- **Ambiguous-draft confirmation gate** ([`scripts/contracts.py:L483-L515`](../scripts/contracts.py#L483-L515)): `_validate_new_diagnosis_source` prevents new `confirmed` diagnoses with `confirmation_method == "draft_check"` when either the event or any cited event contains `transcription_uncertainty`, unless clear, non-future corroborating `attempt` evidence on the same `question_id` or `parent_diagnosis_id` covers every affected unit.
- **Per-unit task closure** ([`scripts/reducer.py:L69-L77`](../scripts/reducer.py#L69-L77), `L305-L397`): `_diagnosis_completion_success` requires matching an active (non-`rejected`) parent diagnosis and qualifying on a relevant target unit/dimension (explanations cannot close solving targets; recall-only units can close recall work). Full rules are specified in [`docs/ERROR_CLOSURE_PROTOCOL.md`](ERROR_CLOSURE_PROTOCOL.md).

### 2.5 Forgetting-Curve Modeling, Skill Risk, Synthetic Check & Optional FSRS

- **Regularized half-life MAP** ([`scripts/learning_models.py`](../scripts/learning_models.py)):
  - `MODEL_VERSION = "learning-models-0.2"` (`L19`); `POLICY` (`L20-L22`): log-normal prior centered at `3.0` days (`log_prior_sigma = ln(2)`), bounded to `[0.125, 365.0]` days on a `181`-point log grid plus exact prior center, `minimum_elapsed_days = 1.0`.
  - `memory_data` (`L48-L97`): admits only single-unit atomic `recall`/`review` attempts (`recall` target without `independent`/`transfer`/`timed`) with clean zero-assistance mode, a valid prior anchor, explicit `delayed_days >= 1`, and timestamp agreement within 1 day; any intervening assessed activity breaks the prior anchor.
  - `recall_prediction` (`L100-L104`): $R(t, H) = \exp(-\ln(2) \cdot t / H)$.
  - `fit_half_life` (`L107-L155`): computes MAP estimate and cell-width quadrature `model_interval_90_days` labeled `conditional_quadrature_posterior_not_calibrated`.
  - `skill_risks` (`L158-L182`): Beta(1,1)-smoothed failure rates `(incorrect + 1) / (n + 2)` on observed single-unit clean independent solves.
  - `fit_models` (`L185-L210`) and `evaluate_memory` (`L213-L248`, strict timestamp-group prequential Brier, Log Loss, and 5-bin calibration vs fixed 3-day prior and 0.5 constant).
- **Synthetic sanity check** ([`scripts/calibration_check.py`](../scripts/calibration_check.py)):
  - `run_check` (`L74-L118`) simulates `24` fictional learners × `40` delayed observations (fitting on first 20, freezing parameters, scoring held-out 20) with `1,000`-draw learner-cluster bootstrap. Explicitly marked `synthetic_not_human_validation` ([`examples/calibration/synthetic_check.json`](../examples/calibration/synthetic_check.json), [`CALIBRATION_REPORT_0_5_0.md`](CALIBRATION_REPORT_0_5_0.md)).
- **Optional Py-FSRS adapter** ([`scripts/fsrs_adapter.py:L18-L106`](../scripts/fsrs_adapter.py#L18-L106)):
  - `fsrs_report` pins `fsrs==6.3.2`, requires `fsrs_ratings.schema.json` explicit `1..4` observed ratings matching binary correctness, requires complete intervening exposure history on rated units, disables fuzzing (`enable_fuzzing=False`), and labels `--optimize` outputs `in_sample_not_validation`.

### 2.6 Constrained Scheduler, Course Probes & CLI Dashboard

- **Cross-subject constrained scheduler** ([`scripts/scheduler.py`](../scripts/scheduler.py)):
  - `SCHEDULER_MODEL_VERSION = "constrained-priority-0.2"` (`L13`), default weights in [`config/scheduler.json`](../config/scheduler.json).
  - `candidates_from_state` (`L128-L194`) derives `review`, `diagnostic`, `correction`, `targeted_variant`, `learn`, and `practice` candidates; `_score_candidate` (`L197-L217`) weights score gain, forgetting risk, information gain, transfer, urgency, and error recurrence penalized by $\sqrt{\max(t/30, 0.5)}$ and fatigue.
  - `build_schedule` (`L276-L383`) enforces `unit_subject_mismatch`, `subject_not_in_phase`, `subject_not_active`, `review_not_due`/`check_not_due`, `prerequisite_not_ready` (`mastery_overall >= 0.55`), and `exceeds_session_budget` before running bounded DP (`_select_constrained` `L230-L273`, `optimality_claim: "none"`).
- **Course DAG, prerequisite probes & zero-JS dashboard** ([`scripts/learning_context.py`](../scripts/learning_context.py)):
  - `validate_course` (`L25-L72`) rejects prerequisite cycles and missing parent units; `select_diagnostics` (`L83-L160`) scores up to 2 probes using `transparent_heuristic_not_expected_information_gain` while respecting future checks and budgets; `render_dashboard` (`L311-L490`) + `_render_memory_svg` (`L236-L308`) render an escaped, offline, zero-JS HTML dashboard with inline SVG forgetting curves.
- **Public CLI** ([`scripts/study.py`](../scripts/study.py)): `init_vault` (`L56`), `install_course` (`L150`, refuses fictional courses in personal vaults), `record_observation` (`L173`), `run_demo` (`L194`), `main` (`L210`).

### 2.7 Teaching Adapters & Agent Skill

- [`scripts/teaching.py`](../scripts/teaching.py): `INSTRUCTIONS` (`L12-L20`), `teaching_input` (`L23-L32`, strips raw ledger/evidence/learner ID/paths), `offline_teach` (`L35-L42`), `response_text` (`L45-L68`), `openai_teach` (`L71-L96`, explicit model + `OPENAI_API_KEY`, `store: false`, `max_output_tokens: 2000`, never retries paid calls).
- [`skills/study-tutor/SKILL.md`](../skills/study-tutor/SKILL.md): Portable instruction contract for Codex / agent hosts (context loading, graded-hint tutoring, receipt-verified persistence).

### 2.8 Serverless Cloud & AnkiWeb Integrations

- **Gemini Google-Native Bridge** ([`integrations/google-native-bridge/Code.gs`](../integrations/google-native-bridge/Code.gs), `BRIDGE_VERSION = '1.0.0'` `L30`):
  - `setupBridge` (`L202`) & `runBridgeCycle` (`L246`) run under `withScriptLock` (`L372`), avoiding public `doPost` Web Apps ([`appsscript.json`](../integrations/google-native-bridge/appsscript.json)).
  - **4 Uplink channels** (`processGmailDrafts` `L1868`, `processGmailMessages` `L1909`, `processDriveInboxFolder` `L1975`, `processDriveQueueDoc` `L2031`): locally validate Core v0.5.1 schemas (`validateCoreMobileRequest` `L1108`, `validateInboxEnvelope` `L1190`, `validateReviewEnvelope` `L1284`), preserve legal Chinese curly quotes inside JSON strings while rejecting structural curly quotes (`parseJsonWithCurlyQuoteGuard` `L598`), upload idempotently (`uploadInboxToGitHub` `L1494`, `publishDailyReviewToGitHub` `L1555`), and short-poll `outbox/` receipts (`pollOutboxReceipts` `L2160`).
  - **Downlink mirroring** (`syncDownlinkInternal` `L2383`, `writeDocPreservingId` `L2222`): uses Drive API v3 `Drive.Files.update` to overwrite fixed-ID Google Docs in place (skipping unchanged SHA fingerprints).
- **AnkiWeb / AnkiDroid + FSRS Companion** ([`integrations/ankiweb-sync/`](../integrations/ankiweb-sync/README.md)):
  - **Strictly read-only telemetry sync** ([`sync_anki_vocab.py`](../integrations/ankiweb-sync/sync_anki_vocab.py)): `download_ankiweb_collection` (`L65`, `upload=False`), `summarize_collection` (`L88`, SQLite `mode=ro`, reads only `Word` + `Exam_Meaning`, ignores `Private_Hook`), and `sync_days_to_inbox` (`L230`, 2-day 04:00-rollover lookback emitting idempotent `save_study_record` JSON).
  - **Closed-loop adaptive load controller** ([`anki_adaptive.py`](../integrations/ankiweb-sync/anki_adaptive.py)): `extract_telemetry` (`L104`) + `compute_adaptive_decision` (`L263`, `adaptive-new-limit-v1`) adjust tomorrow's per-deck `newLimit` in `[0, 15]` (`±3/day` slew limit, `0`-card emergency brake on high Again rates or saturated due queues, never alters FSRS weights).
  - **AI Pre-Fill & Red-Flag Studio** ([`anki_vocab_studio.py`](../integrations/ankiweb-sync/anki_vocab_studio.py)): `export_studio_bundle` (`L197`, read-only snapshot for ephemeral artifacts) and opt-in `apply_patch_to_collection` (`L459`) + `sync_upload_incremental_only` (`L633`, updates only `Private_Hook` / `deck['newLimit']`, preserves unflagged hooks by default, unconditionally refuses `full_upload`).

---

## 3. XERJ Corpus Hub Query Examples

Use [XERJ Corpus Hub](https://hub.xerj.org/corpus/wysking--postgrad-study-engine) (`wysking--postgrad-study-engine`) or `xerj ask` to inspect design patterns directly:

```sh
xerj ask --corpus wysking--postgrad-study-engine "How does the append-only learning event ledger keep diagnosis revisions, idempotent inbox/outbox receipts, and heuristic mastery gates decoupled?"
xerj ask --corpus wysking--postgrad-study-engine "How are half-life forgetting-curve MAP fitting, prequential evaluation, and the optional py-fsrs 6.3.2 adapter implemented without unvalidated claims?"
xerj ask --corpus wysking--postgrad-study-engine "How does the Google Apps Script V8 bridge mirror GitHub state to Drive v3 and validate inbox envelopes without a public doPost endpoint?"
xerj ask --corpus wysking--postgrad-study-engine "How do sync_anki_vocab.py, anki_adaptive.py, and anki_vocab_studio.py separate read-only telemetry from incremental newLimit updates?"
```
