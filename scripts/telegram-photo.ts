const maxBytes = 10_000_000;

export async function downloadPhoto(source: Response, articleUrl: string, explicitUrl: string | undefined, extraHosts: string[]): Promise<Blob | undefined> {
  try {
    let image = explicitUrl;
    if (image) await source.body?.cancel();
    else {
      await new HTMLRewriter()
        .on('meta[property="og:image"]', {
          element(element) {
            image ??= element.getAttribute("content") ?? undefined;
          },
        })
        .transform(source)
        .arrayBuffer();
    }
    if (!image) return;
    const url = new URL(image, articleUrl);
    if (url.protocol !== "https:" || url.port || url.username || url.password) return;
    if (url.hostname !== new URL(articleUrl).hostname && !extraHosts.includes(url.hostname)) return;
    const response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(15000) });
    const type = response.headers.get("content-type")?.split(";")[0];
    if (!response.ok || !response.body || (type !== "image/jpeg" && type !== "image/png") || Number(response.headers.get("content-length")) > maxBytes) {
      await response.body?.cancel();
      return;
    }
    const reader = response.body.getReader();
    const chunks: BlobPart[] = [];
    let size = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel();
        return;
      }
      chunks.push(new Uint8Array(value));
    }
    if (size) return new Blob(chunks, { type });
  } catch {
    return;
  }
}
