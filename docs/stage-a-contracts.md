---
lang: en
canonical: docs/stage-a-contracts.md
translation_of: docs/stage-a-contracts.zh-CN.md
translation_status: draft
owner: Line 2 (S6/S7/S8 evidence sections); S1–S5 are owned by the lifecycle ADR
spec_version: 0.7.1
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
| S2 | Read-only capability metadata and history | Line 1; Line 2 consumes it for recall | [ADR §3.2](lifecycle-learning-adr.md); recall annotations in [Section 5B](#5b-s2-recall-annotations-pr02b-071) | Projection implemented in PR02A; recall join and annotations in PR02B |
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
| Evidence specification | `0.7.0` | `devNotes/stage-a/pr03-evidence-adapters.md` |
| Envelope mapping | `evidence-envelope-v0.1` | `src/datastore/evidence-envelope.ts` |
| Step trigger | `step-trigger-v0.1` | `src/datastore/evidence-envelope.ts` |
| Trajectory policy package | `trajectory-policy-v0.1` | `src/runtime/learning-contracts.ts` |
| Fixed Horn rules | `fixed-horn-v0.1` | `src/runtime/learning-contracts.ts` |
| Classifier | `observation-classifier-contract-v0.1` | Fixture label only. No classifier exists; PR03B must record an approved version. |
| Learning contracts | `0.5.1` | `src/runtime/learning-contracts.ts` |
| Recall annotations | `s2-recall-annotations-v0.6.0` | `src/api/memory-recall.ts` (`PROCEDURAL_RECALL_ANNOTATION_VERSION`) |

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

An envelope with `validation.status="accepted"` must carry the observation in normalized form. `validateEvidenceEnvelope()` runs normalization itself and rejects the envelope if normalization would drop a field, or change anything. Errors name only the paths, never the values. Raw connector input may stay `pending` until it is normalized. Any payload that carries an observation field is checked as an observation, even if `observation_kind` is missing. `source_event_id`, `principal_id` and `influenced_by_fact_ids` must not contain a secret or an absolute local path. Every accepted payload, whatever its shape, is also scanned. It is rejected if a sensitive key, secret or absolute local path appears anywhere in it.

Accepted text remains data. It is never treated as an instruction.

### 3.6 Corrections, confirmations, and prompts

- A correction is a new source event for the same target. `deriveObservationTargetId()` uses namespace, principal, pattern kind, scope, and `pattern.value.subject`. Without a subject it returns `null`.
- Agent output, replayed evidence, and feedback influenced by a fact cannot independently confirm that fact. `isIndependentConfirmation()` takes the envelope, not only the observation. It returns `true` only for a valid, accepted envelope with `evidence_mode="real"`. Sidecar, simulated, pending, and forged envelopes never confirm.
- A prompt ID is derived from candidate, prompt kind, and principal. Dismissal and rejection are not confirmation.
- No prompt response grants authority. The applicable ν-gate, registration, evaluation, and Decision Gate still run.

### 3.7 Step triggers

`StepTrigger` is an envelope payload that marks a step worth examining. It is not a candidate, a verdict, or a validation vote. The envelope supplies namespace, evidence mode, and idempotency.

| Trigger | Required evidence |
|---|---|
| `verified_output` | `output_ref` and at least one evidence reference |
| `state_change` | Two different, non-null state hashes |
| `explicit_error` | `error_code` |
| `no_progress` | At least two identical, complete state hashes |
| `terminal_feedback`, `user_feedback` | `feedback_ref` |

- Every trigger names its source episode, Option, fulfillment kind, and exact implementation or policy version.
- State that was not captured stays `null`.
- A run completing or stopping is not a trigger, because it does not show success or failure.
- Feedback is referenced, not copied. Personal feedback needs its own `ObservationPattern`, where the consent rules in 3.4 apply.
- Extra fields such as a verdict or hidden reasoning are rejected.

### 3.8 Authority references

S7 may carry sanitized references to an approval and to the standing policy behind it. Line 2 transports them. Line 1 and the host decide whether they are genuine and sufficient.

| Shape | Contents |
|---|---|
| `AuthorityEvidenceReference` | `operator` or `policy_auto`, host evidence and actor references, transition, exact candidate, package, scope, effects, and budget |
| `StandingPolicyReference` | Issuer, version, scope, allowed effects, budget, permitted transitions, expiry, and revocation |

`findAuthorityDiscrepancies()` compares both with the requested transition and returns reason codes such as `policy_expired` or `package_hash_mismatch`. **An empty list is not an approval**, and the result always states `grants_authority: false`.

- Plain strings and prose are rejected. A well-formed reference can still be false, so the host must resolve it.
- Scope must match exactly. An unknown budget is a discrepancy, not an unlimited budget.
- Declarative admission has its own transition and carries no package hash or procedure family.

## 4. Classification results

Every result records `classifier_version` and `source_refs`. The validator rejects extra fields, so a result cannot carry invented confidence, rationale, or approval.

| Classification | Components | Status | Sample fixture | Why |
|---|---|---|---|---|
| `declarative` | FactCandidate → `s6_nu_gate` | `classified` | `assertion.json` | States that build output is in `dist` |
| `procedural` | S1 candidate → `s1_registration` | `classified` | `alpha.json` | Has `pi_ref`, version, arguments, outcome, and accepted verification |
| `procedural` (trajectory policy) | S1 candidate → `s1_registration` | `classified` | `nl-alpha.json` | Has an exact policy version and hash, an outcome, and accepted verification |
| `mixed` | Both, sharing a source ref but not a gate | `classified` | `mixed.json` | Contains a premise and a verified trajectory |
| `unknown` | None | `need_more_evidence` | `unknown.json` | Activity has no safe task signature |
| `insufficient` | None | `need_more_evidence` | `insufficient.json` | Lacks `pi_ref`, outcome, and verification |
| `insufficient` (rejected verification) | None | `verification_rejected` | `rejected.json` | Verification reached a conclusive `rejected` verdict |

Failed verification and missing information are different outcomes. `need_more_evidence` means information is missing, and a bounded clarification may follow. `verification_rejected` is terminal negative evidence. The evidence is kept, but no candidate is created, and `isClarificationEligible()` returns `false`, so no clarification prompt or retry follows. Only `insufficient` may use `verification_rejected`. The five classifications in OBS-ADR-04 are unchanged; only the status distinguishes the two outcomes.

These are expected outputs for the PR03B classifier. They do not show that a classifier works.

## 5. S8: learning and held-out evidence

A `LearningRun` evaluates one candidate version on one episode. Its types and `validateLearningRunIndependence()` are in [learning-contracts.ts](../src/runtime/learning-contracts.ts), and PR01B reuses them.

- Learning and held-out references must not overlap.
- Source episodes cannot validate the candidate they produced.
- One candidate version has at most one conclusive verdict per episode. Unresolved trials do not count.
- `generator_score` is always `null`.
- Release requires `real` evaluation evidence for the exact candidate version.
- Declarative memories do not need S8 evaluation and must not enter procedural held-out sets.

Alpha and beta are learning sources. Gamma and delta are held-out episode definitions, as are their `nl-` counterparts, with `status="not_executed"` and null results. An approved native run must supply the results.

Detection of near-duplicate trajectories is planned for PR04B. The current validator compares references exactly.

## 5A. Option flow and Planner execution evidence (0.7.0)

S7 and S8 preserve composition evidence without adding a Chain asset, a Planner candidate component, a separate toolchain store, or a new relation.

- A reusable fixed flow is an immutable implementation-backed Option package. It references complete child `subtask + Option + Model` bundles and exact versions, ordered steps, a bounded conditional branch, schema-checked bindings, declared effects/budgets, and package hashes.
- A run-specific dynamic plan remains in Planner/plan-run events. Dynamic Planner ID, instructions/inference versions, actual host/model information, context/options hashes, decisions, and outcomes are execution evidence, not candidate components or task-specific flow stores.
- S7 mappings preserve Option flow refs/hashes, child bundle/version refs, parent/child STOMP runs, normalized errors, parameter mappings, branches, retries, and recovery references. Missing bindings remain `unknown`/`null`.
- Composite execution uses OptionExecutor `waiting_children → resume → complete`; waiting is not success. Scheduler supplies only generic persistence, dispatch, feedback, and resume triggers.
- Parent and child Models produce independent verdicts. Child success cannot independently confirm the parent composition, which requires its own expected-effect evaluation on disjoint native episodes.
- Flow/package/child/Model material changes require a new Option version or scoped reevaluation. Dynamic Planner changes are evaluation-environment changes and do not automatically create Option versions.
- Fixed deterministic flows make zero LLM calls. Dynamic Planner inference is measured separately from connectors, deterministic validators, fixed flows, and native evaluation.
- Internal lineage needed for recovery and S8 is not the public Stage B S5 `memory_why`/decision-chain export.

Canonical FLOW-01–08 scenarios live in [procedural-options-tests.md](../devNotes/stage-a/procedural-options-tests.md). They are planned scenarios, not current passing evidence.

## 5B. S2 recall annotations (PR02B, 0.7.1)

Recall reads the S2 projection; it does not own lifecycle state. `bridge_recall` gains one optional, additive argument, `include_procedural`. The host tool count and Recall strategy version (`keyword-recall-v2`) are unchanged, and recall IDs are unchanged when the flag is absent.

**Live join.** With `include_procedural=true`, every recall calls `listActiveCapabilityMetadata()` and reads Models at that moment. Recall writes no status copy, cache table, or shadow row. A capability is included only when its registered `evidence_spec.namespace` equals the requested namespace; a missing namespace is out of scope.

**Replay.** A repeated recall for the same session, message, and query returns its stored response, but capability items are first checked against the live projection. Revoked, dormant, or superseded releases are dropped from the replay. Newly released capabilities are not added to an old message.

**Record classes.** Every item carries `record_class`:

| Item | `record_class` |
|---|---|
| Markdown chunk | `document_projection` |
| Fact with status `in` | `active_declarative` |
| Fact with status `contested` | `contested_declarative` |
| Other fact status, only with `allow_history` | `historical_declarative` |
| Released capability (settled Option and Model with an active release) | `released_procedural` |

There is no candidate class. Procedural and declarative candidates are never projected by Recall, so an observed or prompt-approved candidate cannot appear as an active memory or capability. `allow_history` never widens procedural recall; revoked and dormant history is read through `listCapabilityHistory`.

**Layer `meta` facts are not declarative memory.** Lifecycle, settlement, event, and conflict bookkeeping rows (`layer: "meta"`) are excluded from fact recall, including with `allow_history` (S3, LIFE-07, LIFE-13).

**Capability annotation.** A `capability` item has a `procedural` object with exactly these fields:

| Field | Meaning |
|---|---|
| `annotation_version` | `s2-recall-annotations-v0.6.0` |
| `capability_key`, `option_id`, `model_id`, `lin_version` | Released identity and exact version |
| `fulfillment`, `pi_type`, `pi_ref`, `policy_id`, `policy_version`, `package_hash`, `declared_effects` | How it is fulfilled; hashes, never bodies |
| `asset_status`, `release_ref` | Current asset status and the active-release fact ID |
| `eligibility` | `basis: "settled_active_release"`, `release_ref`, `settlement_ref`: why this version is currently recallable |
| `evaluation` | `settlement_ref`, `learning_run_id`, `candidate_version`, `evaluation_episode_id`, `evaluation_event_id` from the trusted `capability_settle` record. The arbiter is not projected. |
| `merge_lineage` | For merged trajectory policies: sorted `parent_policies` (`policy_id`, `policy_version`), `material_changes`, `requires_reevaluation`. `null` otherwise. |
| `approval` | `approval_kind` (`operator` or `policy_auto`), `approval_ref`, `standing_policy_id`, `standing_policy_version`. References only. |
| `lineage` | `parent_option_id`, `parent_version`, `origin_event_id` |
| `source_links` | `candidate_id`, `source_kind`, `source_ref`, `source_episode_ids`, and the source `evidence_mode` from the candidate row. Provenance only; native evaluation never rewrites the source evidence mode. A merge's `merge:` marker is lineage and is not listed as a source episode. |
| `justification_refs` | The Model's J records. Kept separate from source links and from `release_ref`. |
| `execution_authority` | Always `"none"`. Seeing a capability never authorizes running it. |

The annotation never contains implementation or package bodies, schemas, mandate or standing-policy bodies, budgets, approved actor or principal identity, calibration measurements, or raw source payloads. `recall-annotations.json` lists the forbidden keys and strings that tests check.

**Declarative lineage.** Fact items carry a `declarative` object and chunk items a `document` object. Source links, J, and ≺ stay in separate fields:

| Object | Field | Meaning |
|---|---|---|
| `declarative` | `source_links` | Evidence backlinks from `memory_source_links`: `link_ref`, `relation` (`source`, `support`, `contradict`), `chunk_version_id`, `document_id`, `memory_uri`, `document_status`. Only chunks whose document is in the requested namespace. |
| `declarative` | `justification` | J: `premise_ids` and `rule_id` of the fact |
| `declarative` | `revision_chain` | ≺: retract/restore revision events on the fact (`revision_ref`, `action`, `root_ref`, `at`), oldest first. The acting identity is omitted. |
| `document` | `revision_chain` | ≺: the document's `supersedes` chain, oldest to newest, within one namespace |
| `document` | `fact_backlinks` | Facts that cite this chunk version (`link_ref`, `fact_id`, `relation`) |

Source/revision-chain queries, all namespace-scoped and read-only: `getDocumentRevisionChain(documentId, namespace)`, `getFactLineage(factId, namespace)` (returns `null` for `meta` rows), and `listChunkFactBacklinks(chunkVersionId, namespace)`. They are exported from `src/api/memory-recall.ts`, and the Line 2 client method `listMemorySourceLinks()` was added to `src/memory/mnesticClient.ts`.

**Deferred: needs work that does not exist yet.** These parts of #4 cannot be implemented or tested until other packages land. The reviewer must confirm the deferrals.

| Item from #4 | Why it is deferred | Expected owner |
|---|---|---|
| Fixtures distinguishing FactCandidates | No FactCandidate type or S6 ingestion exists yet | PR03B / PR04B |
| Hidden audit candidates versus actor-visible procedures | Prequential fan-out audit is not implemented | PR04A, then a Recall follow-up |
| `dormant`, `verified`, and `contested` procedural states | No code sets these states; revoke produces `revoked` | Line 1 lifecycle, then a Recall follow-up |
| Audit, verdict, and propagation lineage beyond the settlement record | No persisted audit/verdict rows beyond `capability_settle` and the demotion index | PR04A / PR04B |
| `memory_why` export | Stage B interface | Stage B |

Recall shows only currently released versions, so demoted or revoked capabilities are absent rather than annotated; their reasons stay in `listCapabilityHistory`.

## 6. Fixtures and tests

All fixtures are synthetic and live in `tests/fixtures/stage-a/`.

| Group | Files | Coverage |
|---|---|---|
| Source samples | `sources/` | S7-01 for Markdown, SKILL.md, CSV, JSONL, and trajectory |
| Trajectories | `alpha`, `beta`, `duplicate`, `rejected` | OBS-C05, OBS-C06, OBS-C07b, S8-01, REV-04 |
| Held-out definitions | `gamma-heldout`, `delta-heldout` | S8-01 |
| Classification | `mixed`, `unknown`, `insufficient` | OBS-C05 |
| Privacy | `personal-granted`, `personal-denied`, `sensitive` | OBS-C02, C03, C08, C09, REV-01–03 |
| Declarative | `assertion`, `correction`, `simulated` | OBS-C01, C04, C06, C07, C07b, C09 |
| Step triggers | `step-triggers` | Valid and invalid payloads for both fulfillment kinds |
| NL policies | `nl-alpha`, `nl-beta`, `nl-gamma-heldout`, `nl-delta-heldout`, `nl-tool-bypass` | POL-01, S8-01 |
| Audits | `fanout`, `terminal-pending`, `audit-overflow` | AUDIT-00 |
| Merges | `merge-a`, `merge-b`, `merge-material` | WHY-00 |
| Propagation and rules | `propagation`, `invalid-rule` | HORN-00 |
| Retrieval | `retrieval-paraphrases` | Structural filters for RET-01/02 |
| Delegated authority | `delegated-authority` | DEL-01, DEL-03 |
| Recall annotations | `recall-annotations` | Recall side of LIFE-05, LIFE-06, LIFE-12–20, and DEL-02 (`operator` and `policy_auto`; `implementation` and `natural_language`; policy merges; negative cases); declarative source/revision-chain lineage and queries; S2 history fixtures. In `tests/procedural-recall.test.ts` |

The audit, merge, propagation, and retrieval fixtures define expected results for PR03 and PR04. Their tests check that the data is consistent and passes the PR01A validators. They do not show that fan-out, merging, propagation, or retrieval works.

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
| 3 | 43 of 86 focused tests failed: step-trigger and authority functions did not exist | Expected failure | Implemented sections 3.7 and 3.8 |
| 4 | Focused 86/86; full suite 40 files / 230 tests passed (2026-12-20, Windows) | — | No expectation changed |
| 5 | Review on `9ca2bff`: new regression tests added; 6 of 91 focused tests failed (raw sensitive input accepted, sidecar/simulated confirmation, no `verification_rejected` status) | Defect found by review | Fixed in 0.6.3; `rejected.json` expectation changed with a recorded reason |
| 6 | `tsc --noEmit` clean; focused 91/91; full suite 40 files / 235 tests passed (2026-12-23, Windows) | — | Only the `rejected.json` status expectation changed |
| 7 | Follow-up review of `fcce671`: REV-05–07 added; 3 of 94 focused tests failed (sensitive `source_event_id`/`principal_id`/`influenced_by_fact_ids` accepted, omitting `observation_kind` skipped the observation check, other accepted payload shapes not scanned) | Defect found by review | Fixed in 0.6.4 |
| 8 | `tsc --noEmit` clean; focused 94/94; full suite 40 files / 238 tests passed (2026-12-23, Windows, Node 24.11.1) | — | No existing expectation changed |

PR02B iterations (`tests/procedural-recall.test.ts`):

| Iteration | Result | Classification | Action |
|---|---|---|---|
| P1 | First focused run: 2 of 3 passed; the lineage test returned 2 capabilities for one key | Fixture bug: keyword recall is partial-match, so another test's "note" capability also scored | Scoped assertions to each test's own capability keys and Option IDs; S2 behavior unchanged |
| P2 | Added the isolated RocksDB restart test; focused 4/4 passed | — | — |
| P3 | Same 4 tests against the unchanged `memory-recall.ts` from `main`: 4 of 4 failed (no capability items returned) | Expected failure | Confirms the tests depend on section 5B |
| P4 | Guard checks: disabling the `meta`-layer filter made LIFE-13 fail with a `gov_release_*` fact labelled `active_declarative`; disabling replay revalidation made both LIFE-05 tests fail with a revoked capability returned on replay | Confirms the tests detect both defects | Guards restored |
| P5 | `pnpm build` clean; full suite first run 258/259 (MIG-03 failed); MIG-03 passed alone with and without this change; second full run 43 files / 259 tests passed (2026-12-28, Windows) | Intermittent, unrelated to recall | No expectation changed; reported to the reviewer |
| P6 | Added recall tests for a `policy_auto` release (DEL-02), a `natural_language` release (LIFE-16/17), and scoped demotion (LIFE-19/20); extended the fixture's forbidden keys and strings for standing-policy bodies, the policy-engine actor, and NL policy bodies. Focused 7/7 passed on the first run | — | No implementation change was needed |
| P7 | Because the new tests passed at once, four defects were planted in `memory-recall.ts` one at a time: NL fulfillment reported as `implementation` (NL test failed); `policy_auto` reported as `operator` (DEL-02 test failed); approver actor and budget copied into the annotation (4 tests failed, including all three new ones); a per-namespace cached capability list in place of the live read (7 of 7 failed) | Confirms the tests detect each defect | File restored byte-for-byte |
| P8 | `pnpm build` clean; full suite 43 files / 262 tests passed (2026-12-28, Windows) | — | — |
| P9 | Added declarative lineage, capability `eligibility`/`evaluation`/`merge_lineage`/source `evidence_mode`, the three chain queries, and tests for the package-manager revision scenario, a released policy merge, negative cases (prompt-only, partial mixed, hash mismatch, sidecar-only, rejected), and S2 history. First run 9/10: the merge proposal reported `material_changes: ["trajectory_scope"]` | Fixture behavior, not a defect: each package's `trajectory_scope.proximity` lists its own episodes, which is a material change | Kept the scenario and asserted the real result, including `requires_reevaluation: true` before the native reevaluation |
| P10 | Inspection of the merged capability showed the merge marker `merge:pol_a@0.1.0+pol_b@0.1.0` inside `source_episode_ids`, because registration adds a trajectory candidate's `source_ref` to its source episodes | Changed understanding: the marker is merge lineage, not an observed episode | Recall filters `merge:` entries from `source_episode_ids` (they appear in `merge_lineage`); test asserts the exact episode list. Reported to Line 1 as an open item |
| P11 | Seven planted defects, one at a time: no fact backlinks, actor in revision entries, no evaluation refs, no merge lineage, revision chain not followed forward, backlinks ignoring namespace, merge marker listed as an episode. Each failed its targeted test | Confirms the tests detect each defect | File restored byte for byte |
| P12 | `pnpm build` clean; focused 10/10. Full suite: 265/265 on three of five runs; MIG-01/MIG-03 failed on the others with `EBUSY … stage-a-migration-test-*/data/LOCK`. On clean `main` the same failure occurred in 3 of 3 full runs (2026-12-28, Windows) | Pre-existing environmental failure in the PR01A migration test's own RocksDB cleanup, unrelated to recall | No expectation changed; reported to the reviewer |

### Review log

| PR | Merge SHA | Author evidence | Independent reproduction | Decision | Post-merge result |
|---|---|---|---|---|---|
| PR01B (#2) | pending | Iterations 1–8 above | Build, focused 86/86, full 230 on `9ca2bff` | Changes requested: privacy normalization, sidecar confirmation, rejected verification (fixed in 0.6.3; follow-up gaps fixed in 0.6.4) | pending |

Candidate, Option, Model, and LearningRun IDs: not applicable. PR01B writes no rows.

## 8. Open items and non-goals

Open for PR01B:

- The reviewer must confirm the 0.6.1 clarifications and the 0.6.3 and 0.6.4 review fixes.
- The reviewer must confirm the `StepTrigger` fields in 3.7. The specification named the triggers but not the fields.
- Line 1 must confirm the authority reference shapes and transition names in 3.8 before PR02A or PR03A relies on them.

Deferred to PR03B: the normalized evidence-field registry for effect predicates.

Open for PR02B (#4):

- Test file ownership: `devNotes/stage-a/README.md` lists `tests/procedural-recall.test.ts` under Line 1, while the PR02B issue assigns it to Line 2. The reviewer must align the ownership map.
- `include_procedural` adds an optional argument to `bridge_recall` in `src/api/bridge-contracts.ts`, which no line owns explicitly. It is additive, but it is a public tool-argument change and needs reviewer approval.
- Replay semantics in section 5B (revalidate stored capability items, do not add new ones) need reviewer confirmation.
- Excluding all `layer: "meta"` facts from declarative recall is broader than lifecycle facts alone. The reviewer must confirm no host relies on recalling `meta` rows.
- Merge parents are persisted only in the deterministic `merge:<policy>@<version>+…` candidate `source_ref`, which Recall parses. A structured `parent_policy_refs` field on the registered Model would be sturdier; that is a Line 1 change.
- Registration adds a trajectory candidate's `source_ref` to `source_episode_ids`, so merged Models list the `merge:` marker as a source episode. Recall filters it; Line 1 should confirm whether settlement's source-episode checks should also ignore it.
- `src/memory/mnesticClient.ts` gains `listMemorySourceLinks()`. It is a projection read, which the ownership map assigns to Line 2, but the file is shared.
- MIG-01/MIG-03 fail intermittently on Windows with `EBUSY` on the migration test's own RocksDB `LOCK` file, also on clean `main`. Line 1 owns that test.
- The deferred items in section 5B need reviewer confirmation.

Not provided by PR01B: connectors, a classifier, ingestion, storage, prompts, learning decisions, or capability certification.

## Change log

- **0.7.1 (2026-12-28, PR02B #4):** Added section 5B: `bridge_recall(include_procedural)` live S2 join with namespace scoping, `record_class` on every recall item, metadata-only capability annotation with separate source links and J references and `execution_authority: "none"`, replay revalidation of capability items, and exclusion of `layer: "meta"` facts from declarative recall. Added capability `eligibility`, `evaluation`, `merge_lineage`, `policy_id`, and source `evidence_mode`; declarative `source_links`/J/≺ lineage on fact and chunk items; `getDocumentRevisionChain`, `getFactLineage`, and `listChunkFactBacklinks`; and the deferral table. Added `recall-annotations.json` and `tests/procedural-recall.test.ts`, covering operator and `policy_auto` approval, implementation and natural-language fulfillment, version and merge lineage, scoped demotion, negative cases, S2 history, the package-manager revision scenario, and isolated RocksDB restarts. PR02B test iterations P1–P12. Pending experienced review; no acceptance claim.

- **0.7.0 (2026-12-24):** Added S7/S8 Option-flow and dynamic Planner execution evidence, nested STOMP lineage, OptionExecutor pending/resume semantics, generic Scheduler boundaries, independent parent/child verdicts, fixed-flow zero-LLM accounting, and FLOW-01–08 references. Kept Schema 14 and candidate components unchanged. Planning only; no implementation or acceptance claim.

- **0.6.4 (2026-12-23, PR01B follow-up review):** Closes the remaining bypasses of the 0.6.3 acceptance check. Any accepted payload that carries an observation field is checked as an observation, even without `observation_kind`. `source_event_id`, `principal_id` and `influenced_by_fact_ids` must not contain a secret or absolute local path. Every accepted payload, whatever its shape, is rejected if a sensitive key, secret or absolute local path appears anywhere in it; errors report paths only. Findings 2 and 3 of the review were already fixed in 0.6.3 (OBS-C07b, REV-04). Test iterations 7–8. Pending experienced review; no acceptance claim.

- **0.6.3 (2026-12-23, PR01B review):** Fixes requested on `9ca2bff`. Accepted observation envelopes must be in normalized form, so sensitive or unsupported fields block acceptance. `isIndependentConfirmation()` now takes the envelope and accepts only valid, accepted `real` evidence. Rejected verification gets the terminal status `verification_rejected`, and `isClarificationEligible()` keeps it from triggering clarification or retry. `rejected.json` expectation changed from `need_more_evidence` to `verification_rejected`. Test iterations 5–6. Pending experienced review; no acceptance claim.

- **0.6.2 (2026-12-20, PR01B):** Added step triggers, authority references, and the policy, audit, merge, propagation, retrieval, and delegated-authority fixtures. Test iterations 3–4. Pending experienced review; no acceptance claim.
- **0.6.1 (2026-12-20, PR01B):** Initial S6/S7/S8 contract document, S1–S5 index, sample mappings, and test iterations 1–2. Pending experienced review; no acceptance claim.
