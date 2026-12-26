---
lang: en
canonical: docs/lifecycle-learning-adr.md
owner: Line 1
initial_spec_version: 0.1.0
spec_version: 0.6.0
status: proposed_for_m0_review
source_spec_commit: 5690e7e
impl_ref_commit: f1b5589
---

# Architecture Decision Record: Stage A Governed Lifecycle and Self-Learning Foundation

## 1. Scope, Non-Goals, and Delivery Boundaries

PR01A establishes the schema, contracts, reversible migration, and architectural decisions for Stage A governed procedural learning. **It is enabling infrastructure only and introduces no user-facing behavior change.**

- **PR01A (this package):** ADR (`docs/lifecycle-learning-adr.md`), Schema 14 (`schema/14_procedural_candidates.cozo`), shared Line 1 runtime contracts (`src/runtime/learning-contracts.ts`), reversible migration CLI (`scripts/migrate_stage_a_candidates.ts`), and isolated Mem/RocksDB migration and contract tests (`tests/stage-a-migration.test.ts`).
- **PR01B (Line 2):** S6/S7/S8 evidence contracts (`docs/stage-a-contracts.md`, `src/datastore/evidence-envelope.ts`), `OBS-C01..10`, and fixtures under `tests/fixtures/stage-a/`.
- **PR02A/B:** Candidate registration gate enforcement (including `propose_option` Skill-like candidate gating), lifecycle transitions, release/revoke, immutable policy versions, scoped dependency/demotion propagation, and procedural Recall annotations.
- **PR03A/B:** S4 execution/STOMP linkage, controlled NL fulfillment handler in `NativeAdapter`/`OptionExecutor`, native fan-out evidence, shared dataStore connectors, stepwise extraction, and deterministic observation classification.
- **PR04A/B:** Learning Planner, full bundles, Model transitions, standing-policy evaluation for low-risk approval/execution/settlement/release, bounded exception prompts, automatic declarative admission, live declarative context, unified `planner_options`, deterministic retrieval, prequential fan-out, and delayed verdicts.
- **PR05A/B:** End-to-end acceptance, no-prompt and escalation paths, recovery verification, real-host OpenCode/DSH verification, and bilingual documentation.

No acceptance pass token (`STAGE_A_LIFECYCLE_PASS`, `STAGE_A_LEARNING_PASS`), production migration, or M0 reviewer sign-off is claimed by PR01A.

---

## 2. Direct `propose_option` Bypass Prevention

**Decision:** Direct `propose_option` remains unchanged during PR01A to preserve existing Phase 0–4 regression compatibility, and **must be gated in PR02A** so that Skill-like procedural candidates cannot bypass governed intake.

- Any Skill-like candidate (`option_type !== "atomic"` or procedural candidate originating from external/observed/learned trajectories, Markdown, `SKILL.md`, CSV/JSONL, or NL policy synthesis) MUST enter through `procedural_candidates` (Schema 14) with a complete `subtask + Option + Model` bundle, `approval_ref`, verified `package_hash`, and applicable mandate.
- In PR02A, `propose_option` rejects direct registration of governed Skill-like candidates lacking an approved `procedural_candidates` record (`approval_ref !== null`, `package_hash !== null`, and independent evaluation evidence).
- Inserting a row into `procedural_candidates` creates a **proposal only**: initial rows MUST have `approval_ref = null`, `package_hash = null`, and `status = "proposed"`, conferring zero registration or execution entitlement.

### 2.1 Delegated Authority and Automatic Transitions (0.6.0)

**Decision:** Approval authority MAY be delegated through a versioned standing mandate rather than requiring a new user prompt for every candidate or transition. A standing mandate is an explicit operator-authorized host policy covering its issuer, policy version, namespace, principal, task family, implementation/policy family, allowed effects and budgets, permitted automatic transitions, expiry, and revocation state.

`approval_ref` MUST resolve to verifiable host evidence for either an `operator` approval or a `policy_auto` approval under a standing mandate. The evidence binds actor, candidate/version, package hash, namespace/principal/task scope, effects, budget, and policy version. Raw prompt text, LLM output, candidate status, and `approval_ref` as an opaque string confer no authority. ApprovalEvidence is a validation/read contract over existing host evidence, not a new approval relation or parallel authority store.

Automatic behavior is transition-specific:

| Transition | Automatic behavior under a valid standing mandate | Required escalation |
|---|---|---|
| Observation and proposal | Permitted for validated non-personal evidence; personal evidence uses prior scoped consent | Missing/denied consent, sensitive content, unsupported source, or unclear scope |
| Declarative admission | FactCandidate proceeds through S6/ν-gate under a declarative-admission policy; no procedural approval, package registration, STOMP settlement, or `active_release` is involved | Contradictory/uncertain claims, changes to mandates/safety rules/permissions, cross-scope publication, or missing evidence |
| Procedural approval and registration | Permitted for compatible trusted implementations or bounded policy packages with exact scope and immutable lineage | New executable code, new implementation family, expanded namespace/principal/effects/budget, material package/policy change, or conflict |
| Probation execution | Permitted through Planner execute + Decision Gate under an execution mandate with sandbox/least privilege and STOMP evidence | Missing/invalid mandate, unauthorized Option/effect, revoked/stale package, or missing isolation |
| Settlement and active release | Permitted only when the standing mandate explicitly covers settlement/release for the exact capability/version and independent non-source native evidence satisfies the evaluation policy | First high-risk release, material change, unresolved contradiction, source-episode evidence, duplicate verdict, or incomplete history |
| Revocation and demotion | Permitted without routine operator input as a safety action | Reversal or rollback still requires applicable authority and a new governed version |

