// The cursor of the ledger: opaque to the client, and exact for us. It is the base64url of the canonical JSON `{"v":<wallet version>,"w":"<wallet id>"}`
// and nothing else is accepted: another spelling of the same JSON, an extra key, another wallet's cursor, a version below 1 are all refused,
// so that a cursor is something the service made and not something a client composed.
import { AppError } from "./errors";

const BASE64URL = /^[A-Za-z0-9_-]+$/;

export function encodeCursor(walletId: string, walletVersion: number): string {
  return Buffer.from(
    JSON.stringify({ v: walletVersion, w: walletId }),
  ).toString("base64url");
}

export function decodeCursor(cursor: string, walletId: string): number {
  const invalid = () => new AppError("INVALID_CURSOR");
  if (!BASE64URL.test(cursor)) throw invalid();
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
  } catch {
    throw invalid();
  }
  const p = parsed as { v?: unknown; w?: unknown } | null;
  if (
    typeof p !== "object" ||
    p === null ||
    typeof p.v !== "number" ||
    !Number.isInteger(p.v) ||
    p.v < 1 ||
    p.w !== walletId
  )
    throw invalid();
  if (encodeCursor(walletId, p.v) !== cursor) throw invalid(); // only the canonical encoding of what it says
  return p.v;
}
