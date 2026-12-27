import { getMemoryClient } from "../memory/client";
import type { ModelRow, OptionRow } from "../memory/assets";
import type { FactRow } from "../memory/mnesticClient";
import {
  APPROVAL_KINDS,
  type ApprovalKind,
} from "../datastore/evidence-envelope";
import {
  fulfillmentForPiType,
  projectModelCalibration,
  type ModelCalibrationProjection,
  type OptionFulfillment,
} from "../runtime/learning-contracts";
import {
  isBuiltinExecutionChannel,
  isTrustedLifecycleFact,
} from "./procedural-candidates";

export interface ActiveCapabilityMetadata {
  option_id: string;
  model_id: string;
  capability_key: string;
  claim: string;
  fulfillment: OptionFulfillment;
  pi_type: string;
  pi_ref: string;
  lin_version: string;
  policy_version: string | null;
  declared_effects: string[];
  approval_kind: ApprovalKind | null;
  standing_policy_id: string | null;
  standing_policy_version: string | null;
  calibration: ModelCalibrationProjection;
  status: "active_release";
  asset_status: string;
  active_release_id: string;
  evidence_refs: string[];
  parent_option_id: string | null;
  parent_version: string | null;
  origin_event_id: string | null;
}

export interface CapabilityHistoryEntry {
  option_id: string;
  model_id: string;
  claim: string;
  fulfillment: OptionFulfillment;
  pi_type: string;
  pi_ref: string;
  lin_version: string;
  asset_status: string;
  model_status: string | null;
  active_release_id: string | null;
  approval_kind: ApprovalKind | null;
  standing_policy_id: string | null;
  standing_policy_version: string | null;
  calibration: ModelCalibrationProjection | null;
  parent_option_id: string | null;
  parent_version: string | null;
  origin_event_id: string | null;
  events: Array<{
    event_id: string;
    predicate: string;
    action: string;
    status: string;
    actor: string;
    args: string[];
  }>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function governanceEventsForOption(facts: readonly FactRow[], optionId: string): CapabilityHistoryEntry["events"] {
  const candidateIdsForOption = new Set<string>();
  for (const row of facts) {
    if (!isTrustedLifecycleFact(row, "candidate_register")) continue;
    const args = Array.isArray(row.args) ? row.args.map(String) : [];
    if (args[2] === optionId && args[1]) {
      candidateIdsForOption.add(args[1]);
    }
  }
  const matched: CapabilityHistoryEntry["events"] = [];
  for (const row of facts) {
    if (!isTrustedLifecycleFact(row)) continue;
    const args = Array.isArray(row.args) ? row.args.map(String) : [];
    const action = args[0] ?? "";
    const referencesOption =
      (action === "candidate_approve" && Boolean(args[1]) && candidateIdsForOption.has(args[1]!)) ||
      (action === "candidate_register" && args[2] === optionId) ||
      (action === "capability_settle" && args[1] === optionId) ||
      (action === "active_release" && args[2] === optionId) ||
      (action === "capability_revoke" && args[1] === optionId) ||
      (action === "demotion_index" && args[1] === optionId);
    if (!referencesOption) continue;
    matched.push({
      event_id: String(row.id),
      predicate: String(row.predicate),
      action,
      status: String(row.status),
      actor: String(row.lin_actor ?? ""),
      args,
    });
  }
  return matched.sort((a, b) => a.event_id.localeCompare(b.event_id));
}

function extractModelMetadata(model: ModelRow | undefined): {
  policy_version: string | null;
  declared_effects: string[];
  namespace: string | null;
  approval_kind: ApprovalKind | null;
  standing_policy_id: string | null;
  standing_policy_version: string | null;
  calibration: ModelCalibrationProjection | null;
} {
  const spec = model && isRecord(model.evidence_spec) ? model.evidence_spec : {};
  const policyVersion = typeof spec.policy_version === "string" ? spec.policy_version : null;
  const declaredEffects = Array.isArray(spec.declared_effects)
    ? spec.declared_effects.filter((v): v is string => typeof v === "string")
    : [];
  const namespace = typeof spec.namespace === "string" ? spec.namespace : null;
  const approvalKind =
    typeof spec.approval_kind === "string" && (APPROVAL_KINDS as readonly string[]).includes(spec.approval_kind)
      ? (spec.approval_kind as ApprovalKind)
      : null;
  const standingPolicyId = typeof spec.standing_policy_id === "string" ? spec.standing_policy_id : null;
  const standingPolicyVersion =
    typeof spec.standing_policy_version === "string" ? spec.standing_policy_version : null;
  const calibration = model ? projectModelCalibration(model) : null;
  return {
    policy_version: policyVersion,
    declared_effects: declaredEffects,
    namespace,
    approval_kind: approvalKind,
    standing_policy_id: standingPolicyId,
    standing_policy_version: standingPolicyVersion,
    calibration,
  };
}

/**
 * S2 read-only live projection of settled + active_release capabilities.
 * Never returns implementation bodies, raw payloads, built-in channels,
 * probation/revoked/dormant assets, or unapproved procedural candidates.
 */
export async function listActiveCapabilityMetadata(filter?: {
  capability_key?: string;
}): Promise<ActiveCapabilityMetadata[]> {
  const client = getMemoryClient();
  const [options, models, facts] = await Promise.all([
    client.listOptions(),
    client.listModels(),
    client.listAllFactRows(),
  ]);
  const optionMap = new Map<string, OptionRow>(options.map((o) => [o.option_id, o]));
  const modelMap = new Map<string, ModelRow>(models.map((m) => [m.model_id, m]));

  const results: ActiveCapabilityMetadata[] = [];
  const seenKeys = new Set<string>();
  for (const fact of facts) {
    if (fact.status !== "in" || !isTrustedLifecycleFact(fact, "active_release")) continue;
    const args = Array.isArray(fact.args) ? fact.args.map(String) : [];
    const capabilityKey = args[1] ?? "";
    const optionId = args[2] ?? "";
    if (!capabilityKey || !optionId) continue;
    if (filter?.capability_key && capabilityKey !== filter.capability_key) continue;
    const dedupeKey = `${capabilityKey}\0${optionId}`;
    if (seenKeys.has(dedupeKey)) continue;

    const option = optionMap.get(optionId);
    if (!option || option.status !== "settled" || isBuiltinExecutionChannel(option)) continue;
    const model = modelMap.get(option.model_binding);
    if (!model || model.status !== "settled" || model.option_id !== option.option_id) continue;

    seenKeys.add(dedupeKey);
    const meta = extractModelMetadata(model);
    const evidenceRefs = [
      String(fact.id),
      ...model.j_records.filter((ref) => typeof ref === "string"),
    ];
    results.push({
      option_id: option.option_id,
      model_id: model.model_id,
      capability_key: capabilityKey,
      claim: option.claim,
      fulfillment: fulfillmentForPiType(option.pi_type),
      pi_type: option.pi_type,
      pi_ref: option.pi_ref,
      lin_version: option.lin_version,
      policy_version: meta.policy_version,
      declared_effects: meta.declared_effects,
      approval_kind: meta.approval_kind,
      standing_policy_id: meta.standing_policy_id,
      standing_policy_version: meta.standing_policy_version,
      calibration: meta.calibration!,
      status: "active_release",
      asset_status: option.status,
      active_release_id: String(fact.id),
      evidence_refs: [...new Set(evidenceRefs)].sort(),
      parent_option_id: option.parent_option_id ?? null,
      parent_version: option.parent_version ?? null,
      origin_event_id: option.origin_event_id ?? null,
    });
  }
  return results.sort(
    (a, b) => a.capability_key.localeCompare(b.capability_key) || a.option_id.localeCompare(b.option_id),
  );
}

/**
 * S2 read-only live capability history projection including dormant/revoked assets
 * and governance/demotion audit trails, without ever reloading revoked assets.
 */
export async function listCapabilityHistory(optionId?: string): Promise<CapabilityHistoryEntry[]> {
  const client = getMemoryClient();
  const [options, models, facts] = await Promise.all([
    client.listOptions(),
    client.listModels(),
    client.listAllFactRows(),
  ]);
  const modelMap = new Map<string, ModelRow>(models.map((m) => [m.model_id, m]));
  const activeReleaseByOption = new Map<string, string>();
  for (const fact of facts) {
    if (fact.status !== "in" || !isTrustedLifecycleFact(fact, "active_release")) continue;
    const args = Array.isArray(fact.args) ? fact.args.map(String) : [];
    if (args[2]) {
      activeReleaseByOption.set(args[2], String(fact.id));
    }
  }

  const targetOptions = options.filter((option) => {
    if (isBuiltinExecutionChannel(option)) return false;
    if (optionId && option.option_id !== optionId) return false;
    const events = governanceEventsForOption(facts, option.option_id);
    return optionId ? true : events.length > 0;
  });

  return targetOptions
    .map((option) => {
      const model = modelMap.get(option.model_binding);
      const meta = extractModelMetadata(model);
      return {
        option_id: option.option_id,
        model_id: option.model_binding,
        claim: option.claim,
        fulfillment: fulfillmentForPiType(option.pi_type),
        pi_type: option.pi_type,
        pi_ref: option.pi_ref,
        lin_version: option.lin_version,
        asset_status: option.status,
        model_status: model?.status ?? null,
        active_release_id: option.status === "settled" ? (activeReleaseByOption.get(option.option_id) ?? null) : null,
        approval_kind: meta.approval_kind,
        standing_policy_id: meta.standing_policy_id,
        standing_policy_version: meta.standing_policy_version,
        calibration: meta.calibration,
        parent_option_id: option.parent_option_id ?? null,
        parent_version: option.parent_version ?? null,
        origin_event_id: option.origin_event_id ?? null,
        events: governanceEventsForOption(facts, option.option_id),
      };
    })
    .sort((a, b) => a.option_id.localeCompare(b.option_id));
}
