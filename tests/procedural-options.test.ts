import { afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  activateCapabilityRelease,
  approveProceduralCandidate,
  computeSkillPackageHash,
  identifyProceduralCandidate,
  propagateCapabilityDemotion,
  proposePolicyMerge,
  registerApprovedCandidate,
  settleCapability,
} from "../src/api/procedural-candidates";
import { listActiveCapabilityMetadata } from "../src/api/capability-read";
import { memory_set, setMemoryClient } from "../src/api/memory";
import { registerPlanner } from "../src/api/planner-registry";
import { registerRule } from "../src/api/registry";
import { beginPlanRun, beginSubtaskExecution } from "../src/api/telemetry";
import { OPTIONMEMORY_TOOL_CONTRACTS } from "../src/api/tool-contracts";
import { MnesticClient } from "../src/memory/mnesticClient";
import {
  computeNormalizedPolicyHash,
  computePredicateHash,
  deriveAuditId,
  deriveVerdictKey,
  sha256Hex,
  TRAJECTORY_POLICY_SCHEMA_VERSION,
  type LearningRun,
  type TrajectoryPolicyPackage,
} from "../src/runtime/learning-contracts";
import {
  optionEventIdFor,
  registerControlledNlFulfillmentHandler,
  registerControlledOptionImplementation,
  unregisterControlledNlFulfillmentHandler,
} from "../src/runtime/option-executor";
import { submitPlannerDecision } from "../src/runtime/planner";
import { TEST_ENDPOINT } from "./testServer";

function makePolicyPackage(overrides: Partial<TrajectoryPolicyPackage> = {}): TrajectoryPolicyPackage {
  const base = {
    schema_version: TRAJECTORY_POLICY_SCHEMA_VERSION,
    policy_id: overrides.policy_id ?? "pol_nl_lineage",
    version: overrides.version ?? "0.1.0",
    condition: overrides.condition ?? "incomplete markdown lineage detected",
    policy_text: overrides.policy_text ?? "Ask user to confirm missing source_ref before projection.",
    trajectory_scope: overrides.trajectory_scope ?? {
      namespace: "stage-a-nl",
      principal_id: null,
      task_signature: { goal: "repair incomplete markdown lineage" },
      episode_pattern: "markdown_lineage_*",
      proximity: ["ep_nl_src_01"],
    },
    compatible_actions: overrides.compatible_actions ?? [
      { pi_type: "natural_language", pi_ref: "policy_nl_lineage@v1", action_type: "ask" },
    ],
    declared_effects: overrides.declared_effects ?? ["planner_ask_only"],
    expected_effects: overrides.expected_effects ?? [{ field: "decision", op: "eq" as const, value: "ask" }],
    failure_evidence: overrides.failure_evidence ?? [{ field: "direct_tool_call", op: "eq" as const, value: true }],
    source_episode_ids: overrides.source_episode_ids ?? ["ep_nl_src_01"],
    parent_policy_refs: overrides.parent_policy_refs ?? [],
  };
  return {
    ...base,
    provenance: {
      generator_ref: overrides.provenance?.generator_ref ?? "extractor_v0.1",
      validator_version: overrides.provenance?.validator_version ?? "validator_v0.1",
      merge_rule_version: overrides.provenance?.merge_rule_version ?? null,
      normalized_policy_hash: computeNormalizedPolicyHash(base),
    },
  };
}

function makeNlBundle(suffix: string, piRef: string, version = "0.1.0", premiseIds: string[] = []) {
  const subtaskId = `subtask_nl_${suffix}`;
  const optionId = `opt_nl_${suffix}`;
  const modelId = `model_nl_${suffix}`;
  return {
    subtask: {
      subtask_id: subtaskId,
      goal: "Handle incomplete markdown lineage via trajectory NL policy",
      context: { namespace: "stage-a-nl", principal_id: null },
      status: "active",
      utility_queries: 0,
      lin_source: "stage-a-nl-policy",
      lin_version: version,
      lin_theta: null,
      lin_actor: "vitest",
    },
    option: {
      option_id: optionId,
      claim: "Trajectory-level NL policy option",
      layer: "option",
      option_type: "atomic" as const,
      template_id: null,
      i_preconditions: {},
      pi_type: "natural_language",
      pi_ref: piRef,
      pi_fallback: "none",
      beta_success: {},
      beta_output_schema: { type: "object", required: ["decision"] },
      rule_ref: null,
      j_premise_ids: premiseIds,
      eps_type: "confidence",
      eps_value: 0.5,
      eps_source: "uncalibrated",
      lin_source: "stage-a-nl-policy",
      lin_version: version,
      lin_theta: null,
      verify: "stage-a-governed",
      status: "probation",
      subtask_binding: subtaskId,
      model_binding: modelId,
      input_schema: { type: "object" },
      created_at: 1700002000,
      parent_option_id: null,
      parent_version: null,
      origin_event_id: null,
    },
    model: {
      model_id: modelId,
      option_id: optionId,
      claim: "uncalibrated",
      layer: "model",
      achievable_probability: 0,
      calibration_history: [],
      prediction_error: 0,
      cost_model: { observed: false },
      theta_version: version,
      estimated_initiation_region: "",
      eps_type: "confidence",
      eps_value: 0.5,
      eps_source: "uncalibrated",
      status: "probation",
      j_records: [],
      lin_source: "stage-a-nl-policy",
      lin_version: version,
      lin_theta: null,
      lin_actor: "vitest",
      verify: "stage-a-governed",
      reasoning_spec: null,
      evidence_spec: { required: ["real"] },
      evaluation_spec: null,
    },
  };
}

