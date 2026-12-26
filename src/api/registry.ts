import { getMemoryClient } from "../memory/client";
import {
  type ModelRow,
  type OptionInput,
  type OptionRow,
  type RuleRow,
  type SubtaskRow,
} from "../memory/assets";
import type { GateResult } from "../runtime/nuGate";
import { isBuiltinExecutionChannel } from "./procedural-candidates";

export interface RegisterResult extends GateResult {
  id: string;
}

function missingStrings(row: object, fields: string[]): string[] {
  const value = row as Record<string, unknown>;
  return fields.filter((field) => {
    const item = value[field];
    return typeof item !== "string" || item.length === 0;
  });
}

function missingValues(row: object, fields: string[]): string[] {
  const value = row as Record<string, unknown>;
  return fields.filter((field) => value[field] === undefined || value[field] === null);
}

function blocked(id: string, fields: string[]): RegisterResult {
  return { id, gate: "blocked", reason: `missing or invalid required field(s): ${fields.join(", ")}` };
}

export async function registerRule(rule: RuleRow): Promise<RegisterResult> {
  const missing = [
    ...missingStrings(rule, ["rule_id", "horn_body", "horn_head", "layer", "lin_source", "lin_version", "lin_actor", "status"]),
    ...missingValues(rule, ["opt_i", "opt_pi", "opt_beta"]),
  ];
  if (missing.length > 0) return blocked(rule.rule_id ?? "", missing);
  if (rule.rule_id === "R4" && rule.status === "in") {
    return { id: rule.rule_id, gate: "blocked", reason: "R4 is blocked pending full-dataset calibration and explicit approval" };
  }
  await getMemoryClient().putRule(rule);
  return { id: rule.rule_id, gate: "pass" };
}

export interface RegisterOptionContext {
  viaTool?: boolean;
}

const GOVERNED_CANDIDATE_SOURCE_PATTERN = /(markdown|skill|jsonl|trajectory|policy|candidate|learned|csv|observed|external)/i;
const SKILL_PI_REF_PATTERN = /(^skill:|SKILL\.md|^pkg:\/\/)/i;

function isSkillLikeOrGovernedOption(option: OptionRow, viaTool: boolean): boolean {
  if (option.option_type !== "atomic") return true;
  if (option.template_id !== null) return true;
  if (option.pi_type === "skill") return true;
  if (option.pi_type === "natural_language") return true;
  if (SKILL_PI_REF_PATTERN.test(option.pi_ref)) return true;
  if (viaTool && GOVERNED_CANDIDATE_SOURCE_PATTERN.test(option.lin_source)) return true;
  return false;
}

