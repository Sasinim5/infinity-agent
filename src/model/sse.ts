/** Minimal SSE stream iterator shared by the ChatGPT/Gemini adapters. */
export interface SSEEvent {
  event: string | null;
  data: string;
}

function findBoundary(buffer: string): { index: number; width: number } | null {
  const lf = buffer.indexOf("\n\n");
  const crlf = buffer.indexOf("\r\n\r\n");
  if (lf < 0 && crlf < 0) {
    return null;
  }
  if (lf >= 0 && (crlf < 0 || lf < crlf)) {
    return { index: lf, width: 2 };
  }
  return { index: crlf, width: 4 };
}

function parseBlock(raw: string): SSEEvent | null {
  let event: string | null = null;
  const dataLines: string[] = [];
  for (const line of raw.split(/\r?\n/)) {
    if (line.startsWith("event:")) {
      event = line.slice(6).trim();
    } else if (line.startsWith("data:")) {
      // SSE spec: strip at most ONE optional space after "data:".
      const value = line.slice(5);
      dataLines.push(value.startsWith(" ") ? value.slice(1) : value);
    }
  }
  if (dataLines.length === 0) {
    return null;
  }
  return { event, data: dataLines.join("\n") };
}

export async function* iterateSSE(body: ReadableStream<Uint8Array>): AsyncIterable<SSEEvent> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      buffer += decoder.decode(value, { stream: true });
      let boundary = findBoundary(buffer);
      while (boundary) {
        const raw = buffer.slice(0, boundary.index);
        buffer = buffer.slice(boundary.index + boundary.width);
        const parsed = parseBlock(raw);
        if (parsed) {
          yield parsed;
        }
        boundary = findBoundary(buffer);
      }
    }
    buffer += decoder.decode();
    const tail = parseBlock(buffer);
    if (tail) {
      yield tail;
    }
  } finally {
    reader.releaseLock();
  }
}

export function truncateForError(value: string, max = 500): string {
  return value.length <= max ? value : `${value.slice(0, max)}...`;
}
