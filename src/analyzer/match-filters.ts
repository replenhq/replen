const RESEARCH_HANDOFF_PHRASES = [
  "worth studying",
  "worth a read",
  "for inspiration",
  "could inspire",
  "could inform",
  "study its approach",
  "study its design",
  "study the approach",
  "use as a reference",
  "use as inspiration",
  "consider studying",
  "consider reading",
  "you should research",
  "offers nothing new",
  "more work than writing custom",
  "more work than rebuilding",
  "not a drop-in",
  "not a direct plug-in",
  "not a direct fit",
  "no clear integration",
  "the value is conceptual",
  "the value is in the design",
];

export type FilterDecision =
  | { drop: false }
  | { drop: true; reason: string };

export function decideMatchFilter(input: {
  writeupMd?: string | null;
  summary?: string | null;
  whyUseful?: string | null;
  suggestedUse?: string | null;
  risks?: string | null;
  integrationApproach?: string | null;
  projectId?: number | null;
}): FilterDecision {
  if (
    (input.integrationApproach === "cleanroom-rebuild" || input.integrationApproach === "Rebuild in-house")
    && (input.projectId === null || input.projectId === undefined)
  ) {
    return { drop: true, reason: "cleanroom-rebuild without project anchor" };
  }

  const haystack = [
    input.writeupMd ?? "",
    input.summary ?? "",
    input.whyUseful ?? "",
    input.suggestedUse ?? "",
    input.risks ?? "",
  ].join(" \n ").toLowerCase();
  for (const phrase of RESEARCH_HANDOFF_PHRASES) {
    if (haystack.includes(phrase)) {
      return { drop: true, reason: `research-handoff: "${phrase}"` };
    }
  }

  return { drop: false };
}
