import { expect, test } from "bun:test";
import { decodeCursor, encodeCursor } from "./cursor";
import { AppError } from "./errors";

const W = "0192f291-27dd-7d3f-8071-5f8685deef37";
const invalid = (cursor: string, wallet = W) =>
  expect(() => decodeCursor(cursor, wallet)).toThrow(
    expect.objectContaining({ name: "AppError", code: "INVALID_CURSOR" }),
  );
const b64 = (text: string) => Buffer.from(text).toString("base64url");

test("a cursor is opaque base64url of the canonical JSON, and decodes back to the version of the wallet it was made for", () => {
  const cursor = encodeCursor(W, 42);
  expect(cursor).toMatch(/^[A-Za-z0-9_-]+$/);
  expect(Buffer.from(cursor, "base64url").toString()).toBe(
    `{"v":42,"w":"${W}"}`,
  );
  expect(decodeCursor(cursor, W)).toBe(42);
  expect(decodeCursor(encodeCursor(W, 10000), W)).toBe(10000); // 9999 to 10000: the text of the number grows, the order must not break
});

test("what is not exactly the canonical encoding is refused: other spelling, other keys, extra keys, other types", () => {
  invalid("");
  invalid("not base64 !!");
  invalid("%%%");
  invalid(b64("garbage"));
  invalid(b64('{"v":42,"w":"' + W + '"} ')); // a space after: valid JSON, not canonical
  invalid(b64('{"w":"' + W + '","v":42}')); // the keys in another order
  invalid(b64('{"v":42,"w":"' + W + '","x":1}'));
  invalid(b64('{"v":"42","w":"' + W + '"}'));
  invalid(b64('{"v":42.5,"w":"' + W + '"}'));
  invalid(b64('{"v":0,"w":"' + W + '"}'));
  invalid(b64('{"v":-3,"w":"' + W + '"}'));
  invalid(b64("[42]"));
  invalid(b64("null"));
  invalid(`${encodeCursor(W, 42)}=`); // padding is not part of base64url
});

test("a cursor made for another wallet is refused", () => {
  invalid(encodeCursor("0192f291-27dd-7d3f-8071-5f8685deef38", 42));
});

test("the error is an AppError the filter can answer with a 400", () => {
  try {
    decodeCursor("x", W);
    expect.unreachable();
  } catch (error) {
    expect(error).toBeInstanceOf(AppError);
    expect((error as AppError).status).toBe(400);
  }
});