Every automatic decision records the standing policy version, host/policy actor, exact candidate/package/scope, automatic transition, resulting evidence reference, and idempotency identity. A replay cannot create another approval, asset, execution, verdict, release, or revision. Passing evaluation supplies evidence but does not itself grant execution or release authority.

Declarative knowledge uses the same delegation principle through FactCandidate → S6/ν-gate → facts + J/≺ and existing revision APIs. It has no Option/Model probation, package/mandate execution gate, capability settlement, or `active_release`. Static documents may remain DocumentProjections without becoming canonical facts. The declarative and procedural gates remain separate.

---

## 3. General Governed Skill Lifecycle vs. Hardness-Specific Settlement

**Decision:** General Stage A procedural candidates follow a unified governed lifecycle rather than hardness-specific transient settlement alone. The release path is `proposed -> approved -> evaluating -> registered/probation -> settled -> active_release`; `rejected` and `dormant` are governed non-release outcomes, not pre-probation release states.

| Dimension | Hardness-Specific Settlement (Existing) | Governed Procedural Lifecycle (Stage A) |
|---|---|---|
| Intake authority | Direct `registerOption` / `propose_option` | Schema 14 `procedural_candidates` proposal (`approval_ref=null`, `package_hash=null`) |
| Bundle requirement | Option + Model linked post-hoc | Atomic proposal of complete `proposed_subtask` + `proposed_option` + `proposed_model` |
| Package integrity | Controlled implementation key lookup | Verified immutable `package_ref` + `package_hash` (implementation or `TrajectoryPolicyPackage`) |
| Evaluation | Domain-specific CSV/measure settlement | Independent held-out native `LearningRun` with `generator_score: null` and expected-vs-actual `StateTransition` |
| Lifecycle states | `probation` / `settled` / `retracted` | Candidate: `proposed \| approved \| evaluating \| registered \| dormant \| rejected`; Learning: `dormant \| observing \| candidate_ready \| evaluating \| probation \| active_release \| dormant_watch` |

Hardness-specific settlement remains intact and unaltered for existing Phase 4 workflows (`materials-csv@v1`, `markdown-note@v1`, `r3_ref_repair_01`).

### 3.1 Built-in Execution Channels

**Decision:** Built-in parse, Markdown, and memory capture/revise implementations are perpetual-probation technical execution channels, not governed capability assets. They do not enter `procedural_candidates`, capability discovery, `settle`, `revoke`, certification, or `active_release`, and their use alone does not make them learned capabilities. Plugin versions control their availability rather than asset revocation. Their real executions may produce S7/STOMP evidence for a distinct candidate, which must pass the complete candidate lifecycle independently.

### 3.2 S2–S5 Contract Finalization

- **S2 (PR02A/B):** `listActiveCapabilityMetadata()` and `listCapabilityHistory(optionId?)` are read-only projections. They return settled/released or historical metadata with evidence references, never implementation bodies or execution entitlement. `bridge_recall(include_procedural=true)` performs a live join without a materialized asset-state shadow.
- **S3 (this ADR; guard fixtures in PR02A/B):** Calibration belongs only to Model fields, execution flow only to `option_event/outcome`, and declarative residue is limited to an archival index or a genuinely cross-domain by-product carrying an `evidence_ref`. No outcome or calibration is copied into ordinary facts.
- **S4 (PR03A/B):** The execution result distinguishes `success`, `failure`, `denied`, `cancelled`, and `reconcile_required` while preserving existing STOMP `success/failure/blocked` rows and stable reasons. `projection_loaded` is never an execution outcome. Composite flow execution additionally uses internal `waiting_children` state, which is not a conclusive outcome and never proves success; the root outcome is written only after required child runs complete. Native code, controlled NL fulfillment, and implementation-backed flow fulfillment all require an authorized execute decision and produce no direct NL-to-tool action.
- **S5 (design here; implementation in Stage B):** The event-chain read projection links `subtask_event -> plan_run -> planner_event/decision -> option_event -> observations/outcome -> model_event`, with J/revision lineage, `memory_uri`, host/run/external IDs, and evidence modes. It is a read model for later `memory_why`/export, not a new event or relation family.

### 3.3 State Ownership

| State | Authority | Prohibited use |
|---|---|---|
| Candidate `proposed/approved/evaluating/registered/dormant/rejected` | Schema 14 intake and registration workflow | Planner eligibility or proof that an Option exists |
| Learning `dormant/observing/candidate_ready/evaluating/probation/active_release/dormant_watch` | Observation context or `LearningRun` | Option/Model asset status |
| Option/Model `probation/settled/revoked/dormant` and existing compatibility states | Registration and governed asset lifecycle APIs | Inference from candidate status alone |
| `active_release` | The governed release selector for exactly one eligible Option version | Candidate self-promotion or a second release table |

Only the registration gate creates or updates authoritative Subtask/Option/Model rows from a candidate. Registration preserves deterministic proposed IDs where applicable and records the candidate-to-asset mapping, approval/mandate references, and evaluation references through existing registration/governance evidence rather than a new relation.

