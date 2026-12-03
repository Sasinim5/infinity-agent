import { cosineSimilarity } from "../store/vectors";
import type { EmbeddingPort } from "./port";
import {
  LexicalSimilarityBackend,
  type SimilarityBackend,
} from "./lexical";
import {
  TransformersEmbeddingPort,
  TransformersModuleMissingError,
} from "./transformers";

interface VectorSimilarityBackend extends SimilarityBackend<Float32Array> {
  readonly kind: "vector";
  readonly embedding: EmbeddingPort;
}

class EmbeddingSimilarityBackend implements VectorSimilarityBackend {
  readonly kind = "vector" as const;
  readonly name: string;
  readonly defaultNewTopicThreshold = 0.8;
  readonly embedding: EmbeddingPort;

  constructor(embedding: EmbeddingPort) {
    this.embedding = embedding;
    this.name = embedding.name;
  }

  async represent(text: string): Promise<Float32Array> {
    const [vector] = await this.embedding.embed([text]);
    return vector ?? new Float32Array();
  }

  compare(query: Float32Array, topic: Float32Array): number {
    return cosineSimilarity(query, topic);
  }
}

export type UnifiedSimilarityBackend =
  | VectorSimilarityBackend
  | SimilarityBackend;

export interface SimilarityFactoryOptions {
  backend: "auto" | "transformers" | "lexical";
  model: string;
  prefix: string;
  logger?: (message: string) => void;
}

let warnedMissingTransformers = false;

export async function createSimilarityBackend(
  options: SimilarityFactoryOptions,
): Promise<UnifiedSimilarityBackend> {
  if (options.backend === "lexical") {
    return new LexicalSimilarityBackend();
  }

  if (options.backend === "transformers" || options.backend === "auto") {
    try {
      const port = new TransformersEmbeddingPort({
        modelId: options.model,
        prefix: options.prefix,
      });
      await port.embed(["ping"]);
      return new EmbeddingSimilarityBackend(port);
    } catch (error) {
      const shouldFallback =
        options.backend === "auto" &&
        (error instanceof TransformersModuleMissingError || error instanceof Error);
      if (!shouldFallback) {
        throw error;
      }
      if (!warnedMissingTransformers) {
        warnedMissingTransformers = true;
        const detail = error instanceof Error ? error.message : String(error);
        options.logger?.(
          `[warn] embedding backend fallback: using lexical similarity (${detail})`,
        );
      }
      return new LexicalSimilarityBackend();
    }
  }

  return new LexicalSimilarityBackend();
}
