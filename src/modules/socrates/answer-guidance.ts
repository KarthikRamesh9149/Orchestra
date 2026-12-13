// The UI treats caveats as warnings and offers follow-ups as one-click
// prompts. They are a separate output channel from the cited answer.
// A model may select an approved question shape, never supply arbitrary
// product names, decisions, numbers, Markdown or instructions in it.
const topic = "(?:product|technical|security|delivery|pilot|release|implementation|launch|design|research|evidence|testing|data|integration|rollout)";
const questions = [
  new RegExp(`^Which (?:${topic}(?:[- ](?:readiness|coverage|quality))? )?(?:gaps|risks|dependencies|questions|assumptions) (?:matter most|need review|remain open)\\?$`, "u"),
  /^What (?:evidence|information|context) (?:is missing|supports this|should I review next)\?$/u,
  /^What gaps exist between the (?:PRD|specification|plan) and implementation\?$/u
];

export function answerGuidance(
  generated: { limitations: readonly string[]; suggested_prompts: readonly string[] },
  question: string, evidence: readonly string[]
) {
  const suggestions = generated.suggested_prompts.filter(text => questions.some(pattern => pattern.test(text)));
  // Only describe the input to this response. Do not infer that the
  // workspace, customer or product lacks data. Any sign of measurements
  // in the supplied text prevents the negative analytics caveat.
  const data = /\b(?:analytics|metrics?|measurements?|statistic\w*|telemetry|KPI|DAU|MAU|conversion|retention|adoption|usage|engagement|traffic|reporting)\b|[%‰]|\d+(?:[.,]\d+)?\s+(?:accounts?|visitors?|trials?|events?|users?|sessions?|customers?)\b/iu;
  const caveats = [question, ...evidence].some(text => data.test(text)) ? [] :
    generated.limitations.filter(text => /^No (?:live |production |pilot |test |historical |usage |live pilot )?analytics were supplied\.$/u.test(text));
  return { limitations: [...new Set(caveats)], suggested_prompts: [...new Set(suggestions)] };
}

export function visibleAnswerGuidance<T>(payload: T): T {
  if (!payload || typeof payload !== "object" || !("modelMetadata" in payload)) return payload;
  const metadata = payload.modelMetadata;
  if (!metadata || typeof metadata !== "object" || !("provider" in metadata) ||
      metadata.provider === "deterministic" || ("degraded" in metadata && metadata.degraded === true) ||
      ("guidanceVersion" in metadata && metadata.guidanceVersion === 1)) return payload;
  // Successful legacy provider answers had no independent marker for the
  // origin of the side fields. Preserve the answer, evidence and feedback.
  return { ...payload, limitations: [], suggested_prompts: [] };
}