---

## 4. Complete `subtask + Option + Model` Bundles and Schema 14 Conventions

**Decision:** Stage A forbids Option-only learning. Every procedural candidate MUST propose a complete `LearningBundle` containing `proposed_subtask`, `proposed_option`, `proposed_model`, `premise_ids`, `candidate_kind`, and `package_ref`.

- `task_signature` maps strictly to `proposed_subtask` inside the candidate row and NEVER creates or mutates an authoritative `subtasks` row prior to verifiable operator or standing-policy approval, evaluation, and registration.
- When `task_signature` is `null` (insufficient/unknown evidence), evidence cannot be grouped safely; no LLM guess may fabricate a `task_signature`.
- Concrete verified trajectories reuse compatible existing Option/Model implementations (`pi_ref`, implementation version) or create lineage-preserving versions via `parent_option_id`, `parent_version`, and `origin_event_id`. Existing implementations are never duplicated merely because a new task signature was inferred.
- **Schema 14 minimality:** `schema/14_procedural_candidates.cozo` keeps the exact 16-column specification (`candidate_id` key, `status_idx`, `idempotency_idx`). Namespace, `principal_id`, and `candidate_version` are carried deterministically in `candidate_id` derivation (`sha256(namespace, principal_id, idempotency_key)`), `task_signature`, `proposed_subtask.context`, `proposed_option.lin_version`, and `TrajectoryPolicyPackage.version`—never by adding extra unapproved columns or tables.

### 4.1 Candidate Persistence and Evidence Boundaries

**Decision:** Schema 14 is the pre-registration proposal authority; STOMP is the execution and evaluation evidence authority. A procedural candidate is constructed from validated DocumentProjection, S7/sidecar, or native STOMP evidence and preserves source/evidence references rather than copying execution payloads. An unexecuted candidate MUST NOT create fictitious `plan_run`, execute-decision, Option-event, observation, or outcome records. Sidecar evidence may propose but cannot release.

The separate relation is intentional. Although an `options.status="candidate"` design could be made safe with exhaustive default-deny filters, it would conflate candidate and asset state machines, weaken existing required asset-field semantics, complicate three-row bundle idempotency, and require every current and future asset reader to exclude proposals. Schema 14 provides structural isolation and one-row bundle intake while keeping the Option/Model TypeScript shapes shared.

`FactCandidate` follows a different persistence model: it is a rebuildable S6/nu-gate admission payload derived from retained evidence. Once admitted, `facts + J/<` and optional source links are authoritative; rejected or insufficient assertions remain projections rather than facts. Stage A therefore adds no `declarative_candidates` relation, Schema 15, preference store, or combined admission lifecycle. If a future durable truth-review queue is required, it needs a separate reviewed ADR decision and remains a rebuildable projection rather than a second fact authority.

---

## 5. Passive Activation, Hierarchy, and Concrete-First Stage A Boundary

**Decision:** Learning activation is strictly passive and observation-driven. Forced seed tasks are prohibited.

The Stage A procedural/declarative hierarchy is:

```text
Runtime observation metadata (runtime hypothesis; read-side projection only)
  -> declarative FactCandidate (S6/nu-gate -> facts + J/<)
     OR concrete procedural candidate (S1: concrete_option | trajectory_policy)
  -> independent native evaluation + applicable approval
  -> verified declarative fact OR existing/new-version Option + Model
  -> scoped demotion on contradictory evidence
```

- **No abstract Skill generation in Stage A:** Generalization into abstract Skills or generalized NL policies is deferred to Stage B. If no compatible concrete implementation or trajectory-scoped NL policy exists, classification returns `unknown` or `insufficient` (`need_more_evidence`) and retains metadata only.
- **Trajectory-only runtime hypotheses:** Runtime hypotheses are read-side projections scoped to the active episode, never a new memory relation, and expire automatically at the episode boundary. They inform guidance only and never self-promote into persistent verified Options.

---

## 6. Model Anticipation, Actual Post-State, Invariants, Critique, and Drift

**Decision:** Every `LearningRun` tracks explicit `StateTransition` records (`expected_transition` frozen before evaluation, `observed_transition` recorded after native execution) with `pre_state_ref`, `anticipated_post_state`, `actual_post_state`, `postconditions`, `invariants`, `critique_ref`, and `drift_ref`.

- Expected effects MUST be frozen prior to subsequent evaluation; retroactive rewriting of expected effects to fit historical outcomes is prohibited.
- Unknown confidence, probability, state, or cost MUST be represented as `null` or `"uncalibrated"`, NEVER `0`.

Legacy numeric Model fields require an explicit compatibility mapping when their schema cannot represent unknowns. Implementations MUST NOT synthesize `0`, `0.5`, or another numeric value for an unobserved quantity. Where the existing representation is insufficient, record a reviewed contract follow-up instead of silently treating numeric placeholders as measurements or adding an unapproved schema.

### 6.1 STOMP Authority Mapping

`LearningRun` and `StateTransition` are evaluation containers/read projections, not a second execution ledger. Their fields bind to existing authorities as follows:

