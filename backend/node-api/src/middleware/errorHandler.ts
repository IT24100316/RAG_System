import type { NextFunction, Request, Response } from "express";
import multer from "multer";

export class AppError extends Error {
  public readonly statusCode: number;
  public readonly headers?: Record<string, string>;

  constructor(
    message: string,
    statusCode = 500,
    headers?: Record<string, string>
  ) {
    super(message);
    this.name = "AppError";
    this.statusCode = statusCode;
    this.headers = headers;
  }
}

export function notFoundHandler(_req: Request, res: Response): void {
  res.status(404).json({
    detail: "Route not found.",
    status_code: 404,
  });
}

export function errorHandler(
  err: unknown,
  _req: Request,
  res: Response,
  _next: NextFunction
): void {
  if (err instanceof AppError) {
    if (err.headers) {
      for (const [headerName, headerValue] of Object.entries(err.headers)) {
        res.setHeader(headerName, headerValue);
      }
    }
    res.status(err.statusCode).json({
      detail: err.message,
      status_code: err.statusCode,
    });
    return;
  }

  if (err instanceof multer.MulterError) {
    if (err.code === "LIMIT_FILE_SIZE") {
      res.status(413).json({
        detail: "File exceeds maximum allowed size of 20 MB.",
        status_code: 413,
      });
      return;
    }
    if (err.code === "LIMIT_UNEXPECTED_FILE") {
      res.status(422).json({
        detail: "Unexpected upload field. Expected multipart field 'file'.",
        status_code: 422,
      });
      return;
    }
    res.status(400).json({
      detail: "Invalid multipart file upload.",
      status_code: 400,
    });
    return;
  }

  if (
    err instanceof SyntaxError &&
    (err as unknown as { status?: unknown }).status === 400
  ) {
    res.status(400).json({
      detail: "Malformed JSON request body.",
      status_code: 400,
    });
    return;
  }

  console.error("Unhandled Express error:", err instanceof Error ? err.name : "UnknownError");
  res.status(500).json({
    detail: "An internal server error occurred.",
    status_code: 500,
  });
}
