import {
  embedBatch,
  selectFacetLabels,
  facetEmbeddingText,
  projectDomainContext,
  facetSetHash,
  type FacetEmbedding,
} from "../lib/embeddings";
import { inferCapabilityModality, type CapabilitySpec, type Modality, type Provenance } from "./modality";

export type FacetInput = { label: string; text: string; modality: Modality[]; provenance: Provenance; paths?: string[] };

const FACET_MECHANISM = process.env.REPLEN_FACET_MECHANISM === "1";

export function facetInputsFor(input: {
  capabilities?: CapabilitySpec[] | null;
  capabilityTags?: string[] | null;
  keyCapabilities?: string[] | null;
  readmeMd?: string | null;
  claudeMd?: string | null;
  projectName?: string | null;
  projectSlug?: string | null;
  purpose?: string | null;
  domainTags?: string[] | null;
}): { hash: string; inputs: FacetInput[] } {
  const specByTag = new Map<string, CapabilitySpec>();
  for (const c of input.capabilities ?? []) {
    if (c && typeof c.tag === "string" && c.tag.trim()) {
      const k = c.tag.trim().toLowerCase();
      if (!specByTag.has(k)) specByTag.set(k, c);
    }
  }
  const bareSource = (input.capabilityTags?.length ? input.capabilityTags : input.keyCapabilities) ?? [];
  const allTags = [...(input.capabilities ?? []).map((c) => c?.tag), ...bareSource];
  const capLabels = selectFacetLabels(allTags);

  const domainContext = projectDomainContext({ purpose: input.purpose, keyCapabilities: input.keyCapabilities, tags: input.domainTags });
  const inputs: FacetInput[] = [];
  const seen = new Set<string>();
  for (const l of capLabels) {
    const k = l.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    const spec = specByTag.get(k);
    const descriptor = spec?.descriptor && spec.descriptor.trim() !== l ? spec.descriptor : null;
    const modality = spec?.modality?.length ? spec.modality : inferCapabilityModality(l, descriptor);
    const provenance: Provenance = spec?.provenance ?? (descriptor ? "grounded" : "inferred");
    const mechanism = FACET_MECHANISM && spec?.mechanism?.trim() ? spec.mechanism : null;
    inputs.push({ label: l, text: facetEmbeddingText(l, descriptor, domainContext, mechanism), modality, provenance, paths: spec?.paths?.length ? spec.paths : undefined });
  }
  const hash = facetSetHash(inputs.map((f) => `${f.label}::${f.text}::${f.modality.join(",")}::${f.provenance}`));
  return { hash, inputs };
}

export async function embedFacets(inputs: FacetInput[]): Promise<FacetEmbedding[]> {
  if (inputs.length === 0) return [];
  const vecs = await embedBatch(inputs.map((f) => f.text));
  const facets: FacetEmbedding[] = [];
  for (let i = 0; i < inputs.length; i++) {
    const r = vecs[i];
    if (r) facets.push({ label: inputs[i].label, vec: r.vector, modality: inputs[i].modality, provenance: inputs[i].provenance, paths: inputs[i].paths });
  }
  return facets;
}