| Learning payload | Existing authority |
|---|---|
| Expected effects / `anticipated_post_state` | Frozen Model `reasoning_spec` and `anticipation` Model event |
| Observed pre/post state and environment | `option_observations.pre_state/post_state/environment` |
| Output, error, and execution result | Option observations and `option_outcome` |
| `critique_ref` / `drift_ref` | `model_event` of type `critique` / `drift` |
| Selected execution | `planner_event` execute decision and `option_event` |
| Evidence mode | S7 source context and `option_event.execution_json.mode` |
| Independent evaluation | Non-source native Option event/outcome plus held-out evidence references |

No Learning payload may overwrite or duplicate these records. Sidecar-mapped STOMP rows retain `mode="sidecar"` and cannot be relabeled native real.

### 6.2 LearningRun Cardinality, Audits, and Evidence Modes

**Decision:** One `LearningRun` evaluates exactly one `(candidate_id, candidate_version, evaluation_episode_id)` tuple. Additional independent episodes produce additional LearningRuns. The PR01 contract carries these identifiers explicitly and embeds `audits: PrequentialAudit[]`; no standalone audit relation or `learning_run_id` back-reference is required. Every embedded audit MUST match the run's candidate ID, version, and evaluation episode, and at most one conclusive verdict is allowed per `verdict_key`.

The contract distinguishes `learning_evidence_mode` from `evaluation_evidence_mode`, because sidecar history may support proposal while a later native run supports evaluation. Both fields use `real | simulated | sidecar`; mixed modes within either evidence set require explicit separate envelopes rather than silent aggregation. A LearningRun used for release MUST have `evaluation_evidence_mode="real"`, disjoint held-out references, and native execution evidence for the exact candidate procedure/version.

---

## 7. Independent Evaluation Authority

**Decision:** Generator self-scores have zero certification or release authority (`LearningRun.outcome.generator_score` MUST be `null`).

- **Held-out independence (S8-01):** `held_out_evidence_refs` and `learning_evidence_refs` MUST be strictly disjoint.
- **Source-episode exclusion:** Originating source episodes are excluded from independent validation both at audit registration and at verdict recording.
- **Single conclusive verdict:** Each `(candidate_id, candidate_version, evaluation_episode_id)` pair permits at most one conclusive verdict (`supporting` or `contradictory`). Unresolved trials do not count toward support or precision.
- **Evidence mode authority:** `real` is reserved exclusively for native execution evidence; imported/replayed trajectories remain `sidecar`. Sidecar evidence may propose a candidate, but **only independent native evaluation** can verify or release it.
- **Proposed initial evidence gate heuristic (for M0 review):** Two disjoint supporting non-source native evaluation episodes with `precision >= 0.67`. This heuristic is explicitly a review/gating threshold, **NOT calibrated confidence or certification**.
- **Authoritative independence and uniqueness:** Settlement derives source episodes from immutable candidate/policy evidence where available, binds evaluation episodes to native STOMP evidence, and checks historical `verdict_key` values before accepting another conclusive result. Optional caller context MAY supply additional exclusions but MUST NOT be the only authority. Missing or contradictory history fails closed with `reconcile_required`.
- **Automatic settlement:** A standing settlement/release mandate is required in addition to valid evaluation evidence. Automation changes no source-exclusion, verdict-uniqueness, or native-real requirement.

---

## 8. Unified Observation Intake, Authority, Privacy, and Audit — OBS-ADR-01..08

All real observations pass through a single validated intake and split into distinct admission paths without a shared truth/authorization gate:

```text
Real observation -> authority / privacy / namespace / evidence-mode validation
  -> S7 EvidenceEnvelope -> deterministic classification (declarative | procedural | mixed | unknown | insufficient)
  -> declarative: FactCandidate -> S6/nu-gate -> ordinary facts + J/<
  -> procedural: S1 procedural_candidates -> full bundle -> approval + independent evaluation + registration -> Option/Model
```

**Precedence order:**

```text
Decision Gate, mandate, and explicit project/safety rules are hard constraints.
Within them: current user instruction > relevant authoritative declarative context
> historical non-instructional observations.
```

Resolved **OBS-ADR-01 through OBS-ADR-08** decisions (incorporating concrete trajectory, shared sidecar/semantic ingestion, and 0.5.1 unified Option boundaries):

