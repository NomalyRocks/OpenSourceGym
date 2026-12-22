import { toNodeHandler } from "better-auth/node";
import type { RequestHandler, Response } from "express";
import { sendApiError } from "../core/apiError.js";

const AUTH_BODY_LIMIT = 64 * 1024;

function rejectLargeBody(res: Response): void {
  res.setHeader("Connection", "close");
  sendApiError(
    res,
    413,
    "AUTH_BODY_TOO_LARGE",
    "Authentication requests must be at most 64 KiB.",
  );
}

export function boundedAuthHandler(
  handler: (request: Request) => Promise<globalThis.Response>,
): RequestHandler {
  return async (req, res) => {
    if (Number(req.headers["content-length"]) > AUTH_BODY_LIMIT) {
      rejectLargeBody(res);
      return;
    }

    // Read the original bytes with a fixed memory bound, then replay them to
    // BetterAuth. Keeping the socket open on iterator return lets us send 413.
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req.iterator({
      destroyOnReturn: false,
    }) as AsyncIterable<Buffer>) {
      size += chunk.length;
      if (size > AUTH_BODY_LIMIT) {
        rejectLargeBody(res);
        return;
      }
      chunks.push(chunk);
    }

    return toNodeHandler((request) => {
      if (
        !size ||
        !req.headers["content-type"] ||
        request.method === "GET" ||
        request.method === "HEAD"
      ) {
        return handler(request);
      }
      return handler(
        new Request(request, { body: Buffer.concat(chunks, size) }),
      );
    })(req, res);
  };
}
