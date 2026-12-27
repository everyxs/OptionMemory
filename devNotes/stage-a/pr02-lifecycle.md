---
lang: en
canonical: devNotes/stage-a/pr02-lifecycle.md
translation_status: reviewed
owner: Line 1
spec_version: 0.6.0
status: in_iteration
change_control: Follow iterative-testing.md
source_commit: ec6e40c
reviewed_at: 2026-11-21
---

# PR02: Governed Lifecycle and Procedural Recall

## Objective

Prove the governed Skill lifecycle end to end: identify → approve → package/mandate gate → probation → real execution → settle → `active_release` → revoke/dormant. Learning may not propose bundles until this lifecycle works. PR01's schema, contracts, and migration are complete.

## Deliverables

- Candidate identification over Markdown/Skill projections and registration through approval + package hash + mandate.
- Atomic Option/Model probation → settle → `active_release`; revoke → dormant history.
- S4 governed Skill execution through NativeAdapter/OptionExecutor.
- `bridge_recall(include_procedural=true)` live S2 join with settled/released metadata only.
- Demotion index and narrative-side trichotomy tests.
- `tests/procedural-lifecycle.test.ts` and `tests/procedural-recall.test.ts`.
- `scripts/stage_a_lifecycle_acceptance.ts` returning `STAGE_A_LIFECYCLE_PASS` only after all assertions pass.

## Internal API

Place candidate/lifecycle operations in `src/api/procedural-candidates.ts` and read-side capability queries in `src/api/capability-read.ts`:

```ts
export async function identifyProceduralCandidate(input: {
  source_kind: SourceKind;
  source_ref: string;
  task_signature: TaskSignature | null;
  proposed_subtask: unknown;
  proposed_option: unknown;
  proposed_model: unknown;
  package_ref: string;
  evidence_mode: EvidenceMode;
  idempotency_key: string;
}): Promise<{ gate: "pass" | "blocked"; candidate_id: string; reused: boolean; reason?: string }>;

export async function approveProceduralCandidate(input: {
  candidate_id: string;
  actor: string;
  approval_ref: string;
}): Promise<{ gate: "pass" | "blocked"; candidate_id: string; reason?: string }>;

export async function registerApprovedCandidate(input: {
  candidate_id: string;
  package_hash: string;
  mandate: unknown;
}): Promise<{ gate: "pass" | "blocked" | "reconcile_required"; option_id?: string; model_id?: string; reason?: string }>;

export async function listActiveCapabilityMetadata(): Promise<unknown[]>;
export async function listCapabilityHistory(optionId?: string): Promise<unknown[]>;
export async function revokeCapability(optionId: string, arbiter: string, reason: string): Promise<unknown>;
```

## Invariants

- Only `approveProceduralCandidate` changes `proposed → approved`.
- Only `registerApprovedCandidate` computes/verifies `package_hash`, creates Option/Model, and marks the candidate registered.
- Unapproved/mismatched/mandate-missing candidates never create an Option or Model.
- Partial writes produce `reconcile_required`; retry reconciles by ID instead of creating another asset.
- Existing direct `propose_option` remains compatible for old assets, but Skill-like candidate registration cannot bypass the new gate.
- Seven memory-governance tools remain unchanged.

## Lifecycle fixture

Use a local immutable test Skill:

```text
source_ref = fixtures/skills/read-only-note/SKILL.md
task_signature.goal = "Read one local note and return its declared value"
allowed_effects = ["read"]
implementation package = SKILL.md + local read-only script
```

## Acceptance assertions

- Candidate has no executable Option before approval.
- Registration creates one atomic Option and one Model with matching bindings.
- Planner execute records real input/output/error observations and outcome.
- `active_release` selects exactly one version.
- Revoke hides the capability from the next default recall while preserving dormant history.
- `bridge_recall(include_procedural=true)` returns metadata only, never implementation text or execution authority.
- Built-ins and probation/revoked/dormant assets are excluded by default.
- Lifecycle crash/retry/restart creates no duplicate Option, Model, event, or release.
- `node scripts/stage_a_lifecycle_acceptance.ts` returns `STAGE_A_LIFECYCLE_PASS` only after all rows are queried and verified.

## Author self-tests

- **LIFE-01:** unapproved candidate and host-callable registration bypass are blocked.
- **LIFE-02:** text `content_hash` cannot serve as implementation `package_hash`.
- **LIFE-03:** partial Option/Model registration returns `reconcile_required`, not half an asset.
- **LIFE-04:** denial/cancellation is not success; real execution records observations and outcomes.
- **LIFE-05:** settle/revoke/active_release changes appear on the next recall with no materialized shadow.
- **LIFE-06:** built-ins never enter capability discovery; revoked capabilities never reload from history.
- **LIFE-07:** outcomes and calibration never become independent declarative facts.
- **LIFE-08:** crash/retry/restart creates no duplicate Option, Model, event, or release.

