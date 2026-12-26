---
lang: en
canonical: devNotes/stage-a/pr05-acceptance.md
translation_status: reviewed
owner: Line 1 (runtime acceptance) and Line 2 (evidence/regression/docs)
spec_version: 0.7.0
status: in_iteration
change_control: Follow iterative-testing.md
source_commit: ec6e40c
reviewed_at: 2026-11-21
---

# PR05: W15 Release-Candidate Integration and Acceptance

## Objective

Demonstrate the complete vertical slice and archive reproducible evidence for the next sprint. PR01–PR04 are complete. Do not implement the W16 remote connector or claim the full W16 Stage A exit.

## Deliverables

- `scripts/stage_a_learning_acceptance.ts` returning `STAGE_A_LEARNING_PASS` only after all assertions pass.
- `docs/stage-a-w13-14-acceptance.md` with evidence IDs, commands, reviewer log, and limitations.
- Real OpenCode and DSH evidence where model-visible behavior is involved.
- Updated `docs/stage-a-contracts.md` review log and bilingual companion docs.
- Final regression and recovery report.

## Acceptance script sequence

Implement `scripts/stage_a_learning_acceptance.ts` with this sequence:

1. Start isolated RocksDB and apply all current schemas plus schema 14.
2. Run migration/rollback checks without production data.
3. Run the governed lifecycle fixture and verify all expected rows.
4. Run the passive-learning fixture and verify observation, full bundle, S8 evaluation, and final governance state.
5. Restart the service and verify IDs, facts, J/≺, observations, Model events, and LearningRun remain intact.
6. Replay all idempotent operations and assert no duplicate facts, candidates, events, evaluations, or assets.
7. Run existing memory capture/revise/recall and bilingual recall regressions.
8. Write `.data/stage-a-learning-acceptance-result.json` only after every assertion passes.

## Result schema

Use actual IDs and timestamps:

```json
{
  "gate": "pass",
  "verifiedAt": "<ISO timestamp>",
  "endpoint": "http://127.0.0.1:9175/text-query",
  "checks": {
    "migration_rollback": true,
    "governed_lifecycle": true,
    "empty_memory_no_forced_seed": true,
    "full_learning_bundle": true,
    "model_transition_and_invariants": true,
    "independent_held_out_evaluation": true,
    "source_authority_and_no_direct_writes": true,
    "restart_idempotency_and_retention": true,
    "existing_memory_and_bilingual_regression": true,
    "r4_and_tool_count_unchanged": true
  },
  "ids": {
    "candidateId": "<actual ID>",
    "optionId": "<actual ID>",
    "modelId": "<actual ID>",
    "learningRunId": "<actual ID>"
  },
  "limitations": [
    "No certification claim",
    "No production SuperAgent claim",
    "No general multilingual semantic claim",
    "No continuous-service claim"
  ]
}
```

Print `STAGE_A_LEARNING_PASS` only after the result file has been written and every check is true. On failure, print the failing assertion and leave `gate` absent; never print the pass token.

## Required scenarios

1. Lifecycle demo from PR02 passes.
2. Empty-memory passive-learning demo from PR04 passes, ending in approved release, revision, or explicit rejection.
3. dataStore evidence is traceable to source, STOMP execution, and S8 evaluation.
4. The unified observation and proactive-prompt vertical slices from PR04 pass before restart/replay checks.
5. Existing memory capture/revise/recall and bilingual recall regression remain green.
6. No forced seed, unauthorized automatic registration or publication, automatic `AGENTS.md` edit, direct mnestic write, or outcome-as-fact path. Automatic transitions require valid standing-mandate evidence, exact scope binding, independent evaluation, and complete replay lineage.
7. R4 remains blocked and no certification, production SuperAgent, general multilingual semantic claim, or continuous-service claim is made.

## Unified observation acceptance

Extend `scripts/stage_a_learning_acceptance.ts`; do not add another acceptance script or pass token. Run authorized non-personal, personal-consent, declarative non-preference, procedural, mixed, unknown, and prompt-replay scenarios through one shared intake before restart/replay verification.

### Line 1 — PR05A