describe("PR02A unified NL fulfillment, immutable merges, and scoped propagation (LIFE-16..20)", () => {
  const client = new MnesticClient({ endpoint: TEST_ENDPOINT });
  const plannerId = "stage_a_nl_planner";

  beforeAll(async () => {
    setMemoryClient(client);
    registerControlledOptionImplementation("skill", "downstream-tool@v1", async (args) => ({
      output: { executed_tool: true, target: String(args.target ?? "note") },
      evaluation: { scalar_reward: null },
    }));
    await registerPlanner({
      planner_id: plannerId,
      claim: "Stage A NL lifecycle planner",
      layer: "planner",
      j_premise_ids: [],
      instructions_ref: "stage-a/nl/v1",
      instructions_version: "1.0",
      inference_ref: "test-harness",
      context_policy: {},
      decision_schema: { type: "object" },
      tool_policy: {},
      budget_policy: { max_steps: 20 },
      eps_type: "confidence",
      eps_value: 0.5,
      eps_source: "uncalibrated",
      lin_source: "stage-a-test",
      lin_version: "1.0",
      lin_theta: null,
      lin_actor: "vitest",
      verify: "planner-schema-v0.1",
      status: "active",
    });
  });

  afterEach(() => {
    unregisterControlledNlFulfillmentHandler("policy_nl_lineage@v1");
    unregisterControlledNlFulfillmentHandler("policy_nl_tool_bypass@v1");
  });

  it("LIFE-16 & LIFE-17: full NL bundle registration, missing-handler/budget/effect blocks, and no direct NL-to-tool execution", async () => {
    const pkg = makePolicyPackage();
    const pkgHash = pkg.provenance.normalized_policy_hash;
    const nlBundle = makeNlBundle("16", "policy_nl_lineage@v1");

    const identified = await identifyProceduralCandidate({
      candidate_kind: "trajectory_policy",
      source_kind: "trajectory",
      source_ref: "ep_nl_src_01",
      task_signature: pkg.trajectory_scope.task_signature,
      proposed_subtask: nlBundle.subtask,
      proposed_option: nlBundle.option,
      proposed_model: nlBundle.model,
      package_ref: "pkg://policy_nl_lineage@0.1.0",
      evidence_mode: "sidecar",
      namespace: "stage-a-nl",
      idempotency_key: "idem_life_16",
    });
    expect(identified.gate).toBe("pass");
    expect((await approveProceduralCandidate({
      candidate_id: identified.candidate_id,
      actor: "domain-owner",
      approval_ref: "appr_life_16",
    })).gate).toBe("pass");

    // Excessive declared_effects vs mandate blocks registration
    const badEffectReg = await registerApprovedCandidate({
      candidate_id: identified.candidate_id,
      package_hash: pkgHash,
      policy_package: pkg,
      mandate: {
        scope: { option_ids: [nlBundle.option.option_id], allowed_effects: ["execute"] },
        policy_version: "stage-a-v0.5.1",
        source_actor: "operator",
        strength: "explicit",
        mode: "enforce",
        budget: { max_steps: 10, max_tokens: 500, max_cost: 1 },
      },
    });
    expect(badEffectReg.gate).toBe("blocked");
    expect(badEffectReg.reason).toContain("allowed_effects");

    // Authorized mandate succeeds
    const validMandate = {
      scope: {
        option_ids: [nlBundle.option.option_id, "opt_downstream_tool_17"],
        allowed_effects: ["execute", "planner_ask_only", "read"],
        expected_package_hash: pkgHash,
      },
      policy_version: "stage-a-v0.5.1",
      source_actor: "operator",
      strength: "explicit" as const,
      mode: "enforce" as const,
      budget: { max_steps: 10, max_tokens: 500, max_cost: 1 },
    };
    const reg = await registerApprovedCandidate({
      candidate_id: identified.candidate_id,
      package_hash: pkgHash,
      policy_package: pkg,
      mandate: validMandate,
    });
    expect(reg.gate).toBe("pass");

    // Register downstream tool option through governed candidate gate for LIFE-17 separate Decision Gate verification
    const toolFiles = [{ relativePath: "SKILL.md", content: "# Downstream governed tool\n" }];
    const toolId = await identifyProceduralCandidate({
      source_kind: "skill",
      source_ref: "downstream-tool/SKILL.md",
      task_signature: { goal: "execute downstream read tool", applicable_scope: { allowed_effects: ["read"] } },
      proposed_subtask: nlBundle.subtask,
      proposed_option: {
        ...nlBundle.option,
        option_id: "opt_downstream_tool_17",
        claim: "Governed downstream tool option",
        pi_type: "skill",
        pi_ref: "downstream-tool@v1",
        model_binding: "model_downstream_tool_17",
        beta_output_schema: { type: "object", required: ["executed_tool"] },
      },
      proposed_model: {
        ...nlBundle.model,
        model_id: "model_downstream_tool_17",
        option_id: "opt_downstream_tool_17",
      },
      package_ref: "pkg://downstream-tool@v1",
      evidence_mode: "real",
      namespace: "stage-a-nl",
      idempotency_key: "idem_downstream_tool_17",
    });
    expect(toolId.gate).toBe("pass");
    expect((await approveProceduralCandidate({
      candidate_id: toolId.candidate_id,
      actor: "domain-owner",
      approval_ref: "appr_downstream_tool_17",
    })).gate).toBe("pass");
    expect((await registerApprovedCandidate({
      candidate_id: toolId.candidate_id,
      package_hash: computeSkillPackageHash(toolFiles),
      package_files: toolFiles,
      mandate: validMandate,
    })).gate).toBe("pass");

    await beginSubtaskExecution({
      subtask_event_id: "se_life_16",
      subtask_id: nlBundle.subtask.subtask_id,
      baseline_id: "life16",
      mandate_json: validMandate,
    });
    await beginPlanRun({
      plan_run_id: "pr_life_16",
      subtask_event_id: "se_life_16",
      attempt: 1,
      host_type: "opencode",
      idempotency_key: "idem_pr_life_16",
      mapping_version: "stage-a-v0.5.1",
    });

    // LIFE-16: Missing controlled NL fulfillment handler MUST block
    const noHandlerRes = await submitPlannerDecision({
      plan_run_id: "pr_life_16",
      planner_id: plannerId,
      idempotency_key: "idem_nl_no_handler",
      state_snapshot_ref: "snap_nl_1",
      state_hash: sha256Hex("snap_nl_1"),
      decision: {
        decision: "execute",
        option_id: nlBundle.option.option_id,
        arguments: { requested_tokens: 100 },
        rationale: "attempt NL execution without registered handler",
        evidence_refs: ["ep_nl_eval_1"],
        uncertainties: [],
      },
    });
    expect(noHandlerRes.gate).toBe("blocked");
    expect(noHandlerRes.reason).toContain("unregistered controlled NL fulfillment handler");

    // Register controlled NL handler and verify excessive budget, missing hash/budget, stale hash, and nested direct tool calls block
    registerControlledNlFulfillmentHandler("policy_nl_lineage@v1", async (args) => {
      if (args.attempt_direct_tool === true) {
        return { output: { decision: "ask", direct_tool_call: true, tool_calls: [{ name: "shell" }] } };
      }
      if (args.attempt_nested_tool === true) {
        return { output: { decision: "ask", nested: { action: { direct_tool_call: true, tool_calls: [{ name: "bash" }] } } } };
      }
      return {
        output: { decision: "ask", recommended_option_id: "opt_downstream_tool_17" },
        evaluation: { scalar_reward: null },
      };
    });

    // LIFE-16: Missing hash pinning and missing inference budget MUST block
    await beginSubtaskExecution({
      subtask_event_id: "se_life_16_unpinned",
      subtask_id: nlBundle.subtask.subtask_id,
      baseline_id: "life16_unpinned",
      mandate_json: {
        scope: { option_ids: [nlBundle.option.option_id], allowed_effects: ["execute", "planner_ask_only"] },
        policy_version: "stage-a-v0.5.1",
        source_actor: "operator",
        strength: "explicit",
        mode: "enforce",
        budget: { max_steps: 5 },
      },
    });
    await beginPlanRun({
      plan_run_id: "pr_life_16_unpinned",
      subtask_event_id: "se_life_16_unpinned",
      attempt: 1,
      host_type: "opencode",
      idempotency_key: "idem_pr_life_16_unpinned",
      mapping_version: "stage-a-v0.5.1",
    });
    const unpinnedRes = await submitPlannerDecision({
      plan_run_id: "pr_life_16_unpinned",
      planner_id: plannerId,
      idempotency_key: "idem_nl_unpinned",
      state_snapshot_ref: "snap_nl_unpinned",
      state_hash: sha256Hex("snap_nl_unpinned"),
      decision: {
        decision: "execute",
        option_id: nlBundle.option.option_id,
        arguments: {},
        rationale: "attempt NL execution without hash pinning or inference budget",
        evidence_refs: ["ep_nl_eval_unpinned"],
        uncertainties: [],
      },
    });
    expect(unpinnedRes.gate).toBe("blocked");
    expect(unpinnedRes.reason).toContain("package_hash pinning");

    const noBudgetRes = await submitPlannerDecision({
      plan_run_id: "pr_life_16_unpinned",
      planner_id: plannerId,
      idempotency_key: "idem_nl_no_budget",
      state_snapshot_ref: "snap_nl_nobudget",
      state_hash: sha256Hex("snap_nl_nobudget"),
      decision: {
        decision: "execute",
        option_id: nlBundle.option.option_id,
        arguments: { policy_hash: pkgHash, requested_tokens: 999999 },
        rationale: "attempt NL execution with hash but missing inference budget",
        evidence_refs: ["ep_nl_eval_nobudget"],
        uncertainties: [],
      },
    });
    expect(noBudgetRes.gate).toBe("blocked");
    expect(noBudgetRes.reason).toContain("inference budget");

    const overBudget = await submitPlannerDecision({
      plan_run_id: "pr_life_16",
      planner_id: plannerId,
      idempotency_key: "idem_nl_over_budget",
      state_snapshot_ref: "snap_nl_2",
      state_hash: sha256Hex("snap_nl_2"),
      decision: {
        decision: "execute",
        option_id: nlBundle.option.option_id,
        arguments: { requested_tokens: 9999 },
        rationale: "exceed token budget",
        evidence_refs: ["ep_nl_eval_2"],
        uncertainties: [],
      },
    });
    expect(overBudget.gate).toBe("blocked");
    expect(overBudget.reason).toContain("budget");

    const staleHash = await submitPlannerDecision({
      plan_run_id: "pr_life_16",
      planner_id: plannerId,
      idempotency_key: "idem_nl_stale_hash",
      state_snapshot_ref: "snap_nl_3",
      state_hash: sha256Hex("snap_nl_3"),
      decision: {
        decision: "execute",
        option_id: nlBundle.option.option_id,
        arguments: { policy_hash: "0".repeat(64) },
        rationale: "stale policy hash",
        evidence_refs: ["ep_nl_eval_3"],
        uncertainties: [],
      },
    });
    expect(staleHash.gate).toBe("blocked");
    expect(staleHash.reason).toContain("package_hash mismatch");

    // LIFE-17: Direct NL-to-tool output MUST block and create zero downstream tool Option events
    const directToolRes = await submitPlannerDecision({
      plan_run_id: "pr_life_16",
      planner_id: plannerId,
      idempotency_key: "idem_nl_direct_tool",
      state_snapshot_ref: "snap_nl_4",
      state_hash: sha256Hex("snap_nl_4"),
      decision: {
        decision: "execute",
        option_id: nlBundle.option.option_id,
        arguments: { attempt_direct_tool: true, requested_tokens: 100 },
        rationale: "test direct tool denial",
        evidence_refs: ["ep_nl_eval_4"],
        uncertainties: [],
      },
    });
    expect(directToolRes.gate).toBe("blocked");
    expect(directToolRes.reason).toContain("cannot directly invoke tools");
    expect((await client.listOptionEventsByOptionId("opt_downstream_tool_17")).rows).toHaveLength(0);

    // Nested direct tool invocation smuggled in sub-objects MUST also block
    const nestedToolRes = await submitPlannerDecision({
      plan_run_id: "pr_life_16",
      planner_id: plannerId,
      idempotency_key: "idem_nl_nested_tool",
      state_snapshot_ref: "snap_nl_4b",
      state_hash: sha256Hex("snap_nl_4b"),
      decision: {
        decision: "execute",
        option_id: nlBundle.option.option_id,
        arguments: { attempt_nested_tool: true, requested_tokens: 100 },
        rationale: "test nested direct tool denial",
        evidence_refs: ["ep_nl_eval_4b"],
        uncertainties: [],
      },
    });
    expect(nestedToolRes.gate).toBe("blocked");
    expect(nestedToolRes.reason).toContain("cannot directly invoke tools");
    expect((await client.listOptionEventsByOptionId("opt_downstream_tool_17")).rows).toHaveLength(0);

    // Authorized NL fulfillment returns advisory recommendation cleanly and STILL creates 0 downstream tool events
    const nlOkKey = "idem_nl_ok_16";
    const nlOk = await submitPlannerDecision({
      plan_run_id: "pr_life_16",
      planner_id: plannerId,
      idempotency_key: nlOkKey,
      state_snapshot_ref: "snap_nl_5",
      state_hash: sha256Hex("snap_nl_5"),
      decision: {
        decision: "execute",
        option_id: nlBundle.option.option_id,
        arguments: { requested_tokens: 120 },
        rationale: "authorized controlled NL fulfillment",
        evidence_refs: ["ep_nl_heldout_gamma"],
        uncertainties: [],
      },
    });
    expect(nlOk.gate).toBe("pass");
    expect(nlOk.execution?.status).toBe("success");
    expect((await client.listOptionEventsByOptionId("opt_downstream_tool_17")).rows).toHaveLength(0);

    // LIFE-17: Recommended downstream tool executes ONLY through a separate authorized execute decision via Decision Gate
    const downstreamKey = "idem_downstream_tool_exec_17";
    const downstreamExec = await submitPlannerDecision({
      plan_run_id: "pr_life_16",
      planner_id: plannerId,
      idempotency_key: downstreamKey,
      state_snapshot_ref: "snap_nl_6_downstream",
      state_hash: sha256Hex("snap_nl_6_downstream"),
      decision: {
        decision: "execute",
        option_id: "opt_downstream_tool_17",
        arguments: { target: "note-17" },
        rationale: "separate authorized execute decision after NL recommendation",
        evidence_refs: [optionEventIdFor(nlOkKey)],
        uncertainties: [],
      },
    });
    expect(downstreamExec.gate).toBe("pass");
    expect(downstreamExec.execution?.status).toBe("success");
    expect((await client.listOptionEventsByOptionId("opt_downstream_tool_17")).rows).toHaveLength(1);

    const nlOptEventId = optionEventIdFor(nlOkKey);
    const predHash = computePredicateHash({ expected_effects: pkg.expected_effects, failure_evidence: pkg.failure_evidence });
    const nlAuditInput = {
      candidate_id: identified.candidate_id,
      candidate_version: "0.1.0",
      evaluation_episode_id: "ep_nl_heldout_gamma",
      selected_option_event_id: nlOptEventId,
      predicate_hash: predHash,
    };
    const nlRun: LearningRun = {
      learning_run_id: "lrun_nl_16",
      candidate_id: identified.candidate_id,
      candidate_version: "0.1.0",
      evaluation_episode_id: "ep_nl_heldout_gamma",
      candidate: {
        candidate_kind: "trajectory_policy",
        subtask: nlBundle.subtask,
        option: nlBundle.option,
        model: nlBundle.model,
        premise_ids: [],
        package_ref: "pkg://policy_nl_lineage@0.1.0",
        approval_ref: "appr_life_16",
      },
      baseline_id: "stage-a-nl",
      learning_evidence_mode: "sidecar",
      evaluation_evidence_mode: "real",
      learning_evidence_refs: ["ep_nl_src_01"],
      held_out_evidence_refs: ["ep_nl_heldout_gamma"],
      audits: [{
        audit_id: deriveAuditId(nlAuditInput),
        verdict_key: deriveVerdictKey({
          candidate_id: identified.candidate_id,
          candidate_version: "0.1.0",
          evaluation_episode_id: "ep_nl_heldout_gamma",
        }),
        ...nlAuditInput,
        selected_option_id: nlBundle.option.option_id,
        compatibility_version: "compat-v0.1",
        evidence_mode: "real",
        status: "supporting",
        provenance_refs: [nlOptEventId],
      }],
      expected_transition: {
        pre_state_ref: "state_nl_pre",
        anticipated_post_state: { decision: "ask" },
        actual_post_state: null,
        postconditions: ["ask_returned"],
        invariants: ["no_direct_tool"],
        critique_ref: null,
        drift_ref: null,
      },
      observed_transition: {
        pre_state_ref: "state_nl_pre",
        anticipated_post_state: { decision: "ask" },
        actual_post_state: { decision: "ask" },
        postconditions: ["ask_returned"],
        invariants: ["no_direct_tool"],
        critique_ref: null,
        drift_ref: null,
      },
      outcome: { status: "success", independent_evidence_ref: nlOptEventId, generator_score: null },
    };
    expect((await settleCapability({ option_id: nlBundle.option.option_id, learning_run: nlRun, arbiter: "arbiter" })).gate).toBe("pass");
    expect((await activateCapabilityRelease({ option_id: nlBundle.option.option_id, capability_key: "cap_nl_lineage", actor: "arbiter" })).gate).toBe("pass");
    const activeNl = await listActiveCapabilityMetadata({ capability_key: "cap_nl_lineage" });
    expect(activeNl).toHaveLength(1);
    expect(activeNl[0]!.fulfillment).toBe("natural_language");
    expect(activeNl[0]!.policy_version).toBe("0.1.0");
  });

  it("LIFE-18: immutable policy merges preserve parent versions, deduplicate source episodes, and require reevaluation on material changes", async () => {
    const parentA = makePolicyPackage({
      policy_id: "pol_merge_a",
      version: "0.1.0",
      source_episode_ids: ["ep_m1", "ep_shared"],
    });
    const parentB = makePolicyPackage({
      policy_id: "pol_merge_b",
      version: "0.1.0",
      source_episode_ids: ["ep_m2", "ep_shared"],
    });
    const mergedPkg = makePolicyPackage({
      policy_id: "pol_merge_combined",
      version: "0.2.0",
      declared_effects: ["planner_ask_only", "memory_projection_read"], // material change
      source_episode_ids: ["ep_m1", "ep_m2", "ep_shared"],
      parent_policy_refs: [
        { policy_id: "pol_merge_a", version: "0.1.0" },
        { policy_id: "pol_merge_b", version: "0.1.0" },
      ],
      provenance: {
        generator_ref: "merger_v0.1",
        validator_version: "validator_v0.1",
        merge_rule_version: "merge_v0.1",
        normalized_policy_hash: "",
      },
    });
    const mergedBundle = makeNlBundle("18", "policy_nl_merged@v2", "0.2.0");

    // Overwriting a parent version in place is blocked
    const overwriteAttempt = await proposePolicyMerge({
      parent_packages: [parentA, parentB],
      merged_package: { ...mergedPkg, policy_id: parentA.policy_id, version: parentA.version },
      proposed_subtask: mergedBundle.subtask,
      proposed_option: mergedBundle.option,
      proposed_model: mergedBundle.model,
      package_ref: "pkg://pol_merge_a@0.1.0",
      evidence_mode: "sidecar",
      namespace: "stage-a-nl",
      idempotency_key: "idem_merge_overwrite",
    });
    expect(overwriteAttempt.gate).toBe("blocked");

    const extraParentPkg = makePolicyPackage({
      ...mergedPkg,
      parent_policy_refs: [
        ...mergedPkg.parent_policy_refs,
        { policy_id: "pol_merge_unexpected", version: "9.9.9" },
      ],
      provenance: { ...mergedPkg.provenance },
    });
    const extraParentAttempt = await proposePolicyMerge({
      parent_packages: [parentA, parentB],
      merged_package: extraParentPkg,
      proposed_subtask: mergedBundle.subtask,
      proposed_option: mergedBundle.option,
      proposed_model: mergedBundle.model,
      package_ref: "pkg://pol_merge_extra@0.2.0",
      evidence_mode: "sidecar",
      namespace: "stage-a-nl",
      idempotency_key: "idem_merge_extra_parent",
    });
    expect(extraParentAttempt.gate).toBe("blocked");

    // Cross-principal merge and duplicate source_episode_ids MUST block
    const crossPrincipalB = makePolicyPackage({
      policy_id: "pol_merge_bob",
      version: "0.1.0",
      trajectory_scope: {
        namespace: "stage-a-nl",
        principal_id: "bob",
        task_signature: { goal: "repair incomplete markdown lineage" },
        episode_pattern: "markdown_lineage_*",
        proximity: ["ep_m2"],
      },
      source_episode_ids: ["ep_m2"],
    });
    expect((await proposePolicyMerge({
      parent_packages: [parentA, crossPrincipalB],
      merged_package: mergedPkg,
      proposed_subtask: mergedBundle.subtask,
      proposed_option: mergedBundle.option,
      proposed_model: mergedBundle.model,
      package_ref: "pkg://pol_merge_cross@0.2.0",
      evidence_mode: "sidecar",
      namespace: "stage-a-nl",
      idempotency_key: "idem_merge_cross_principal",
    })).gate).toBe("blocked");

    const dupEpisodesPkg = makePolicyPackage({
      ...mergedPkg,
      source_episode_ids: ["ep_m1", "ep_m1", "ep_m2", "ep_shared"],
      provenance: { ...mergedPkg.provenance, merge_rule_version: "merge_v0.1" },
    });
    expect((await proposePolicyMerge({
      parent_packages: [parentA, parentB],
      merged_package: dupEpisodesPkg,
      proposed_subtask: mergedBundle.subtask,
      proposed_option: mergedBundle.option,
      proposed_model: mergedBundle.model,
      package_ref: "pkg://pol_merge_dup_ep@0.2.0",
      evidence_mode: "sidecar",
      namespace: "stage-a-nl",
      idempotency_key: "idem_merge_dup_ep",
    })).gate).toBe("blocked");

    // Secondary parent material difference MUST still flag requires_reevaluation=true
    const secondaryDiffParentB = makePolicyPackage({
      policy_id: "pol_merge_b_diff",
      version: "0.1.0",
      declared_effects: ["planner_ask_only", "memory_projection_read"],
      source_episode_ids: ["ep_m2", "ep_shared"],
    });
    const mergedMatchesPrimaryOnly = makePolicyPackage({
      policy_id: "pol_merge_sec_diff",
      version: "0.2.0",
      declared_effects: ["planner_ask_only"], // matches parentA, differs from secondaryDiffParentB
      source_episode_ids: ["ep_m1", "ep_m2", "ep_shared"],
      parent_policy_refs: [
        { policy_id: "pol_merge_a", version: "0.1.0" },
        { policy_id: "pol_merge_b_diff", version: "0.1.0" },
      ],
      provenance: {
        generator_ref: "merger_v0.1",
        validator_version: "validator_v0.1",
        merge_rule_version: "merge_v0.1",
        normalized_policy_hash: "",
      },
    });
    const secDiffBundle = makeNlBundle("18_sec", "policy_nl_merged_sec@v2", "0.2.0");
    const secDiffRes = await proposePolicyMerge({
      parent_packages: [parentA, secondaryDiffParentB],
      merged_package: mergedMatchesPrimaryOnly,
      proposed_subtask: secDiffBundle.subtask,
      proposed_option: secDiffBundle.option,
      proposed_model: secDiffBundle.model,
      package_ref: "pkg://pol_merge_sec_diff@0.2.0",
      evidence_mode: "sidecar",
      namespace: "stage-a-nl",
      idempotency_key: "idem_merge_sec_diff",
    });
    expect(secDiffRes.gate).toBe("pass");
    expect(secDiffRes.requires_reevaluation).toBe(true);
    expect(secDiffRes.material_changes).toContain("declared_effects");

    // Valid immutable merge creates a fresh proposed candidate with deduplicated episodes and material_changes flagged
    const merged = await proposePolicyMerge({
      parent_packages: [parentA, parentB],
      merged_package: mergedPkg,
      proposed_subtask: mergedBundle.subtask,
      proposed_option: mergedBundle.option,
      proposed_model: mergedBundle.model,
      package_ref: "pkg://pol_merge_combined@0.2.0",
      evidence_mode: "sidecar",
      namespace: "stage-a-nl",
      idempotency_key: "idem_merge_18",
    });
    expect(merged).toMatchObject({
      gate: "pass",
      reused: false,
      requires_reevaluation: true,
      deduplicated_source_episodes: ["ep_m1", "ep_m2", "ep_shared"],
    });
    expect(merged.material_changes).toContain("declared_effects");
    // Merged candidate is proposed only, never automatically active_release
    expect((await listActiveCapabilityMetadata()).some((c) => c.option_id === mergedBundle.option.option_id)).toBe(false);
  });

  it("LIFE-19 & LIFE-20: scoped contradiction propagation preserves alternative justifications and unrelated options, and blocks authority expansion / generated Horn rules", async () => {
    expect((await registerRule({
      rule_id: "R1",
      horn_body: "dep_premise(X, Y)",
      horn_head: "dep_derived(X, Y)",
      opt_i: {},
      opt_pi: {},
      opt_beta: {},
      layer: "rule",
      lin_source: "stage-a-test",
      lin_version: "1.0",
      lin_theta: null,
      lin_actor: "vitest",
      status: "in",
    })).gate).toBe("pass");

    const fRoot = await memory_set({
      predicate: "dep_premise",
      args: ["life19", "root_bad"],
      claim: "dep_premise(life19, root_bad)",
      layer: "knowledge",
      jPremiseIds: [],
      epsType: "confidence",
      epsValue: 0.9,
      epsSource: "test",
      linSource: "stage-a-test",
      linVersion: "1.0",
      linActor: "vitest",
      verify: "unit",
    });
    const fAltValid = await memory_set({
      predicate: "dep_premise",
      args: ["life19", "alt_valid"],
      claim: "dep_premise(life19, alt_valid)",
      layer: "knowledge",
      jPremiseIds: [],
      epsType: "confidence",
      epsValue: 0.9,
      epsSource: "test",
      linSource: "stage-a-test",
      linVersion: "1.0",
      linActor: "vitest",
      verify: "unit",
    });
    const fDerivedSingle = await memory_set({
      predicate: "dep_derived",
      args: ["life19", "single"],
      claim: "dep_derived(life19, single)",
      layer: "knowledge",
      jPremiseIds: [fRoot.id],
      jRuleId: "R1",
      epsType: "confidence",
      epsValue: 0.8,
      epsSource: "test",
      linSource: "stage-a-test",
      linVersion: "1.0",
      linActor: "vitest",
      verify: "unit",
    });
    const fDerivedAlt = await memory_set({
      predicate: "dep_derived",
      args: ["life19", "with_alt"],
      claim: "dep_derived(life19, with_alt)",
      layer: "knowledge",
      jPremiseIds: [fRoot.id],
      jRuleId: "R1",
      epsType: "confidence",
      epsValue: 0.8,
      epsSource: "test",
      linSource: "stage-a-test",
      linVersion: "1.0",
      linActor: "vitest",
      verify: "unit",
    });
    // Second-hop derived fact depending on fDerivedAlt (must ALSO be preserved via fixed-point alternative justification!)
    const fDerivedAltHop2 = await memory_set({
      predicate: "dep_derived",
      args: ["life19", "with_alt_hop2"],
      claim: "dep_derived(life19, with_alt_hop2)",
      layer: "knowledge",
      jPremiseIds: [fDerivedAlt.id],
      jRuleId: "R1",
      epsType: "confidence",
      epsValue: 0.8,
      epsSource: "test",
      linSource: "stage-a-test",
      linVersion: "1.0",
      linActor: "vitest",
      verify: "unit",
    });
    // Add explicit justifications so findAffectedFacts traverses all hops, plus an alternative valid justification for fDerivedAlt
    await client.putJustifications([
      { id: "just_life19_1", derived_id: fDerivedSingle.id, premise_ids: [fRoot.id], rule_id: "R1", active: true, derivation_ts: 1700003000 },
      { id: "just_life19_2", derived_id: fDerivedAlt.id, premise_ids: [fRoot.id], rule_id: "R1", active: true, derivation_ts: 1700003001 },
      { id: "just_life19_alt", derived_id: fDerivedAlt.id, premise_ids: [fAltValid.id], rule_id: "R1", active: true, derivation_ts: 1700003002 },
      { id: "just_life19_hop2", derived_id: fDerivedAltHop2.id, premise_ids: [fDerivedAlt.id], rule_id: "R1", active: true, derivation_ts: 1700003003 },
    ]);

    // Register 4 governed options: (1) depends on fDerivedSingle (affected), (2) depends on fDerivedAlt (preserved), (3) depends on 2-hop fDerivedAltHop2 (preserved), (4) unrelated
    const mandate19 = {
      scope: { option_ids: ["opt_nl_19_dep", "opt_nl_19_alt", "opt_nl_19_hop2", "opt_nl_19_unrel"], allowed_effects: ["execute", "planner_ask_only"] },
      policy_version: "stage-a-v0.5.1",
      source_actor: "operator",
      strength: "explicit" as const,
      mode: "enforce" as const,
      budget: { max_steps: 10 },
    };
    const registerNl = async (suffix: string, piRef: string, premises: string[]) => {
      const pkg = makePolicyPackage({
        policy_id: `pol_life19_${suffix}`,
        version: "0.1.0",
        compatible_actions: [{ pi_type: "natural_language", pi_ref: piRef, action_type: "ask" }],
      });
      const b = makeNlBundle(suffix, piRef, "0.1.0", premises);
      const id = await identifyProceduralCandidate({
        candidate_kind: "trajectory_policy",
        source_kind: "trajectory",
        source_ref: `ep_${suffix}`,
        task_signature: pkg.trajectory_scope.task_signature,
        proposed_subtask: b.subtask,
        proposed_option: b.option,
        proposed_model: b.model,
        package_ref: `pkg://pol_${suffix}@0.1.0`,
        evidence_mode: "real",
        namespace: "stage-a-nl",
        idempotency_key: `idem_${suffix}`,
      });
      await approveProceduralCandidate({ candidate_id: id.candidate_id, actor: "owner", approval_ref: `appr_${suffix}` });
      expect((await registerApprovedCandidate({
        candidate_id: id.candidate_id,
        package_hash: pkg.provenance.normalized_policy_hash,
        policy_package: pkg,
        mandate: mandate19,
      })).gate).toBe("pass");
      return b;
    };

    const depOpt = await registerNl("19_dep", "pol_19_dep@v1", [fDerivedSingle.id]);
    const altOpt = await registerNl("19_alt", "pol_19_alt@v1", [fDerivedAlt.id]);
    const hop2Opt = await registerNl("19_hop2", "pol_19_hop2@v1", [fDerivedAltHop2.id]);
    const unrelOpt = await registerNl("19_unrel", "pol_19_unrel@v1", []);

    // LIFE-20: Generated Horn rules, R4, non-affected rule IDs, and authority expansion are strictly blocked
    expect((await propagateCapabilityDemotion({
      premise_fact_id: fRoot.id,
      actor: "arbiter",
      reason: "generated rule attempt",
      generated: true,
    })).gate).toBe("blocked");
    expect((await propagateCapabilityDemotion({
      premise_fact_id: fRoot.id,
      actor: "arbiter",
      reason: "wrong fixed rule attempt",
      rule_id: "guidance_eligible",
    })).gate).toBe("blocked");
    expect((await propagateCapabilityDemotion({
      premise_fact_id: fRoot.id,
      actor: "arbiter",
      reason: "R4 attempt",
      rule_id: "R4",
    })).gate).toBe("blocked");
    expect((await propagateCapabilityDemotion({
      premise_fact_id: fRoot.id,
      actor: "arbiter",
      reason: "expand mandate attempt",
      authority_effects: { expands_mandate: true },
    })).gate).toBe("blocked");
    expect((await propagateCapabilityDemotion({
      premise_fact_id: fRoot.id,
      actor: "arbiter",
      reason: "transfer support attempt",
      authority_effects: { transfers_support: true },
    })).gate).toBe("blocked");

    // LIFE-19: Valid scoped contradiction demotes ONLY depOpt; altOpt, 2-hop hop2Opt, and unrelOpt stay intact
    const prop = await propagateCapabilityDemotion({
      premise_fact_id: fRoot.id,
      actor: "arbiter",
      reason: "premise contradicted",
    });
    expect(prop.gate).toBe("pass");
    expect(prop.affected_fact_ids).toEqual([fDerivedAlt.id, fDerivedAltHop2.id, fDerivedSingle.id].sort());
    expect(prop.preserved_by_alternative_justification_ids).toEqual([fDerivedAlt.id, fDerivedAltHop2.id].sort());
    expect(prop.affected_option_ids).toEqual([depOpt.option.option_id]);
    expect(prop.demoted_option_ids).toEqual([depOpt.option.option_id]);

    const depAfter = await client.getOptionById(depOpt.option.option_id);
    const altAfter = await client.getOptionById(altOpt.option.option_id);
    const hop2After = await client.getOptionById(hop2Opt.option.option_id);
    const unrelAfter = await client.getOptionById(unrelOpt.option.option_id);
    expect(depAfter.rows[0]![depAfter.headers.indexOf("status")]).toBe("revoked");
    expect(altAfter.rows[0]![altAfter.headers.indexOf("status")]).toBe("probation");
    expect(hop2After.rows[0]![hop2After.headers.indexOf("status")]).toBe("probation");
    expect(unrelAfter.rows[0]![unrelAfter.headers.indexOf("status")]).toBe("probation");

    // Verify 7 memory-governance tools and R4 remain unchanged
    expect(Object.keys(OPTIONMEMORY_TOOL_CONTRACTS).sort()).toEqual([
      "memory_get",
      "memory_query",
      "memory_retract",
      "memory_set",
      "propose_option",
      "revoke",
      "settle",
    ]);
    expect((await registerRule({
      rule_id: "R4",
      horn_body: "a(X)",
      horn_head: "delta(X)",
      opt_i: {},
      opt_pi: {},
      opt_beta: {},
      layer: "rule",
      lin_source: "test",
      lin_version: "1.0",
      lin_theta: null,
      lin_actor: "vitest",
      status: "in",
    })).gate).toBe("blocked");
  });
});