1. **OBS-ADR-01 (Non-overridable authority):** Mandates, explicit project/safety rules, and Decision Gate are hard constraints that cannot be overridden by observations, prompts, or NL policy text. Current user instructions act strictly within them.
2. **OBS-ADR-02 (No extra storage or combined gate):** No observation relation, preference-specific lifecycle, shadow profile, standalone audit/policy relation, Schema 15, or combined truth+authorization gate is added. `FactCandidate` (S6/nu-gate) and S1 `procedural_candidates` remain distinct. Shared sidecar/semantic ingestion produces no duplicate ingestion or asset projection.
3. **OBS-ADR-03 (Privacy, consent, and stable principal identity):** Authorized non-personal operational evidence may be collected passively without additional opt-in (`consent="not_required"`, `principal_id=null`). Personal or behavioral evidence (`personal=true`) requires explicit opt-in (`consent="granted"`) and a stable host-resolved `principal_id` before any persistent observation, candidate storage, or raw-payload retention; pre-consent processing is transient. Namespace alone never identifies a person. Inspection, correction (via existing revision APIs, failing closed with `reconcile_required` on partial state), disablement, retention, and erasure follow host/principal scope.
4. **OBS-ADR-04 (Deterministic classification and concrete lineage):** `declarative`, `procedural`, `mixed`, `unknown`, and `insufficient` classifications are produced deterministically with `classifier_version` and evidence refs. Mixed components share source refs but NEVER share admission or execution authority. Unknown/insufficient inputs remain unmapped or return `need_more_evidence`; nothing is guessed. Concrete procedural candidates preserve `option_id`, `model_id`, `pi_ref`, implementation version, arguments, pre/post state, outcome, verification, and source-episode lineage.
5. **OBS-ADR-05 (Unconfirmed inference and bounded proactive prompts):** Unconfirmed inference never becomes authoritative automatically. Proactive prompts use existing Planner `ask`, `wait`, and `replan` decisions and host approval/event paths, with deterministic IDs over `(candidate_id, prompt_kind, principal_id)`. Replays are idempotent; dismissal/rejection suppresses repetition until a material change and NEVER counts as confirmation. Prompt responses supply evidence or approval input only, never bypassing nu-gate, registration, independent evaluation, or Decision Gate.
6. **OBS-ADR-06 (Read scope):** Declarative memories extend beyond preferences (assertions, corrections, recurring context), but read projections remain bounded: only ordinary `status="in"` facts matching relevance, namespace, validated `principal_id`, sensitivity, and byte/count limits enter Planner context. `FactCandidate`s and `out`, `archived`, `contested`, superseded, or out-of-scope records are excluded.
7. **OBS-ADR-07 (Audit context hashes):** Planner context hashes canonically cover exact injected fact/lineage/revision references, returned Option/policy IDs and versions, retrieval-policy version, and namespace/principal policy inputs. Hidden-audit references stay separate from actor-visible guidance. Context hashes prove exact injected input binding, **NOT complete Planner-state reproducibility**.
8. **OBS-ADR-08 (Compatibility and native held-out authority):** Existing 7 memory-governance tools, 13 total Stage A tools, Planner decision vocabulary, R4 block, 97-record quality boundary, held-out evaluation authority, and `real | simulated | sidecar` mode separation remain unchanged. Additive `fulfillment` metadata and the controlled NL fulfillment handler in `NativeAdapter`/`OptionExecutor` (implemented in PR03A) are reviewed contract extensions, not permission to bypass execution or approval checks.

*(Expected contract outcomes for `OBS-C01..10`, owned by PR01B/Line 2, are gated at M0/W13 before PR03 classification or PR04 learning/prompt work begins.)*

---

## 9. Unified Procedural Options, Controlled NL Fulfillment, Fan-Out, Fixed Horn Rules, and Why-Provenance (Spec 0.5.1)

### 9.1 `candidate_kind` and Immutable `TrajectoryPolicyPackage`
- Schema 14 discriminates `candidate_kind = "concrete_option" | "trajectory_policy"`. Both require complete `subtask + Option + Model` bundles, approval, independent native evaluation, registration, and Decision Gate.
- `concrete_option` references a controlled implementation and preserves implementation/version lineage.
- `trajectory_policy` references an immutable `TrajectoryPolicyPackage` (`schema_version = "trajectory-policy-v0.1"`) with `proposed_option.pi_type = "natural_language"` instead of fictitious code implementations. `package_ref` identifies either package; `package_hash` commits to its exact normalized contents (`sha256` of canonicalized package excluding mutable wrapper state).
- **Immutable merges:** Merging compatible policies creates a new immutable version carrying `parent_policy_refs` and source-episode unions. Verified originals are never overwritten; paraphrases or shared episodes never inflate support or duplicate verdicts. Material changes to condition, scope, compatible actions, or declared/expected effects require reevaluation.
- Reserved `plan_templates` remain disabled.

### 9.2 Additive `planner_options` Metadata and Controlled NL Fulfillment
- `planner_options` adds `fulfillment = "natural_language" | "implementation"` derived deterministically from `option.pi_type` (`pi_type === "natural_language"` -> `"natural_language"`, otherwise `"implementation"`), along with exact policy/implementation versions, schemas, trajectory scope, and declared effects, preserving all existing implementation-backed fields.
- Both fulfillment kinds execute exclusively via `planner_decision.execute(option_id)` after approval, package/mandate check, and registration through Decision Gate.
- **Controlled NL fulfillment (superseding earlier planning assumption that `OptionExecutor` needed no changes; implemented in PR03A):**
  - `NativeAdapter`/`OptionExecutor` must dispatch `pi_type="natural_language"` through a registered controlled host-inference handler. **If no handler is registered, execution MUST block** (`gate: "blocked"`); uncontrolled LLM fallbacks are forbidden.
  - Authorized NL execution covers **only** its approved policy version (`package_hash`), inference budget, privacy/sanitization constraints (no raw personal payloads, secrets, or hidden chain-of-thought), declared effects vocabulary, and structured output schema.
  - Prompt-injection patterns or schema violations in NL inputs/outputs fail/block cleanly without self-certification.
  - **No direct NL-to-tool execution:** NL output cannot invoke tools or mutate code/state directly. Every downstream tool or code action requires a separate authorized `planner_decision.execute(option_id)` against a registered implementation-backed Option.

### 9.2.1 Untrusted Implementation Security and Host Permissions