- **OBS-A01 — OpenCode operational observation:** an authorized non-personal real observation passes validation without an unnecessary consent prompt and produces the appropriate declarative or procedural candidate.
- **OBS-A02 — DSH parity:** repeat the shared intake and admission behavior under the same contract and isolated storage.
- **OBS-A03 — personal consent and identity:** missing/denied consent prevents persistent personal evidence; a bounded opt-in prompt allows later storage and two principals in one namespace remain isolated.
- **OBS-A04 — declarative beyond preferences:** a non-preference assertion or recurring-context memory proceeds through ν-gate into relevant Planner context with fact/version provenance.
- **OBS-A05 — procedural and mixed paths:** a procedural candidate still needs a full bundle, approval, independent evaluation, and registration; mixed components share source refs but not authority.
- **OBS-A06 — unknown and insufficient patterns:** unclassifiable or incomplete evidence returns unmapped/`need_more_evidence` and can trigger only a bounded clarification prompt, never a fabricated candidate.
- **OBS-A07 — prompt idempotency and authority:** prompt replay, dismissal, and rejection do not repeat or confirm; a response cannot bypass ν-gate, registration, evaluation, or Decision Gate.
- **OBS-A08 — instruction and mandate:** current user instruction and mandates remain authoritative within hard constraints; observation text cannot expand effects, budgets, tools, or `AGENTS.md`.
- **OBS-A09 — recovery:** restart/replay and injected correction/prompt failures create no duplicate observations, candidates, facts, revisions, prompt responses, Planner events, executions, or resurrected memories.
- **OBS-A10 — privacy and regression:** raw personal payloads and sensitive values are absent from Planner context/logs; disablement and erasure follow policy, and existing capture/recall/revision, bilingual, lifecycle, passive procedural learning, and tool-count acceptance remains green.

Merge these fields into `checks` and require all to be true:

```json
{
  "observation_classification": true,
  "observation_consent_privacy": true,
  "observation_prompt_gates": true,
  "declarative_memory_revision_recovery": true,
  "observation_real_host_behavior": true
}
```

Record actual `observationEnvelopeId`, `declarativeFactId`, `proceduralCandidateId`, `promptEventId`, and `learningContextHash` under `ids`. Print `STAGE_A_LEARNING_PASS` only after every existing and new check passes and the result file is written.

### Line 2 — PR05B

- **OBS-E01 — lineage:** every accepted memory/candidate traces source observation/S7 → classification/version → candidate → applicable gate → fact or procedural release, including prompt-response references without raw payload copying.
- **OBS-E02 — classification regression:** declarative, procedural, mixed, unknown, insufficient, duplicate, agent-influenced, and cross-namespace/principal fixtures retain expected outcomes.
- **OBS-E03 — consent and identity regression:** authorized non-personal evidence needs no extra opt-in; personal denied/missing consent or principal identity produces no persistent evidence.
- **OBS-E04 — source and held-out regression:** original Markdown, SKILL.md, CSV/JSONL, trajectory, and S8 mappings remain unchanged; declarative evidence does not contaminate procedural held-out evaluation.
- **OBS-E05 — prompt and limitation evidence:** actual prompt IDs/responses are idempotent and linked to gate outcomes, and documentation never claims prompts grant truth, approval, execution, or certification.
- **OBS-E06 — bilingual parity:** English/Chinese companions describe the same observation, consent, classification, prompt, correction, and acceptance behavior.

## Concrete trajectory acceptance

The primary acceptance scenario uses concrete verified trajectories with a known implementation and outcome chain. It must demonstrate:

```text
Concrete verified trajectories
→ existing implementation and outcome chain confirmed
→ candidate with actual pi_ref/version/arguments
→ independent native evaluation on disjoint non-source episodes
→ approved Option reuse or lineage-preserving version
→ verified Planner guidance
→ demotion on contradictory evidence
```

Use `devNotes/stage-a/concrete-learning-tests.md` for the complete fixture and test matrix. Alpha and beta are source sidecar trajectories; gamma and delta are disjoint native evaluation episodes satisfying the proposed two-supporting-episode evidence heuristic. An abstract-skill case is not a Stage A scenario. Missing implementation evidence produces no procedural candidate; it must not trigger abstract generation.

The acceptance result must additionally require:

```json
{
  "concrete_trajectory_reuse": true,
  "native_independent_evaluation": true,
  "source_episode_exclusion": true,
  "no_duplicate_assets": true,
  "no_abstract_generation": true
}
```

Record actual `nativeEvaluationOptionEventId` for gamma, implementation/version lineage, and evaluation evidence references including delta's native Option event. Sidecar-only evidence cannot satisfy the independent native evaluation check; one episode cannot supply two verdicts.

## Unified Options, fan-out, and propagation acceptance (0.5.0)

Extend `scripts/stage_a_learning_acceptance.ts`; do not add another acceptance script or pass token. Retain the concrete trajectory scenario and all unified observation checks, then demonstrate on real OpenCode and DSH with isolated storage:

1. Stepwise extraction produces a concrete implementation-backed Option and a trajectory-level NL Option, each with a complete Option + Model bundle and immutable package.
2. `planner_options` exposes both fulfillment forms with deterministic filtering/ranking/bounds and exact versions. No generalized abstract policy appears.
3. Each selected Option passes Decision Gate before actual code execution or controlled host inference. Missing handlers, excessive effects/budgets, invalid output, and attempted NL-to-tool bypass remain blocked.
4. Before each selected execution, all eligible hidden candidates are registered with frozen effect specifications. One actual execution yields independent per-candidate supporting/contradictory/unresolved verdicts and exactly one Option event.
5. A distinct implementation or NL policy receives no capability validation from another Option's execution. Both kinds require actual approved native evaluation for release.
6. Delayed terminal/user/external evidence resolves eligible pending trials without duplicate episode votes. Source episodes and actor-influenced self-confirmation are excluded.
7. Horn/provenance propagation marks only explicitly dependent assets affected and preserves alternative justifications. It does not transfer support, canonical fact status, mandates, budgets, or execution authority.
8. Merges preserve immutable parent versions and do not double-count support. Restart/replay preserves retrieval, pending audits, verdicts, and lineage across Mem and RocksDB.

The acceptance result must additionally require:

```json
{
  "stepwise_option_extraction": true,
  "prequential_candidate_fanout": true,
  "provenance_scoped_propagation": true,
  "nl_option_decision_gate": true,
  "nl_option_fulfillment_evidence": true,
  "deterministic_procedural_retrieval": true,
  "policy_merge_and_why_lineage": true,
  "negative_delayed_evaluation": true,
  "nl_tool_authority_preserved": true
}
```

Record actual `nativeEvaluationOptionEventId`, `nlEvaluationOptionEventId`, `fanoutLearningRunId`, policy/package hashes, audit IDs, verdict keys, originating execution IDs, rule/evaluator versions, and affected-entity references. `nlEvaluationOptionEventId` is a real controlled host-inference event, not a generated prose sample or model self-score. Evidence contains no hidden chain-of-thought, credentials, raw personal payloads, or absolute local paths.

Use `devNotes/stage-a/procedural-options-tests.md` for the canonical STEP, POL, RET, MERGE, DELAY, HORN, WHY, AUDIT, PROP, and GATE-NL matrix. The W14 reviewer independently verifies both fulfillment paths, audit fan-out, scoped propagation, native held-out separation, and no unauthorized side effects. Post-merge and full-W16 checks revalidate these requirements with the remaining source and remote-evidence work.

## Stop conditions

- Do not mark the W16 full Stage A exit complete.
- Do not accept generated prose as evidence or hide failing checks.
- Do not run against production 9070 or production Markdown roots.
- Do not pass with personal evidence persisted without consent, forced classification, prompt-derived authority, cross-namespace/principal leakage, missing real-host evidence, duplicate assets, or abstract-skill generation.
- Do not pass with an NL gate/handler bypass, direct NL-to-tool execution, duplicate audit votes, support inherited without direct compatible evidence, arbitrary Horn activation, or validation of a distinct policy/implementation without its actual approved execution.

## Delegated authority and no-prompt acceptance (0.6.0)

Accept both automatic low-risk operation and operator escalation on real OpenCode and DSH sessions. DEL-01–06 in `concrete-learning-tests.md` are required for both procedural and declarative lanes. Unauthorized automatic registration/publication remains a merge blocker.

Require these additional result fields only after actual rows, host logs, and evidence references verify them:

```json
{
  "delegated_authority_validated": true,
  "automatic_low_risk_lifecycle": true,
  "operator_escalation_paths": true,
  "declarative_policy_admission": true,
  "unauthorized_automation_blocked": true
}
```

Record standing policy ID/version, operator or `policy_auto` approval decision ID, candidate/package/scope hashes, probation execution ID, independent evaluation event IDs, verdict keys, settlement/release IDs, prompt/escalation IDs where applicable, and demotion/replay IDs. A no-prompt happy path must include valid standing-mandate evidence; a prompt path must demonstrate why escalation was required.

Expired/revoked policies, new executable code, expanded scope/effects/budgets, missing consent, material changes, source-episode evaluation, duplicate verdicts, and LLM-generated approval claims must not pass. Declarative automatic admission must use FactCandidate → S6/ν-gate and existing revision APIs, with no Option/Model or `active_release` artifacts.

## Simplified Option flow and W16 acceptance (0.7.0)

After #7 and #8 merge, PR05A (#9) and PR05B (#10) may proceed in parallel under their established file/section ownership. PR05C (#21) depends on both and owns Markdown-lineage completion, the generic remote read-only connector, and full W16 revalidation. PR02A/B (#3/#4) retain their existing scope.

### PR05A — W15 flow and Planner acceptance

