// Adds core's `_meta.aoe` primitives to the two Claude adapter requests that carry
// data only Claude names: AskUserQuestion option previews and the ExitPlanMode plan.

import { isObject } from "../proxy-sdk/envelope.js";
import type { RequestRewriter } from "../proxy-sdk/index.js";

/** Core's `option_preview` for every option that carries the adapter's preview. */
function previewOptions(params: Record<string, unknown>, envelope: Parameters<RequestRewriter>[1]): boolean {
  const schema = params.requestedSchema;
  const properties = isObject(schema) ? schema.properties : undefined;
  let changed = false;
  for (const property of Object.values(isObject(properties) ? properties : {})) {
    if (!isObject(property)) {
      continue;
    }
    // A single select lists its options in `oneOf`, a multi select in `items.anyOf`.
    const options = isObject(property.items) ? property.items.anyOf : property.oneOf;
    for (const option of Array.isArray(options) ? options : []) {
      if (!isObject(option) || typeof option.const !== "string" || !isObject(option._meta)) {
        continue;
      }
      const claude = option._meta["_claude/askUserQuestionOption"];
      if (!isObject(claude) || typeof claude.preview !== "string" || claude.preview === "") {
        continue;
      }
      option._meta.aoe = envelope({ option_preview: { option_id: option.const, markdown: claude.preview } });
      changed = true;
    }
  }
  return changed;
}

/** Core's `plan_proposal` for an ExitPlanMode permission request. */
function proposePlan(params: Record<string, unknown>, envelope: Parameters<RequestRewriter>[1]): boolean {
  const call = params.toolCall;
  if (!isObject(call) || !isObject(call.rawInput)) {
    return false;
  }
  // The same names the tool-call interpreter accepts, plus the request's own `name`.
  const claude = isObject(call._meta) && isObject(call._meta.claudeCode) ? call._meta.claudeCode : undefined;
  if (![call.name, claude?.toolName, call.title].includes("ExitPlanMode")) {
    return false;
  }
  const { plan } = call.rawInput;
  if (typeof plan !== "string" || plan.trim() === "") {
    return false;
  }
  params._meta = { ...(isObject(params._meta) ? params._meta : {}), aoe: envelope({ plan_proposal: { markdown: plan } }) };
  return true;
}

export const rewriteClaudeRequest: RequestRewriter = ({ method, params }, envelope) => {
  if (!isObject(params)) {
    return false;
  }
  if (method === "elicitation/create") {
    return previewOptions(params, envelope);
  }
  return method === "session/request_permission" && proposePlan(params, envelope);
};
