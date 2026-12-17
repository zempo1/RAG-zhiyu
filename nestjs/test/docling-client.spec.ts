import { ConfigService } from "@nestjs/config";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { DoclingClient, type DoclingProgress, type DoclingParseResult } from "../src/modules/documents/parsers/docling.client";

const validResult: DoclingParseResult = {
  manifest: "manifest",
  parserVersion: "docling-standard-v1",
  pages: [{ page: 1, width: 100, height: 200 }],
  document: { body: { children: [] } },
};

const line = (value: unknown) => JSON.stringify(value) + "\n";

async function startServer(
  handler: (req: IncomingMessage, res: ServerResponse, body: Buffer) => void | Promise<void>,
) {
  let seen = { method: "", url: "", body: Buffer.alloc(0) };
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = Buffer.concat(chunks);
    seen = { method: req.method || "", url: req.url || "", body };
    try {
      await handler(req, res, body);
    } catch (error) {
      res.destroy(error as Error);
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("test server has no port");
  return {
    url: `http://127.0.0.1:${address.port}`,
    seen: () => seen,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function clientFor(url: string) {
  return new DoclingClient(new ConfigService({ DOCLING_URL: url, DOCLING_TIMEOUT_MS: 5000 }));
}

describe("DoclingClient streaming parse", () => {
  it("delivers progress split at arbitrary byte boundaries and returns the final result", async () => {
    const payload = Buffer.from(
      line({ type: "progress", stage: "waiting", completedPages: 0, totalPages: null }) +
        line({ type: "progress", stage: "parsing", completedPages: 1, totalPages: 2 }) +
        line({ type: "result", result: validResult }),
    );
    const server = await startServer(async (_req, res) => {
      res.writeHead(200, { "Content-Type": "application/x-ndjson", Connection: "close" });
      for (let offset = 0; offset < payload.length; offset += 7) {
        res.write(payload.subarray(offset, offset + 7));
        await new Promise((resolve) => setImmediate(resolve));
      }
      res.end();
    });
    try {
      const progress: DoclingProgress[] = [];
      const result = await clientFor(server.url).parse(
        Buffer.from("%PDF-1.4"),
        "sample.pdf",
        {},
        undefined,
        (event) => {
          progress.push(event);
        },
      );
      expect(result).toEqual(validResult);
      expect(progress).toEqual([
        { stage: "waiting", completedPages: 0, totalPages: null },
        { stage: "parsing", completedPages: 1, totalPages: 2 },
      ]);
      expect(server.seen().method).toBe("POST");
      expect(server.seen().url).toBe("/v1/parse/stream");
      expect(server.seen().body.toString("utf8")).toContain('name="file"');
      expect(server.seen().body.toString("utf8")).toContain('filename="sample.pdf"');
    } finally {
      await server.close();
    }
  });

  it("turns an error event into a parse failure", async () => {
    const server = await startServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/x-ndjson", Connection: "close" });
      res.end(
        line({ type: "progress", stage: "initializing", completedPages: 0, totalPages: null }) +
          line({ type: "error", status: 500, detail: "Docling 解析失败: 模型加载失败" }),
      );
    });
    try {
      await expect(
        clientFor(server.url).parse(Buffer.from("%PDF-1.4"), "sample.pdf"),
      ).rejects.toThrow("模型加载失败");
    } finally {
      await server.close();
    }
  });

  it("rejects a stream that ends before a result event", async () => {
    const server = await startServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/x-ndjson", Connection: "close" });
      res.end(line({ type: "progress", stage: "parsing", completedPages: 1, totalPages: 2 }));
    });
    try {
      await expect(
        clientFor(server.url).parse(Buffer.from("%PDF-1.4"), "sample.pdf"),
      ).rejects.toThrow("Docling 响应流意外结束");
    } finally {
      await server.close();
    }
  });

  it("keeps HTTP failures as explicit Docling errors", async () => {
    const server = await startServer((_req, res) => {
      res.writeHead(503, { "Content-Type": "text/plain", Connection: "close" });
      res.end("busy");
    });
    try {
      await expect(
        clientFor(server.url).parse(Buffer.from("%PDF-1.4"), "sample.pdf"),
      ).rejects.toThrow("Docling 解析失败 HTTP 503");
    } finally {
      await server.close();
    }
  });

  it("rejects malformed progress lines instead of silently losing events", async () => {
    const server = await startServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/x-ndjson", Connection: "close" });
      res.end("{not-json}\n" + line({ type: "result", result: validResult }));
    });
    try {
      await expect(
        clientFor(server.url).parse(Buffer.from("%PDF-1.4"), "sample.pdf"),
      ).rejects.toThrow("Docling 响应格式错误");
    } finally {
      await server.close();
    }
  });

  it("propagates a progress callback failure unchanged so cancellation keeps its type", async () => {
    class Superseded extends Error {}
    const cancellation = new Superseded("document superseded");
    const server = await startServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/x-ndjson", Connection: "close" });
      res.end(
        line({ type: "progress", stage: "parsing", completedPages: 1, totalPages: 2 }) +
          line({ type: "result", result: validResult }),
      );
    });
    try {
      let caught: unknown;
      try {
        await clientFor(server.url).parse(
          Buffer.from("%PDF-1.4"),
          "sample.pdf",
          {},
          undefined,
          () => {
            throw cancellation;
          },
        );
      } catch (error) {
        caught = error;
      }
      expect(caught).toBe(cancellation);
      expect(caught).toBeInstanceOf(Superseded);
    } finally {
      await server.close();
    }
  });
});
