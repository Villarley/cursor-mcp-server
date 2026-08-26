export async function fetchJson<T>(url: string): Promise<T> {
  const response = await fetch(url);

  if (!response.ok) {
    const body = await response.text();
    const trimmed = body.trim();
    const bodyPart =
      trimmed.length === 0
        ? "empty response body"
        : trimmed.length > 500
          ? `${trimmed.slice(0, 500)}…`
          : trimmed;

    throw new Error(
      `HTTP ${response.status} ${response.statusText || "Unknown"} for ${url}: ${bodyPart}`,
    );
  }

  return response.json() as Promise<T>;
}