export async function registerOption(
  input: OptionInput,
  context: RegisterOptionContext = {},
): Promise<RegisterResult> {
  const option: OptionRow = {
    ...input,
    option_type: input.option_type ?? "atomic",
    template_id: input.template_id ?? null,
    created_at: input.created_at ?? null,
    parent_option_id: input.parent_option_id ?? null,
    parent_version: input.parent_version ?? null,
    origin_event_id: input.origin_event_id ?? null,
  };
  const missing = [
    ...missingStrings(option, [
      "option_id", "claim", "layer", "pi_type", "pi_ref", "pi_fallback",
      "eps_type", "eps_source", "lin_source", "lin_version", "verify", "status",
      "subtask_binding", "model_binding",
    ]),
    ...missingValues(option, ["i_preconditions", "beta_success", "beta_output_schema", "j_premise_ids"]),
  ];
  if (!Number.isFinite(option.eps_value)) missing.push("eps_value");
  if (!Array.isArray(option.j_premise_ids)) missing.push("j_premise_ids");
  if (missing.length > 0) return blocked(option.option_id ?? "", [...new Set(missing)]);
  if (option.option_type !== "atomic" || option.template_id !== null) {
    return {
      id: option.option_id,
      gate: "blocked",
      reason: "governed Skill-like or non-atomic options must enter through procedural_candidates and registerApprovedCandidate",
    };
  }
  const viaTool = context.viaTool === true;
  if (viaTool) {
    if (option.status !== "probation") {
      return {
        id: option.option_id,
        gate: "blocked",
        reason: `propose_option can only propose options in status="probation" (got ${option.status})`,
      };
    }
    if (isBuiltinExecutionChannel(option)) {
      return {
        id: option.option_id,
        gate: "blocked",
        reason: `propose_option cannot register or overwrite built-in execution channel ${option.option_id}`,
      };
    }
  }
  const requiresGovernedGate = isSkillLikeOrGovernedOption(option, viaTool);
  if (requiresGovernedGate) {
    return {
      id: option.option_id,
      gate: "blocked",
      reason: "governed Skill-like or natural_language candidate cannot bypass procedural_candidates registration gate",
    };
  }

  const client = getMemoryClient();
  const existingOptRes = await client.getOptionById(option.option_id);
  if (existingOptRes.rows.length > 0) {
    const existingOpt = Object.fromEntries(
      existingOptRes.headers.map((header, idx) => [header, existingOptRes.rows[0]![idx]]),
    ) as Record<string, unknown>;
    const existingStatus = String(existingOpt.status ?? "");
    const existingPiType = String(existingOpt.pi_type ?? "");
    const existingPiRef = String(existingOpt.pi_ref ?? "");
    if (existingStatus === "revoked") {
      return {
        id: option.option_id,
        gate: "blocked",
        reason: `revoked option ${option.option_id} cannot be overwritten or resurrected via registerOption`,
      };
    }
    if (
      existingPiType === "skill" ||
      existingPiType === "natural_language" ||
      SKILL_PI_REF_PATTERN.test(existingPiRef)
    ) {
      return {
        id: option.option_id,
        gate: "blocked",
        reason: `governed option ${option.option_id} cannot be overwritten via registerOption`,
      };
    }
    if (viaTool && existingStatus === "settled") {
      return {
        id: option.option_id,
        gate: "blocked",
        reason: `propose_option cannot overwrite settled option ${option.option_id}`,
      };
    }
  }

  try {
    const candidates = await client.listProceduralCandidates();
    const matchingCandidate = candidates.find(
      (candidate) =>
        typeof candidate.proposed_option === "object" &&
        candidate.proposed_option !== null &&
        (candidate.proposed_option as Record<string, unknown>).option_id === option.option_id,
    );
    if (matchingCandidate) {
      return {
        id: option.option_id,
        gate: "blocked",
        reason: `option ${option.option_id} belongs to procedural candidate ${matchingCandidate.candidate_id}; use procedural lifecycle APIs instead of registerOption`,
      };
    }
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    if (!msg.includes("procedural_candidates")) {
      return {
        id: option.option_id,
        gate: "blocked",
        reason: `cannot verify procedural_candidates gate: ${msg}`,
      };
    }
  }

  await client.putOption(option);
  return { id: option.option_id, gate: "pass" };
}

export async function registerSubtask(subtask: SubtaskRow): Promise<RegisterResult> {
  const missing = [
    ...missingStrings(subtask, ["subtask_id", "goal", "status", "lin_source", "lin_version", "lin_actor"]),
    ...missingValues(subtask, ["context"]),
  ];
  if (!Number.isInteger(subtask.utility_queries)) missing.push("utility_queries");
  if (missing.length > 0) return blocked(subtask.subtask_id ?? "", missing);
  await getMemoryClient().putSubtask(subtask);
  return { id: subtask.subtask_id, gate: "pass" };
}

export async function registerModel(model: ModelRow): Promise<RegisterResult> {
  const missing = [
    ...missingStrings(model, [
      "model_id", "option_id", "claim", "layer", "eps_type", "eps_source",
      "status", "lin_source", "lin_version", "lin_actor", "verify",
    ]),
    ...missingValues(model, ["calibration_history", "cost_model", "j_records"]),
  ];
  for (const field of ["achievable_probability", "prediction_error", "eps_value"] as const) {
    if (!Number.isFinite(model[field])) missing.push(field);
  }
  if (!Array.isArray(model.j_records)) missing.push("j_records");
  if (missing.length > 0) return blocked(model.model_id ?? "", [...new Set(missing)]);
  await getMemoryClient().putModel(model);
  return { id: model.model_id, gate: "pass" };
}
