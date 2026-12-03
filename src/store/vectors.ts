export function float32ToBlob(value: Float32Array): Uint8Array {
  return new Uint8Array(value.buffer.slice(0));
}

export function blobToFloat32(value: Uint8Array | null): Float32Array | null {
  if (!value) {
    return null;
  }
  const bytes = value.byteLength;
  if (bytes % 4 !== 0) {
    return null;
  }
  const copy = new Uint8Array(value);
  return new Float32Array(copy.buffer);
}

export function cosineSimilarity(a: Float32Array, b: Float32Array): number {
  if (a.length === 0 || b.length === 0 || a.length !== b.length) {
    return 0;
  }
  let dot = 0;
  let aNorm = 0;
  let bNorm = 0;
  for (let i = 0; i < a.length; i += 1) {
    dot += a[i] * b[i];
    aNorm += a[i] * a[i];
    bNorm += b[i] * b[i];
  }
  if (aNorm <= 0 || bNorm <= 0) {
    return 0;
  }
  return dot / (Math.sqrt(aNorm) * Math.sqrt(bNorm));
}
