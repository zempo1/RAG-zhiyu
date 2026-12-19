import { PDFDataRangeTransport } from "pdfjs-dist";

export class PdfTransportError extends Error {
  status?: number;
  constructor(message: string, status?: number) {
    super(message);
    this.name = "PdfTransportError";
    this.status = status;
  }
}

type PdfFetcher = (input: string, init?: RequestInit) => Promise<Response>;

class AuthenticatedPdfTransport extends PDFDataRangeTransport {
  private controller = new AbortController();
  private failed = false;
  private readonly url: string;
  private readonly fetcher: PdfFetcher;
  private readonly onError: (cause: unknown) => void;

  constructor(
    url: string,
    length: number,
    initialData: Uint8Array,
    signal: AbortSignal,
    fetcher: PdfFetcher,
    onError: (cause: unknown) => void,
  ) {
    super(length, initialData, true);
    this.url = url;
    this.fetcher = fetcher;
    this.onError = onError;
    if (signal.aborted) this.controller.abort();
    else signal.addEventListener("abort", () => this.controller.abort(), { once: true });
  }

  requestDataRange(begin: number, end: number): void {
    if (this.controller.signal.aborted || this.failed) return;
    void this.loadRange(begin, end);
  }

  abort(): void {
    this.controller.abort();
  }

  private report(cause: unknown) {
    if (this.failed || this.controller.signal.aborted) return;
    this.failed = true;
    this.controller.abort();
    this.onError(cause);
  }

  private async loadRange(begin: number, end: number) {
    try {
      const response = await this.fetcher(this.url, {
        headers: { Range: `bytes=${begin}-${end - 1}` },
        signal: this.controller.signal,
      });
      if (!response.ok) throw new PdfTransportError("PDF range request failed", response.status);
      let bytes = new Uint8Array(await response.arrayBuffer());
      if (response.status === 200) bytes = bytes.slice(begin, end);
      if (this.controller.signal.aborted || this.failed) return;
      this.onDataRange(begin, bytes);
    } catch (cause) {
      if (cause instanceof DOMException && cause.name === "AbortError") return;
      this.report(cause);
    }
  }
}

/**
 * Loads the first chunk with the shared authenticated fetch and serves later PDF.js
 * range reads through it too, so every Range request gets the same refresh-and-retry rule.
 */
export async function createAuthenticatedPdfTransport(
  url: string,
  options: { signal: AbortSignal; fetcher: PdfFetcher; onError: (cause: unknown) => void },
): Promise<PDFDataRangeTransport> {
  let response: Response;
  try {
    response = await options.fetcher(url, {
      headers: { Range: "bytes=0-65535" },
      signal: options.signal,
    });
  } catch (cause) {
    throw cause;
  }
  if (!response.ok) throw new PdfTransportError("PDF initial request failed", response.status);
  const initialData = new Uint8Array(await response.arrayBuffer());
  let length = initialData.byteLength;
  if (response.status === 206) {
    const match = /^bytes \d+-\d+\/(\d+)$/.exec(response.headers.get("Content-Range") || "");
    if (!match || !Number.isSafeInteger(Number(match[1])))
      throw new PdfTransportError("PDF response has an invalid Content-Range");
    length = Number(match[1]);
  } else if (response.status !== 200) {
    throw new PdfTransportError("PDF initial request failed", response.status);
  }
  if (length <= 0 || initialData.byteLength === 0)
    throw new PdfTransportError("PDF original is empty");
  return new AuthenticatedPdfTransport(
    url,
    length,
    initialData,
    options.signal,
    options.fetcher,
    options.onError,
  );
}
