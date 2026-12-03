import { tokenizeHybrid } from "../util/text";

export type LexicalRepresentation = Map<string, number>;

export interface SimilarityBackend<TRepresentation = unknown> {
  readonly name: string;
  readonly kind: "vector" | "lexical";
  readonly defaultNewTopicThreshold: number;
  represent(text: string): Promise<TRepresentation>;
  compare(query: TRepresentation, topic: TRepresentation): number;
}

function termFrequency(tokens: string[]): LexicalRepresentation {
  const map = new Map<string, number>();
  for (const token of tokens) {
    map.set(token, (map.get(token) ?? 0) + 1);
  }
  return map;
}

export class LexicalSimilarityBackend
  implements SimilarityBackend<LexicalRepresentation>
{
  readonly name = "lexical-fallback";
  readonly kind = "lexical" as const;
  // Calibrated for short Chinese queries: genuine topic continuations score
  // ~0.09-0.15 while unrelated new subjects score <=0.05 (M0 routing logs).
  readonly defaultNewTopicThreshold = 0.08;

  async represent(text: string): Promise<LexicalRepresentation> {
    return termFrequency(tokenizeHybrid(text));
  }

  compare(query: LexicalRepresentation, topic: LexicalRepresentation): number {
    if (query.size === 0 || topic.size === 0) {
      return 0;
    }
    let dot = 0;
    let qNorm = 0;
    let tNorm = 0;

    for (const qv of query.values()) {
      qNorm += qv * qv;
    }
    for (const tv of topic.values()) {
      tNorm += tv * tv;
    }
    for (const [term, qv] of query.entries()) {
      const tv = topic.get(term);
      if (tv !== undefined) {
        dot += qv * tv;
      }
    }

    if (qNorm <= 0 || tNorm <= 0) {
      return 0;
    }
    return dot / (Math.sqrt(qNorm) * Math.sqrt(tNorm));
  }
}
