function parseRetryAfterMs(value: string | null): number | null {
  if (!value) {
    return null;
  }
  const seconds = Number.parseFloat(value);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.floor(seconds * 1000);
  }
  const at = Date.parse(value);
  if (!Number.isFinite(at)) {
    return null;
  }
  return Math.max(0, at - Date.now());
}

function isRetriableStatus(status: number): boolean {
  return status === 429 || (status >= 500 && status <= 599);
}

export async function fetchWithRetry(
  createRequest: () => Promise<Response>,
  maxRetries = 3,
): Promise<Response> {
  let attempt = 0;
  while (true) {
    const response = await createRequest();
    if (!isRetriableStatus(response.status) || attempt >= maxRetries) {
      return response;
    }
    attempt += 1;
    const retryAfter = parseRetryAfterMs(response.headers.get("retry-after"));
    const baseDelay = 500 * 2 ** (attempt - 1);
    const delay = Math.min(8000, Math.max(baseDelay, retryAfter ?? 0));
    if (delay > 0) {
      await new Promise<void>((resolve) => setTimeout(resolve, delay));
    }
  }
}
