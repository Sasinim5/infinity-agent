import type { EmbeddingPort } from "./port";

export class TransformersModuleMissingError extends Error {
  constructor() {
    super(
      'Optional dependency "@huggingface/transformers" is not installed. Install it manually to enable transformer embeddings.',
    );
    this.name = "TransformersModuleMissingError";
  }
}

interface PipelineLike {
  (
    texts: string[] | string,
    opts?: Record<string, unknown>,
  ): Promise<unknown> | unknown;
}

interface TransformersModuleLike {
  pipeline: (
    task: "feature-extraction",
    model: string,
  ) => Promise<PipelineLike>;
}

function extractVectors(raw: unknown): Float32Array[] {
  if (Array.isArray(raw)) {
    return raw.map((entry) => toFloat32(entry));
  }
  if (isObject(raw) && "tolist" in raw && typeof raw.tolist === "function") {
    return extractVectors(raw.tolist());
  }
  if (
    isObject(raw) &&
    "data" in raw &&
    raw.data instanceof Float32Array &&
    "dims" in raw &&
    Array.isArray(raw.dims)
  ) {
    const dims = raw.dims as number[];
    if (dims.length === 2) {
      const [rows, cols] = dims;
      const out: Float32Array[] = [];
      for (let r = 0; r < rows; r += 1) {
        out.push(raw.data.slice(r * cols, (r + 1) * cols));
      }
      return out;
    }
    return [raw.data];
  }
  return [toFloat32(raw)];
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function toFloat32(value: unknown): Float32Array {
  if (value instanceof Float32Array) {
    return value;
  }
  if (Array.isArray(value)) {
    return Float32Array.from(
      value.map((v) => (typeof v === "number" ? v : Number(v))),
    );
  }
  throw new Error("Cannot convert embedding output to Float32Array.");
}

export interface TransformersEmbeddingOptions {
  modelId: string;
  prefix?: string;
}

export class TransformersEmbeddingPort implements EmbeddingPort {
  readonly name: string;
  readonly dim: number;
  private readonly modelId: string;
  private readonly prefix: string;
  private extractor: PipelineLike | null = null;

  constructor(opts: TransformersEmbeddingOptions) {
    this.modelId = opts.modelId;
    this.prefix = opts.prefix ?? "query: ";
    this.name = `transformers:${this.modelId}`;
    this.dim = 0;
  }

  private async getExtractor(): Promise<PipelineLike> {
    if (this.extractor) {
      return this.extractor;
    }
    let mod: TransformersModuleLike;
    try {
      const specifier: string = "@huggingface/transformers";
      mod = (await import(specifier)) as unknown as TransformersModuleLike;
    } catch (error) {
      if (
        error instanceof Error &&
        /(Cannot find package|Cannot find module|ERR_MODULE_NOT_FOUND)/.test(
          error.message,
        )
      ) {
        throw new TransformersModuleMissingError();
      }
      throw error;
    }
    this.extractor = await mod.pipeline("feature-extraction", this.modelId);
    return this.extractor;
  }

  private prefixText(text: string): string {
    const prefix = this.prefix;
    if (!prefix) {
      return text;
    }
    if (this.modelId.toLowerCase().includes("e5")) {
      return `${prefix}${text}`;
    }
    return text;
  }

  async embed(texts: string[]): Promise<Float32Array[]> {
    if (texts.length === 0) {
      return [];
    }
    const extractor = await this.getExtractor();
    const prefixed = texts.map((t) => this.prefixText(t));
    const output = await extractor(prefixed, {
      pooling: "mean",
      normalize: true,
    });
    const vectors = extractVectors(output);
    return vectors;
  }
}