Use local controlled Options and actual DSH/OpenCode execution; no Zero2X adapter is required.

- Execute an implementation-backed Option flow with a linear sequence and one conditional branch, including root `waiting_children`, resume, and final outcome.
- Exercise an independent child Planner at runtime and record Planner/version/context/decision/outcome evidence rather than bundling the Planner as a candidate component.
- Demonstrate bounded argument retry, replacement with another authorized complete child bundle, and permission-denied ask/stop behavior.
- Verify fixed flows make zero LLM calls, dynamic Planner scenarios use real host decisions, and OptionExecutor remains the only owner of Option implementation semantics. Scheduler only provides generic dispatch, feedback, and resume triggers.
- Verify parent and child Model verdicts remain independent, every child execution has complete STOMP lineage, and unauthorized nested execution or direct NL-to-tool actions remain blocked.
- Restart/replay creates no duplicate child runs, side effects, observations, candidates, verdicts, or releases.

Merge these fields into `checks` and require actual rows/logs before setting them true:

```json
{
  "option_flow_execution": true,
  "option_flow_pending_resume": true,
  "nested_stomp_decision_gates": true,
  "bounded_flow_error_recovery": true,
  "independent_parent_child_verdicts": true,
  "dynamic_planner_execution_evidence": true,
  "fixed_flow_zero_llm": true,
  "flow_replay_idempotency": true
}
```

Record actual flow package hashes, parent/child plan and Option events, Planner decisions, LearningRun and gamma/delta evaluation IDs, commands, and post-merge CI. FLOW-01–08 are canonical in `procedural-options-tests.md`.

### PR05B — W15 evidence and documentation

Archive source-to-flow-to-child-STOMP lineage, Planner decision/version evidence, flow package hashes, parent/child independent verdicts, error/recovery mappings, and fixed-flow zero-LLM evidence. Verify that no Chain asset, FlowInterpreterPlanner, FixedFlowPlanner, second Option executor, Planner candidate column, plan-template activation, or direct nested execution bypass appears. Record actual IDs and limitations in English and Chinese where applicable.

### PR05C (#21) — W16 final exit

Reuse the existing acceptance script and result schema. Do not add another acceptance framework or pass token.

```json
{
  "markdown_lineage_complete": true,
  "remote_read_only_evidence": true,
  "remote_sidecar_authority_preserved": true,
  "option_flow_recovery_revalidated": true,
  "dynamic_planner_evidence_revalidated": true,
  "stage_a_w16_revalidation": true
}
```

Revalidate W15 lifecycle, learning, flow, and evidence acceptance plus correction, retention/erasure, restart/replay, cancellation, remote source authority, namespace isolation, and credential exclusion. Remote evidence remains read-only and sidecar-scoped and never silently becomes native user confirmation or native real execution. Record actual remote source/snapshot/envelope IDs, Markdown fact/revision IDs, parent/child events, Planner decisions, LearningRun/verdict IDs, and independent-review results.

## Change log

- **0.1.0 (2026-11-21):** Initial specification. Test iteration 0; no acceptance claim. Refine only through `iterative-testing.md` with classified results and linked evidence.
- **0.2.0 (2026-11-22):** Added PREF-A01–08 and PREF-E01–05, mandatory preference result fields and evidence IDs, and real-host/privacy/recovery acceptance. No acceptance claim.
- **0.3.0 (2026-11-23):** Added OBS-A01–10 and OBS-E01–06 for unified observation classification, general declarative memories, consent/identity, proactive prompts, mixed candidates, and gate-separated acceptance. No acceptance claim.
- **0.4.0 (2026-11-24):** Made concrete verified-trajectory reuse the primary acceptance scenario, added native independent evaluation/source-exclusion/no-duplicate/no-abstract checks, and moved abstract procedural generation to Stage B.
- **0.5.0 (2026-11-24):** Added unified Decision-Gated NL/implementation Options, prequential fan-out, deterministic retrieval, delayed evidence, and scoped Horn/provenance propagation with real-host acceptance requirements.

- **0.6.0 (delegated-authority refinement):** Replaced blanket auto-registration/auto-publish prohibition with unauthorized-automation prohibition. Added real-host no-prompt and escalation paths, DEL-01–06, delegated-authority result fields/evidence IDs, and declarative-admission acceptance. No acceptance claim before execution.
- **0.7.0 (2026-12-24):** Added W15 Option flow, pending/resume, nested STOMP, bounded recovery, dynamic Planner evidence, fixed-flow zero-LLM, parent/child verdict, and replay acceptance fields. Allowed PR05A/B to proceed in parallel after PR04 and added PR05C (#21) W16 fields and final revalidation. No acceptance claim before execution.
