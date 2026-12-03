import type { Database } from "bun:sqlite";
import type { EmbeddingPort } from "../embed/port";
import { cosineSimilarity, float32ToBlob, blobToFloat32 } from "../store/vectors";

type VectorKind = "chunk" | "fact";

interface QueueTask {
  kind: VectorKind;
  id: number;
  text: string;
}

export interface VectorStore {
  readonly enabled: boolean;
  readonly model: string;
  enqueueChunk(chunkId: number, text: string): void;
  enqueueFact(factId: number, text: string): void;
  searchChunks(query: string, topK: number): Promise<Array<{ id: number; score: number }>>;
  searchFacts(query: string, topK: number): Promise<Array<{ id: number; score: number }>>;
  reindexAll(): Promise<void>;
}

interface MatrixState {
  vectors: Float32Array[];
  ids: number[];
  loaded: boolean;
}

function normalize(vec: Float32Array): Float32Array {
  let norm = 0;
  for (let i = 0; i < vec.length; i += 1) {
    norm += vec[i] * vec[i];
  }
  if (norm <= 0) {
    return vec;
  }
  const scale = 1 / Math.sqrt(norm);
  const out = new Float32Array(vec.length);
  for (let i = 0; i < vec.length; i += 1) {
    out[i] = vec[i] * scale;
  }
  return out;
}

class SqliteVectorStore implements VectorStore {
  readonly enabled = true;
  readonly model: string;
  private readonly db: Database;
  private readonly embedding: EmbeddingPort;
  private readonly queue: QueueTask[] = [];
  private queueRunning = false;
  private readonly chunkState: MatrixState = { vectors: [], ids: [], loaded: false };
  private readonly factState: MatrixState = { vectors: [], ids: [], loaded: false };

  constructor(db: Database, embedding: EmbeddingPort) {
    this.db = db;
    this.embedding = embedding;
    this.model = embedding.name;
  }

  enqueueChunk(chunkId: number, text: string): void {
    this.queue.push({ kind: "chunk", id: chunkId, text });
    void this.processQueue();
  }

  enqueueFact(factId: number, text: string): void {
    this.queue.push({ kind: "fact", id: factId, text });
    void this.processQueue();
  }

  async searchChunks(
    query: string,
    topK: number,
  ): Promise<Array<{ id: number; score: number }>> {
    await this.ensureLoaded("chunk");
    const queryVector = normalize((await this.embedding.embed([query]))[0] ?? new Float32Array());
    if (queryVector.length === 0) {
      return [];
    }
    return this.rank(this.chunkState, queryVector, topK);
  }

  async searchFacts(
    query: string,
    topK: number,
  ): Promise<Array<{ id: number; score: number }>> {
    await this.ensureLoaded("fact");
    const queryVector = normalize((await this.embedding.embed([query]))[0] ?? new Float32Array());
    if (queryVector.length === 0) {
      return [];
    }
    return this.rank(this.factState, queryVector, topK);
  }

  async reindexAll(): Promise<void> {
    const chunkRows = this.db
      .query("SELECT id, text FROM chunks ORDER BY id ASC")
      .all() as Array<{ id: number; text: string }>;
    const factRows = this.db
      .query("SELECT id, content as text FROM facts ORDER BY id ASC")
      .all() as Array<{ id: number; text: string }>;
    for (const row of chunkRows) {
      this.enqueueChunk(row.id, row.text);
    }
    for (const row of factRows) {
      this.enqueueFact(row.id, row.text);
    }
  }

  private async ensureLoaded(kind: VectorKind): Promise<void> {
    const state = kind === "chunk" ? this.chunkState : this.factState;
    if (state.loaded) {
      return;
    }
    const table = kind === "chunk" ? "chunk_vectors" : "fact_vectors";
    const idField = kind === "chunk" ? "chunk_id" : "fact_id";
    const rows = this.db
      .query(`SELECT ${idField} as id, vector, model FROM ${table} ORDER BY ${idField} ASC`)
      .all() as Array<{ id: number; vector: Uint8Array | null; model: string }>;
    state.ids = [];
    state.vectors = [];
    for (const row of rows) {
      if (row.model !== this.model) {
        const textRow =
          kind === "chunk"
            ? (this.db
                .query("SELECT text FROM chunks WHERE id = ?1 LIMIT 1")
                .get(row.id) as { text: string } | null)
            : (this.db
                .query("SELECT content as text FROM facts WHERE id = ?1 LIMIT 1")
                .get(row.id) as { text: string } | null);
        if (textRow?.text) {
          this.queue.push({ kind, id: row.id, text: textRow.text });
        }
        continue;
      }
      const vec = blobToFloat32(row.vector);
      if (!vec) {
        continue;
      }
      state.ids.push(row.id);
      state.vectors.push(vec);
    }
    state.loaded = true;
    if (this.queue.length > 0) {
      void this.processQueue();
    }
  }

  private rank(
    state: MatrixState,
    queryVector: Float32Array,
    topK: number,
  ): Array<{ id: number; score: number }> {
    const scored: Array<{ id: number; score: number }> = [];
    for (let i = 0; i < state.ids.length; i += 1) {
      const score = cosineSimilarity(queryVector, state.vectors[i]);
      if (score <= 0) {
        continue;
      }
      scored.push({ id: state.ids[i], score });
    }
    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, Math.max(1, topK));
  }

  private async processQueue(): Promise<void> {
    if (this.queueRunning) {
      return;
    }
    this.queueRunning = true;
    try {
      while (this.queue.length > 0) {
        const task = this.queue.shift();
        if (!task) {
          continue;
        }
        const [raw] = await this.embedding.embed([task.text]);
        const vector = normalize(raw ?? new Float32Array());
        if (vector.length === 0) {
          continue;
        }
        this.upsert(task.kind, task.id, vector);
      }
    } finally {
      this.queueRunning = false;
    }
  }

  private upsert(kind: VectorKind, id: number, vector: Float32Array): void {
    const table = kind === "chunk" ? "chunk_vectors" : "fact_vectors";
    const idField = kind === "chunk" ? "chunk_id" : "fact_id";
    this.db
      .query(
        `INSERT INTO ${table}(${idField}, model, dim, vector) VALUES(?1, ?2, ?3, ?4)
         ON CONFLICT(${idField}) DO UPDATE SET model = excluded.model, dim = excluded.dim, vector = excluded.vector`,
      )
      .run(id, this.model, vector.length, float32ToBlob(vector));
    const state = kind === "chunk" ? this.chunkState : this.factState;
    if (!state.loaded) {
      return;
    }
    const idx = state.ids.indexOf(id);
    if (idx >= 0) {
      state.vectors[idx] = vector;
    } else {
      state.ids.push(id);
      state.vectors.push(vector);
    }
  }
}

class DisabledVectorStore implements VectorStore {
  readonly enabled = false;
  readonly model = "disabled";
  enqueueChunk(): void {}
  enqueueFact(): void {}
  async searchChunks(): Promise<Array<{ id: number; score: number }>> {
    return [];
  }
  async searchFacts(): Promise<Array<{ id: number; score: number }>> {
    return [];
  }
  async reindexAll(): Promise<void> {}
}

export function createVectorStore(
  db: Database,
  embedding: EmbeddingPort | null,
): VectorStore {
  if (!embedding) {
    return new DisabledVectorStore();
  }
  return new SqliteVectorStore(db, embedding);
}