## Unified observation authority boundaries

PR02's procedural lifecycle remains unchanged and is the only path that can approve, register, release, or revoke a procedural candidate. Proactive prompts may supply approval input to these existing APIs, but a prompt response itself changes no candidate, fact, Option, Model, release, or execution state.

Additional invariants:

- `approveProceduralCandidate` remains the sole `proposed → approved` transition; `registerApprovedCandidate` remains the sole registration path.
- Declarative candidates never use procedural approval/registration APIs; they proceed through S6/ν-gate to facts + J/≺.
- Mixed observations produce separate declarative and S1 components with shared source references but independent admission and recovery.
- Prompt approval never replaces package verification, mandate checks, independent held-out evaluation, or Decision Gate.
- A prompt response is not independent execution evidence and cannot settle, certify, or authorize an Option.
- Recall/read annotations distinguish candidates, active declarative memories, and released procedural assets; no candidate becomes an active suggestion merely because it was observed.

### Additional author self-tests

- **LIFE-09:** prompt-only approval cannot approve, register, release, or execute a candidate; only the existing approval/registration APIs work.
- **LIFE-10:** a declarative or mixed candidate cannot create an Option through the procedural path without its complete S1 bundle and independent evaluation.
- **LIFE-11:** prompt replay creates no duplicate approval, registration, release, Option event, or revision, and dismissal/rejection is not approval.
- **LIFE-12:** partial mixed-candidate admission returns `reconcile_required`; declarative and procedural components cannot share authority or half-register each other.
- **LIFE-13:** recall/read annotations do not present candidates as active declarative memories or released capabilities, and source links remain distinct from J/≺.

## Concrete trajectory lifecycle

Reuse concrete verified trajectories and existing implementations whenever possible. A concrete procedural candidate references the observed `pi_ref`, implementation version, arguments, pre/post state, outcome, and verification lineage. It must not be converted into an abstract skill in Stage A.

Reuse an existing Option/Model when compatible. If a new version is required, preserve lineage through `parent_option_id`, `parent_version`, and `origin_event_id`; never duplicate an implementation merely because a new task signature was inferred. Registration still computes/verifies `package_hash`, enforces mandate and approval, and requires independent evaluation before release.

Additional author self-tests:

- **LIFE-14:** a concrete trajectory reuses the observed implementation or creates a lineage-preserving version with no duplicate Option/Model.
- **LIFE-15:** implementation/package mismatch, rejected verification, or sidecar-only evidence cannot produce release; revoked/dormant assets never reload from history.

`devNotes/stage-a/concrete-learning-tests.md` defines the concrete fixture, reuse, mismatch, duplicate, and rejected-verification scenarios. Abstract procedural generation is deferred to Stage B.

## Unified fulfillment and propagation lifecycle (0.5.0)

Both `candidate_kind="concrete_option"` and `candidate_kind="trajectory_policy"` contain complete Option + Model proposals and use the existing approval/package/mandate/registration lifecycle. An NL Option uses `pi_type="natural_language"` and an immutable structured policy package rather than a fictitious code implementation. Registration verifies its normalized policy/package hash, scope, predicates, and declared inference/effects.

`planner_options` lists both fulfillment forms with an additive discriminator. `planner_decision.execute(option_id)` passes either kind through Decision Gate. Implementation-backed Options use the existing controlled implementation path; NL Options require a controlled NativeAdapter/OptionExecutor fulfillment handler. An unavailable handler blocks. This is a scoped extension to OptionExecutor, not an execution-gate bypass or a new host tool family.

An authorized NL execution permits only the approved policy version, host inference budget, and declared effects. Any tool/code action recommended by its output requires another valid Planner decision selecting an authorized Option. Raw observations, candidate text, and model self-scores never confer execution authority.

Policy merges create immutable versions with parent policy/version references, source-episode unions, normalized policy/effect hashes, and proposer/validator versions. They never overwrite verified originals, sum supporting votes, or treat paraphrases as independent corroboration. Material policy/scope/action/effect changes require appropriate reevaluation.

Fixed reviewed Horn/Datalog rules may derive `affected`, `guidance_eligible`, `option_retrievable`, and `contested` from explicit status/dependency evidence. Propagation is scoped and provenance-linked:

- `affected` requires reevaluation; it is not automatic invalidity.
- Required contradictions can lead to demotion through existing lifecycle APIs; alternative valid justifications can preserve eligibility.
- Support does not automatically flow to dependents, merge children, or semantically similar Options.
- Observed declarative claims still use FactCandidate → S6/ν-gate → facts + J/≺; no outcome-as-fact conversion or generated-rule activation is permitted.