- `package_hash` proves implementation identity/integrity, not safety, correctness, or certification. Approval grants authorization within a stated scope and does not replace code review or independent evaluation.
- Candidate implementation code remains untrusted until the applicable review and gates pass. Execution requires sandboxing or an equivalent isolation boundary, least-privilege mandates, controlled effects, and resource limits; a candidate, source document, hash, or prompt cannot expand those boundaries.
- Host permission mapping reuses the host's existing permission and approval mechanisms. Candidate registration, NL output, and learned evidence cannot grant broader host permissions, suppress a required decision, or bypass the Decision Gate.
- Sandboxing and host permission mapping are PR03 execution requirements; PR01 introduces no code-execution behavior or production-security acceptance claim.

### 9.3 Deterministic Retrieval and Mem/Rocks Authority
- Fixed Cozo filters enforce hard eligibility (namespace, principal, episode/task compatibility, lane, non-revoked/non-dormant/non-superseded status, sensitivity, and authorized effects).
- Deterministic application-layer ranking orders by episode/task/action/implementation proximity, evidence status, current version, and deterministic ID tie-breaks within count/byte bounds.
- Mem serves as an episode cache; **RocksDB is the persistent authority**. Current placeholder embeddings are NOT semantic scores and cannot drive HNSW claims or override hard filters.

### 9.4 Prequential Fan-Out Audit (`PrequentialAudit`)
- After the Planner selects an authorized Option and before actual implementation or inference executes, every eligible hidden candidate with compatible trajectory scope/action and frozen falsifiable `EffectPredicate`s is registered as a pending `PrequentialAudit` inside `LearningRun` / evaluation payloads (no standalone audit table).
- **Identities:**
  - `audit_id`: deterministic hash of `(candidate_id, candidate_version, evaluation_episode_id, selected_option_event_id, predicate_hash)`.
  - `verdict_key`: deterministic hash of `(candidate_id, candidate_version, evaluation_episode_id)`, permitting **at most one conclusive verdict per candidate per episode**.
- **Exclusion and overflow:** Source-episode and duplicate-verdict exclusions are checked both at audit registration and at verdict recording (including retries, restarts, and delayed/terminal feedback). Overflow beyond a step's deterministic audit budget remains pending and visible without dropping provenance, adding effects, or blocking unrelated authorized execution; a required candidate-evaluation run cannot proceed without its frozen audit.
- **Distinct-procedure rule:** One authorized execution produces at most one Option event and may yield multiple independent per-candidate verdicts (`supporting | contradictory | unresolved`), **but cannot validate a distinct implementation or NL policy without that procedure's own approved native execution**.

### 9.5 Fixed Reviewed Horn Rules and Sanitized Why-Provenance
- **Fixed Horn/Datalog queries (`fixed-horn-v0.1`):** Only the four reviewed rule identifiers — `affected`, `guidance_eligible`, `option_retrievable`, and `contested` — may derive explicit dependency and eligibility consequences. They are versioned read-only queries over existing relations and service semantics, not new R1–R4 rule assets or direct write paths:
  - `affected` follows existing J/justification dependencies and `findAffectedFacts` semantics.
  - `guidance_eligible` applies existing fact status, evidence, namespace/principal, sensitivity, and read-projection constraints.
  - `option_retrievable` applies existing Option/Model bindings, lifecycle/release status, scope, and Planner hard filters.
  - `contested` reads existing conflict/governance status without creating canonical facts or support.
  - Arbitrary LLM-generated Horn rules, unsafe recursion/negation, unauthorized effects, and `R4` activation are blocked.
  - Derived consequences propagate only dependency/eligibility/conflict state (preserving alternative valid justifications); they **NEVER transfer independent support, canonical fact status, mandates, budgets, or execution authority**. Revision and demotion writes continue through existing governed APIs.
- **Why-provenance (`WhyProvenanceLink`):** A sanitized read projection, never a separate write-side J or event ledger. `source` resolves to S7/DocumentProjection/sidecar references; `merge` to immutable parent refs and `lin_*`; `audit` to LearningRun/PrequentialAudit and selected Option events; `approval` to host/registration approval and mandate evidence; `fulfillment` to Planner/Option/Model events; and `propagation` to J/revision records and affected entities. It carries versions and hashes without raw personal payloads, secrets, or absolute host paths. `memory_why` remains a Stage B interface over this projection.

---

## 9A. Simplified Composite Option Flow and Runtime Evidence (Spec 0.7.0)

**Decision:** Composite execution reuses the existing `subtask + Option + Model` candidate and OptionExecutor/Planner/Scheduler boundaries. It does not add a Chain asset, a Planner candidate component, a `FlowInterpreterPlanner`, a `FixedFlowPlanner`, a second Option executor, or a new relation. Schema 14 retains its existing columns and candidate kinds.

### 9A.1 Option-owned reusable flow

- A reusable fixed flow is an immutable implementation package referenced by a `concrete_option` candidate through `package_ref` and committed by `package_hash`. Its public fulfillment remains `implementation`; no third fulfillment kind is introduced.
- The package contains complete child `subtask + Option + Model` bundle references and exact versions, ordered steps, a bounded conditional branch, schema-checked argument bindings, declared effects/budgets, and fixed failure exits. General DAGs, unbounded recursion, and arbitrary Planner generation remain outside Stage A.
- The flow is the Option's procedure. A dynamic Planner may create a run-specific plan through existing decisions, but only a reviewed, independently evaluated reusable flow becomes an Option package. Planner instructions never become a second store for task-specific flows.
- Material flow, child bundle, implementation, or Model changes require a new Option version or scoped reevaluation. A dynamic Planner change is a new evaluation environment and does not automatically create an Option version.

