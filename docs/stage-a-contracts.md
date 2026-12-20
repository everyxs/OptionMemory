---
lang: en
canonical: docs/stage-a-contracts.md
translation_of: docs/stage-a-contracts.zh-CN.md
translation_status: draft
owner: Line 2 (S6/S7/S8 evidence sections); S1–S5 are owned by the lifecycle ADR
spec_version: 0.6.1
status: in_iteration
change_control: Follow devNotes/stage-a/iterative-testing.md
source_commit: fe2bb46
reviewed_at: pending
---

# Stage A Contracts

[中文版本](stage-a-contracts.zh-CN.md) · [Lifecycle ADR](lifecycle-learning-adr.md) · [PR01 specification](../devNotes/stage-a/pr01-contracts.md) · [Bilingual policy](i18n.md)

This document defines how evidence is described and checked before it may influence learning. It covers S6, S7, and S8 in detail and points to the owning document for S1–S5.

**Status:** the S7 contract, fixtures, and tests exist. S6 ingestion, connectors, and the classifier are planned. Nothing here is an acceptance claim.

## 1. Contract index

| Contract | Purpose | Owner | Authority | State |
|---|---|---|---|---|
| S1 | Procedural candidate row (schema 14) | Line 1 | [ADR §4](lifecycle-learning-adr.md) | Schema and validators implemented in PR01A |
| S2 | Read-only capability metadata and history | Line 1; Line 2 consumes it for recall | [ADR §3.2](lifecycle-learning-adr.md) | Planned, PR02A/B |
| S3 | Separation of calibration, execution flow, and declarative residue | Line 1 (ADR) | [ADR §3.2](lifecycle-learning-adr.md) | Guard fixtures planned, PR02A/B |
| S4 | Governed execution outcomes | Line 1 | [ADR §3.2](lifecycle-learning-adr.md) | Planned, PR03A/B |
| S5 | Governance event-chain read projection | Line 1 semantics; Line 2 reads | [ADR §3.2](lifecycle-learning-adr.md) | Design only; Stage B |
| S6 | Controlled evidence ingestion | Line 2 | [Section 2](#2-s6-controlled-ingestion) | Contract only; PR03B/PR04B implement it |
| S7 | EvidenceEnvelope and observation payloads | Line 2 | [Section 3](#3-s7-evidence-envelope) | Types, validators, and fixtures implemented in PR01B |
| S8 | Learning and held-out evaluation | Line 1 runtime types; Line 2 evidence packages | [Section 5](#5-s8-learning-and-held-out-evidence) | Independence validator implemented in PR01A; packages planned, PR04B |

S7 and S8 are payload contracts, not new asset families. No observation, preference, audit, or approval table is added.

### Versions

| Item | Version | Defined in |
|---|---|---|
| Evidence specification | `0.6.1` | `devNotes/stage-a/pr01-contracts.md` |
| Envelope mapping | `evidence-envelope-v0.1` | `src/datastore/evidence-envelope.ts` |
| Classifier | `observation-classifier-contract-v0.1` | Fixture label only. No classifier exists; PR03B must record an approved version. |
| Learning contracts | `0.5.1` | `src/runtime/learning-contracts.ts` |

## 2. S6: controlled ingestion

S6 is the only path by which dataStore evidence may reach MemoryCore.

```text
Raw source → connector → authority / privacy / namespace / evidence-mode validation
→ S7 envelope → deterministic source-specific mapping
   → declarative component: FactCandidate → S6/ν-gate → facts + J/≺
   → procedural component:  S1 candidate → bundle, approval, evaluation, registration
```

PR03B and PR04B must satisfy these rules:

1. Writes go through existing service APIs. Direct mnestic writes are prohibited.
2. One source event produces one envelope, one classification, and one projection set. Sidecar and semantic mapping share this pipeline.
3. The ν-gate and S1 registration remain separate gates. Passing one grants nothing in the other.
4. Raw HTML, images, and large JSONL stay outside MemoryCore. Credentials remain references.
5. Corrections use existing revision APIs. A partial correction returns `reconcile_required`.
6. A source file being present never makes it a fact, an Option, or a released capability.
7. Static documents may remain DocumentProjections without becoming canonical facts.

## 3. S7: evidence envelope

`EvidenceEnvelope` gives all sources the same provenance fields while preserving source-specific payloads. The field definitions are in [evidence-envelope.ts](../src/datastore/evidence-envelope.ts).

### 3.1 Identity

| Value | Derived from |
|---|---|
| `content_hash` | SHA-256 of the exact source content, computed before mapping |
| `idempotency_key` | `source_kind`, `source_ref`, `content_hash`, `namespace`, `mapping_version` |
| `envelope_id` | `namespace`, `idempotency_key` |

Consequences:

- Changed source content creates a new envelope. Historical evidence is not mutated.
- Unknown fields do not affect `envelope_id`.
- `source_ref` must identify one event or row, for example `jsonl://file#12`. Two events sharing a reference and content would collapse into one.
- `compareEnvelopeReplay()` returns `new`, `reused`, or `conflict`. A replay may differ only in `observed_at` and `validation`. A changed evidence mode under the same identity is a `conflict`.

### 3.2 Values that stay unknown

- `task_signature` is `null` until the evidence can be grouped safely. An LLM guess is not allowed.
- `package_hash` is `null` until registration.
- Unknown confidence, state, reward, and cost stay `null` or uncalibrated, never `0`.

### 3.3 Evidence modes

| Mode | Meaning |
|---|---|
| `real` | Native observation or execution evidence |
| `simulated` | Produced by a simulation |
| `sidecar` | Imported or replayed from another system |

Import never changes a mode. Sidecar evidence may propose a candidate but cannot release one.

### 3.4 Observation payload, consent, and identity

`ObservationPattern` records who observed what, from which source event, and which facts influenced it.

| Case | May it be stored? | May the host ask for consent? |
|---|---|---|
| Non-personal, `consent="not_required"`, `principal_id=null` | Yes | Not needed |
| Personal, `granted`, with `principal_id` | Yes | Not needed |
| Personal, `required` or consent absent | No | Yes, transiently |
| Personal, `denied` | No | No repeat prompt |
| Personal without `principal_id`, or with `not_required` | No (invalid) | No |

“Stored” covers the observation, its candidates, and its raw payload. `normalizeObservationPattern()` treats missing `personal`, actor, source event, or influence provenance as an error rather than supplying a default.

Candidate IDs include the namespace and principal, so two people in one namespace never share a personal candidate.

### 3.5 Sensitive and unsupported fields

Normalization drops unsupported fields, secret-like fields, and absolute local paths, and reports only their paths in `unmapped`. Detection covers suspicious field names and common credential formats. It is not a general secret scanner, so connectors must still avoid reading credentials.

Accepted text remains data. It is never treated as an instruction.

### 3.6 Corrections, confirmations, and prompts

- A correction is a new source event for the same target. `deriveObservationTargetId()` uses namespace, principal, pattern kind, scope, and `pattern.value.subject`. Without a subject it returns `null`.
- Agent output, replayed evidence, and feedback influenced by a fact cannot independently confirm that fact.
- A prompt ID is derived from candidate, prompt kind, and principal. Dismissal and rejection are not confirmation.
- No prompt response grants authority. The applicable ν-gate, registration, evaluation, and Decision Gate still run.

## 4. Classification results

Every result records `classifier_version` and `source_refs`. The validator rejects extra fields, so a result cannot carry invented confidence, rationale, or approval.

| Classification | Components | Status | Sample fixture | Why |
|---|---|---|---|---|
| `declarative` | FactCandidate → `s6_nu_gate` | `classified` | `assertion.json` | States that build output is in `dist` |
| `procedural` | S1 candidate → `s1_registration` | `classified` | `alpha.json` | Has `pi_ref`, version, arguments, outcome, and accepted verification |
| `mixed` | Both, sharing a source ref but not a gate | `classified` | `mixed.json` | Contains a premise and a verified trajectory |
| `unknown` | None | `need_more_evidence` | `unknown.json` | Activity has no safe task signature |
| `insufficient` | None | `need_more_evidence` | `insufficient.json` | Lacks `pi_ref`, outcome, and verification |

`rejected.json` is also `insufficient`: failed verification must not create a candidate. The specification does not name a classification for this case, so the reviewer should confirm it.

These are expected outputs for the PR03B classifier. They do not show that a classifier works.

## 5. S8: learning and held-out evidence

A `LearningRun` evaluates one candidate version on one episode. Its types and `validateLearningRunIndependence()` are in [learning-contracts.ts](../src/runtime/learning-contracts.ts), and PR01B reuses them.

- Learning and held-out references must not overlap.
- Source episodes cannot validate the candidate they produced.
- One candidate version has at most one conclusive verdict per episode. Unresolved trials do not count.
- `generator_score` is always `null`.
- Release requires `real` evaluation evidence for the exact candidate version.
- Declarative memories do not need S8 evaluation and must not enter procedural held-out sets.

Alpha and beta are learning sources. Gamma and delta are held-out episode definitions with `status="not_executed"` and null results. An approved native run must supply the results.

Detection of near-duplicate trajectories is planned for PR04B. The current validator compares references exactly.

## 6. Fixtures and tests

All fixtures are synthetic and live in `tests/fixtures/stage-a/`.

| Group | Files | Coverage |
|---|---|---|
| Source samples | `sources/` | S7-01 for Markdown, SKILL.md, CSV, JSONL, and trajectory |
| Trajectories | `alpha`, `beta`, `duplicate`, `rejected` | OBS-C05, OBS-C06, S8-01 |
| Held-out definitions | `gamma-heldout`, `delta-heldout` | S8-01 |
| Classification | `mixed`, `unknown`, `insufficient` | OBS-C05 |
| Privacy | `personal-granted`, `personal-denied`, `sensitive` | OBS-C02, C03, C08, C09 |
| Declarative | `assertion`, `correction`, `simulated` | OBS-C01, C04, C06, C07, C09 |

OBS-C10 uses inline values. All cases are in `tests/stage-a-observation-contracts.test.ts`:

```bash
pnpm exec vitest run tests/stage-a-observation-contracts.test.ts
pnpm build && pnpm test
```

## 7. Change control

Follow [iterative testing](../devNotes/stage-a/iterative-testing.md):

1. Classify a failing test before changing anything.
2. Fixture additions and validation clarifications need a recorded reason and evidence.
3. Changes to evidence authority, modes, privacy, held-out independence, public APIs, or cross-line contracts need experienced-review approval first.
4. A mapping change that alters identity or meaning requires a new `mapping_version`.
5. Update this document and its Chinese companion together.

### Test iterations

| Iteration | Result | Classification | Action |
|---|---|---|---|
| 1 | Suite failed to load: `evidence-envelope.ts` did not exist | Expected failure | Implemented the S7 contract |
| 2 | Focused 31/31; full suite 40 files / 175 tests passed (2026-12-20, Windows) | — | No expectation changed |

### Review log

| PR | Merge SHA | Author evidence | Independent reproduction | Decision | Post-merge result |
|---|---|---|---|---|---|
| PR01B (#2) | pending | Iterations 1–2 above | pending | pending | pending |

Candidate, Option, Model, and LearningRun IDs: not applicable. PR01B writes no rows.

## 8. Open items and non-goals

Open for PR01B:

- `StepTrigger` has no specified fields.
- The owning file for standing-mandate and ApprovalEvidence types is undecided.
- Fixtures for trajectory policies, fan-out audits, merges, propagation, and delegated authority (POL, AUDIT-00, HORN-00, WHY-00, DEL-01/03) depend on these decisions or remain to be written.
- The reviewer must confirm the 0.6.1 clarifications and the classification of `rejected.json`.

Not provided by PR01B: connectors, a classifier, ingestion, storage, prompts, learning decisions, or capability certification.

## Change log

- **0.6.1 (2026-12-20, PR01B):** Initial S6/S7/S8 contract document, S1–S5 index, sample mappings, and test iterations 1–2. Pending experienced review; no acceptance claim.