Additional author self-tests:

- **LIFE-16:** an NL Option follows the full bundle/approval/package/mandate/registration path, and a missing NL handler or excessive effect/budget blocks execution.
- **LIFE-17:** an NL policy cannot directly invoke tools; a recommended tool action requires a separate authorized execute decision through Decision Gate.
- **LIFE-18:** policy merges preserve immutable parent versions and source lineage without duplicate support; material changes require reevaluation.
- **LIFE-19:** required contradictions propagate `affected`/demotion only through explicit dependencies, while alternative justifications and unrelated Options remain intact.
- **LIFE-20:** no propagation expands allowed effects, budgets, mandates, tool counts, or declarative status, and arbitrary Horn rules cannot activate.

`devNotes/stage-a/procedural-options-tests.md` defines the unified lifecycle, fan-out, propagation, and negative scenarios.

## Stop conditions

- Do not implement PR03 connectors or PR04 Learning Planner.
- Do not let proactive prompts bypass lifecycle, evaluation, or Decision Gate checks.
- Do not generate abstract skills or generalized NL policies in Stage A; trajectory-level NL Options are not a shortcut around full Option registration.
- Do not let NL output invoke tools directly or let an unregistered fulfillment handler execute.
- Do not treat propagation as independent evidence or authority.
- Do not accept generated prose as lifecycle evidence.
- Do not merge before migration/rollback, negative suite, and lifecycle acceptance pass.

## Delegated authority and lifecycle hardening (0.6.0)

`approveProceduralCandidate` accepts only resolvable operator or `policy_auto` evidence. A standing mandate may approve compatible low-risk candidates without repeated prompts, but new executable code, expanded scope/effects/budgets, missing consent, material changes, and unresolved conflicts require operator escalation. PR02A implements evidence validation and lifecycle boundaries; PR04A owns the standing-policy learning automation engine.

Registration validates exact trajectory namespace, principal, task signature, compatible action, and `pi_ref`. Missing context fails closed where required. Probation execution remains Planner-authorized through Decision Gate and existing STOMP records.

Settlement derives source episodes from immutable evidence where available, binds evaluation episodes to native STOMP evidence, and checks historical `verdict_key` values before accepting another conclusive result. Optional caller context may add exclusions but is not the sole authority. Automatic settlement/release additionally requires a standing mandate for the exact capability/version and valid independent non-source native evidence.

Implement DEL-02–06 from `concrete-learning-tests.md`: valid delegated approval/registration, escalation, automatic evaluation/release when authorized, material-change invalidation, and safe automatic demotion/replay. Preserve unknown values as null/uncalibrated and keep unified `planner_options` retrieval in PR04A.

### Legacy Model Float compatibility & PR02A scope boundary (`0.6.0` review resolution)

- **Legacy Float representation (`legacy-model-unknown-compat-v0.6.0`):** `schema/05_options.cozo` (`eps_value: Float`) and `schema/06_models.cozo` (`achievable_probability`, `prediction_error`, `eps_value: Float`) are non-nullable legacy columns and are not silently altered in PR02A. When `observed=false` or `eps_source="uncalibrated"`, `0`/`0.5` exist strictly as wire-only placeholders (`legacy_float_wire_only: true`); authoritative `null`/uncalibrated semantics live in `evidence_spec.calibration`, `calibration_history`, `cost_model`, and `projectModelCalibration()` (exposed on S2 reads). Unknown `null` values on calibrated models are rejected by `validateCandidateUnknownSemantics`.
- **Shared authority contract reuse:** Delegated-authority reference types and base validators (`APPROVAL_KINDS`, `AUTHORITY_TRANSITIONS`, `AuthorityBudget`, `AuthorityScope`, `AuthorityEvidenceReference`, `StandingPolicyReference`, `validateAuthorityEvidenceReference`, `validateStandingPolicyReference`, `findAuthorityDiscrepancies`) are reused directly from `src/datastore/evidence-envelope.ts` (PR01B) without modifying Line 2 files. `LEARNING_CONTRACTS_SPEC_VERSION` remains `"0.5.1"` for PR01A migration-test compatibility while `DELEGATED_AUTHORITY_SPEC_VERSION` records `"0.6.0"`.
- **Claim boundary:** PR02A proves governed lifecycle boundaries, `host_event`-backed authority/evidence validation, complete trajectory scope checks, immutable source-episode and historical `verdict_key` enforcement, and `DEL-02–06` boundary cases. Unified `planner_options` retrieval and standing-policy learning automation belong to **PR04A**; full `GATE-NL` and real-host acceptance belong to **PR03/PR05**. This does not claim `STAGE_A_LEARNING_PASS`, production certification, or the W16 Stage A exit.

### Review iteration log (`0.6.0` local verification)