### 9A.2 OptionExecutor and nested STOMP execution

- OptionExecutor is the only owner of Option implementation semantics, including flow interpretation. It dispatches child executions through the existing Planner/outbox contract rather than recursively invoking child implementations outside that contract.
- Every child execution instantiates a complete STOMP chain with its own subtask, Option, Model, mandate, Planner decision, and Option/Model events. A child run may use an independent Planner binding at runtime; that binding is execution evidence, not a candidate component.
- Composite execution follows `waiting_children → resume → complete`. The root Option MUST NOT record a conclusive success outcome before all required child runs complete. Legitimate waiting is distinguishable from a crashed execution missing its outcome; restart and replay reuse deterministic parent/child identities and never duplicate side effects.
- Fixed failure branches defined by the Option package execute deterministically. Unscripted recovery returns to the task Planner. Every downstream action still requires its own authorized `planner_decision.execute` and Decision Gate.

### 9A.3 Scheduler and dynamic Planner boundaries

- Scheduler is shared runtime infrastructure outside the learned bundle. It provides inbox/outbox persistence, leases, timers, decision dispatch, outcome feedback, and generic resume triggers. It does not parse flow packages, select tools, choose recovery policy, determine success, or enter the Option package hash.
- The dynamic task Planner remains a control-plane service outside the learned bundle. Execution evidence records Planner ID, instructions/inference versions, actual host/model information, context/options hashes, decisions, and outcomes without hidden chain-of-thought. These records support audit and drift evaluation without requiring deterministic LLM replay.
- Normalized execution errors include at least `invalid_arguments`, `tool_unavailable`, and `permission_denied`. Retry counts derive from persisted Planner/Option event history. Argument correction is bounded, tool replacement selects another authorized complete child bundle, and permission denial never retries automatically.

### 9A.4 Evidence and evaluation