- **Iteration 1 (scope-divergence & fallback review):** Probe caught `identifyProceduralCandidate` accepting divergent `input.namespace`/`principal_id` versus `proposed_subtask.context` (fixed to fail closed) and silent `"default"` namespace fallbacks in `identifyProceduralCandidate`, `verifySettlementOrReleaseAuthority`, and `rollbackCapabilityRelease` (removed).
- **Iteration 2 (contract duplication review):** Removed parallel authority types/validators from `src/runtime/learning-contracts.ts` and rewired `src/api/procedural-candidates.ts`, `src/api/capability-read.ts`, and tests to reuse `src/datastore/evidence-envelope.ts` directly.
- **Iteration 3 (test harness failure, classified):** Initial run of the new post-restart duplicate `verdict_key` check inside `LIFE-08` failed on `submitPlannerDecision` (`blocked`) because it referenced `pr_life_08` / `plannerId` instead of `pr_08` / `life08_planner`. Corrected test fixture IDs; rerun passed.
- **Iteration 4 (DEL-03 & rollback coverage completion):** Added explicit negative tests for `llm://` actor, `generated_by: "llm"` payload, `policy_expired`, `policy_effects_exceeded`, `policy_budget_exceeded`, `missing_personal_consent`, `unresolved_conflict`, wrong-scope standing policy (`policy_namespace_not_covered`) on NL `trajectory_policy`, and a positive `rollbackCapabilityRelease` test asserting `calibration.observed === false` and `null` values on the new version.
- **Verification results (2026-12-27 local):**
  - `git diff --check`: clean; Line 2 files (`src/datastore/`, `docs/`, `tests/fixtures/stage-a/`, `src/api/memory-recall.ts`, `tests/procedural-recall.test.ts`): 0 lines changed.
  - `pnpm build`: pass (`tsc -p tsconfig.json`).
  - Focused suite (`procedural-lifecycle`, `procedural-options`, `memory-native-adapter`): **3 files / 20 tests passed**.
  - Full `pnpm test`: **42 files / 255 tests passed**.
  - `node scripts/stage_a_lifecycle_acceptance.ts`: **`STAGE_A_LIFECYCLE_PASS`** (10/10 checks `true` on isolated RocksDB).
  - Acceptance IDs: candidate `cand_c253c0442a739dcf67e57af6`, approval `gov_approve_89d0d7ebea587859fee51397e1a93923` (`host_event://stage-a-accept/appr-accept-v1`), option `opt_accept_read_note_v1`, model `model_accept_read_note_v1`, option event `option_event_355cab75798b18b6850415ecd84d1fb08b224900e429e82c9810c263e6cf35e9`, settle `gov_settle_720d6fe98daa06be4307f03cca94284d`, verdict key `verdict_268fa0a99919ed2af1e43f66`, release `gov_release_6f68b5def65bcfd46e4fe631f90374ff`, revoke `gov_revoke_2d4c30f088b01cdec596fb623c73322c`, demotion `rev_demotion_2d4c30f088b01cdec596fb623c73322c`, NL candidate `cand_d12e70726ee0d9dd296f4ff8` (`host_event://stage-a-accept/appr-accept-nl`).

## Change log

- **0.1.0 (2026-11-21):** Initial specification. Test iteration 0; no acceptance claim. Refine only through `iterative-testing.md` with classified results and linked evidence.
- **0.3.0 (2026-11-23):** Added LIFE-09–13 for unified observation prompts, mixed candidates, prompt-safe approval/registration, and read-side status boundaries. Existing lifecycle requirements are unchanged.
- **0.4.0 (2026-11-24):** Added LIFE-14–15 for concrete implementation reuse, lineage preservation, mismatch/rejection handling, and no duplicate-asset behavior. Abstract procedural generation moved to Stage B.
- **0.5.0 (2026-11-24):** Added unified NL/implementation Option lifecycle, controlled fulfillment, immutable policy merges, LIFE-16–20, and scoped Horn/provenance propagation.

- **0.6.0 (delegated-authority refinement):** Added operator and standing-policy approval, complete trajectory scope, authoritative settlement independence/verdict uniqueness, automatic low-risk transitions, and DEL-02–06. Clarified PR04A ownership of learning automation and unified `planner_options`. No implementation or acceptance claim.
- **0.6.0 (PR02A review-response iteration, 2026-12-27):** Documented legacy `05_options.cozo`/`06_models.cozo` Float compatibility (`legacy-model-unknown-compat-v0.6.0`), reuse of PR01B `evidence-envelope.ts` authority contracts, fail-closed `identifyProceduralCandidate` scope checks, PR03/PR04A/PR05 claim boundaries, Iteration 1–3 fixes, and local verification results/IDs (no push yet; no PR03/PR04A/PR05 or W16 exit claim).