- S7/S8 mappings preserve Option flow hashes, complete child bundle/version references, parent/child STOMP runs, normalized errors, parameter mappings, branches, retries, and Planner decision/version evidence. Missing bindings remain `unknown`/`null`.
- Parent and child Models produce independent verdicts. Child success never independently confirms the parent composition; the parent requires its own expected-effect evaluation on disjoint native episodes with source exclusion and verdict uniqueness.
- Internal lineage required for flow recovery and S8 evaluation is not activation of the public S5 `memory_why`/decision-chain export, which remains Stage B.
- PR03A (#5) owns runtime/ADR implementation, PR03B (#6) owns S7 mappings, PR04A (#7) owns flow-candidate synthesis, PR04B (#8) owns S8 evidence, and PR05A/B (#9/#10) jointly prove W15 acceptance. PR02A/B (#3/#4) retain their existing scope. PR05C (#21) owns W16 final revalidation.

---

## 10. Lifecycle Atomicity, Recovery, and Rollback

**Decision:** Registration and lifecycle operations use deterministic IDs, existing ledgers, and fail-closed reconciliation rather than a parallel approval queue or recovery store. Every write is idempotent under its candidate/workflow idempotency key.

| Step | Authority and required recovery behavior |
|---|---|
| Approval | Candidate ID plus host/registration `approval_ref`; replay reuses the same approval and never creates authority from a prompt alone |
| Package verification | Verified immutable `package_hash` and mandate; mismatch leaves the candidate unregistered and creates no asset |
| Option/Model probation | Deterministic proposed Subtask/Option/Model IDs and bindings; a partial bundle returns `reconcile_required`, is never executable, and retry repairs rather than duplicates it |
| Evaluation | Deterministic LearningRun/audit/Option-event IDs; an existing Option event without outcome requires reconciliation unless it is in a valid `waiting_children` state with resumable child evidence, and must never blindly replay side effects |
| Settle/release | Existing lifecycle evidence plus one governed `active_release`; replay cannot duplicate release/history or promote a candidate directly |
| Revoke/dormant | Existing asset status and revision/propagation records; historical rows remain queryable and cannot reload as active |

A crash before a commit has no effect; a crash after a commit replays by deterministic identity and returns `reused` where completed. Unknown or contradictory partial state returns `reconcile_required` without deleting evidence. Rollback publishes a new governed Option/Model version pointing to an approved prior package; it does not physically delete governed assets or rewrite verified history.

---

## 11. M0 / W13 Review Gate Checklist (Pending Reviewer Sign-Off)

Before PR03 classification or PR04 learning/prompt work begins, the experienced reviewer and domain owner must review and approve:

- [ ] **OBS-ADR-01..08:** authority precedence, no extra storage/combined gate, personal consent + `principal_id` + erasure, deterministic classification + concrete lineage, unconfirmed inference + bounded prompts, bounded declarative read scope, context hash scope, and compatibility red lines.
- [ ] **OBS-C01..10 (PR01B deliverables):** explicit expected results and recorded test iterations before PR03/PR04.
- [ ] **Concrete trajectory fixtures & heuristic:** `alpha`/`beta`/`gamma-heldout`/`delta-heldout` and negative fixtures; proposed two-supporting-non-source-episode / `precision >= 0.67` heuristic (**explicitly not calibrated confidence or certification**); Stage A no-abstract-generation boundary.
- [ ] **0.5.1 Unified Option & fan-out contracts:** public `planner_options` additive `fulfillment` schema, NL inference budget/privacy and effect vocabulary, controlled fulfillment-handler requirement, deterministic retrieval/bounds/hash, `audit_id`/`verdict_key` and fan-out overflow bounds, fixed Horn rule set (`affected | guidance_eligible | option_retrievable | contested`), and merge/propagation why-provenance.
- [ ] **0.5.1 Authority and recovery decisions:** built-ins, state ownership, candidate/asset mapping, STOMP and J/revision authority, LearningRun cardinality/evidence modes, and lifecycle crash recovery.
- [ ] **0.6.0 Delegated authority:** standing-mandate schema, operator and `policy_auto` evidence, automatic-versus-escalated transitions for both procedural and declarative lanes, settlement/release mandates, exception prompts, policy expiry/revocation, and no-prompt and escalation acceptance paths.
- [ ] **0.6.0 Evidence and compatibility:** complete trajectory namespace/principal/task-signature checks, authoritative source/verdict history, automatic-declarative admission through S6/ν-gate only, and an explicit legacy unknown-value representation with no synthesized measurements.
- [ ] **0.7.0 Composite Option flow:** Option-owned flow packages, complete child bundle/version bindings, OptionExecutor pending/resume, generic Scheduler boundaries, dynamic Planner execution evidence, normalized recovery, independent parent/child verdicts, and no Chain asset, Planner candidate column, second executor, or plan-template activation.
- [ ] **Independent reproduction:** clean isolated Mem + RocksDB verification of PR01A/B tests and full baseline with zero red/unclassified tests.

---

## 12. Stop Conditions, Compatibility Red Lines, and Change Log

### Compatibility Red Lines (Invariant)
- Preserve `R4` blocked (`rules` status/gate unchanged).
- Preserve all 7 memory-governance tools (`memory_set`, `memory_get`, `memory_query`, `propose_option`, `memory_retract`, `settle`, `revoke`) and 13 total Stage A tools.
- Preserve historical IDs (`legacy_parse_csv`, `legacy_model_parse_csv`, facts, justifications `J/≺`), Option↔Model bindings, evidence-mode separation, and the **97-record quality boundary** (604 `original_match` vs. 97 `corrected_pending_source_review`).
- Never use production port `9070`, `.data/mnestic`, or production Markdown roots; never write directly to mnestic outside `MnesticClient`; never auto-edit `AGENTS.md`; never silently delete an unknown `_next` relation (always return `reconcile_required`).

### Change Log
- **0.1.0 (2026-11-21):** Initial lifecycle ADR requirements (Schema 14, `StateTransition`, `LearningBundle`, `LearningRun`, reversible migration, `propose_option` bypass decision, independent evaluation).
- **0.2.0–0.4.0 (2026-11-22–2026-11-24):** Incorporated unified observation intake (`OBS-ADR-01..08`), non-preference declarative memories, stable `principal_id` consent boundary, bounded proactive prompts, concrete verified-trajectory-first hierarchy, and Stage B deferral of abstract skills.
- **0.5.0 (2026-11-24 / PR01A draft 2026-11-27):** Added `candidate_kind="concrete_option" | "trajectory_policy"`, immutable `TrajectoryPolicyPackage`, restricted `EffectPredicate`, additive `planner_options.fulfillment`, controlled `NativeAdapter`/`OptionExecutor` NL fulfillment requirement, `PrequentialAudit` (`audit_id`/`verdict_key`), deterministic retrieval, fixed reviewed Horn rules, and sanitized why-provenance. Status: `proposed_for_m0_review` (no implementation acceptance claimed).
- **0.5.1 (2026-12-05 / experienced-review refinement):** Clarified built-in governance; S2–S5 finalization; candidate persistence and candidate-to-asset mapping; state ownership; LearningRun cardinality, embedded audits, and learning/evaluation evidence modes; STOMP and J/revision authority mappings; fixed-Horn and why-provenance read projections; lifecycle release ordering, atomicity, recovery, and rollback; and untrusted-code isolation, least-privilege mandates, and host permission boundaries. No Schema 15, relation, tool, decision type, or runtime acceptance claim is added.
- **0.6.0 (delegated-authority refinement):** Added operator and standing-policy (`policy_auto`) approval evidence, transition-specific automatic-versus-escalated behavior, verifiable host authority, automatic declarative admission through S6/ν-gate, authoritative source/verdict history, and settlement/release mandates. Automatic behavior is prohibited for new executable code, expanded scope/effects/budgets, missing consent, material changes, and unresolved conflicts. No new lifecycle state, Schema 15, approval/audit/release relation, host tool, Planner decision type, or combined admission gate is introduced. Planning only; no implementation or acceptance claim.
- **0.7.0 (2026-12-24, simplified composite-flow refinement):** Defined immutable implementation-backed Option flow packages, complete nested STOMP execution, OptionExecutor `waiting_children → resume → complete`, normalized recovery, dynamic Planner execution evidence, independent parent/child verdicts, and generic Scheduler infrastructure. Kept `subtask + Option + Model` candidates, Schema 14, two candidate/fulfillment kinds, PR02A/B scope, and reserved plan templates unchanged. Added FLOW-01–08/DS-21–26 and PR05C (#21) for W16 final revalidation. Planning only; no implementation or acceptance claim.
