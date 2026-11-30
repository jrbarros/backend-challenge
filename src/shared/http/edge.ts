// The border of the service: the shapes of what comes in, and how a wrong one becomes an AppError. A schema is closed (an unknown field is an
// error, not something to ignore), ids are lowercase UUIDs, text has a length and no control character (the NUL byte first of all: Postgres
// refuses it with an error that would look like an outage). The detail of an error names the fields and never repeats a value.
import { z } from "zod";
import { Money } from "../domain/money";
import { AppError, type ErrorCode } from "../errors";

export const UUID_LOWER =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const uuidLower = z.string().regex(UUID_LOWER, "a lowercase uuid");
export const text = (max: number) =>
  z
    .string()
    .min(1)
    .max(max)
    .regex(/^\P{Cc}+$/u, "no control characters");

// The money of the contract: the strict string format of Money.from, nothing normalised.
export const moneySchema = z
  .strictObject({ amount: z.string(), currency: z.string() })
  .transform((value, ctx) => {
    try {
      return Money.from(value);
    } catch (error) {
      ctx.issues.push({
        code: "custom",
        message: error instanceof Error ? error.message : "invalid money",
        input: value,
      });
      return z.NEVER;
    }
  });

function fromIssues(error: z.ZodError): AppError {
  const root = error.issues[0]?.path[0];
  const code: ErrorCode =
    root === "money" || root === "initialBalance"
      ? "INVALID_MONEY"
      : root === "kind"
        ? "INVALID_KIND"
        : "INVALID_PAYLOAD";
  const detail = error.issues
    .slice(0, 5)
    .map((issue) => `${issue.path.join(".") || "(body)"}: ${issue.message}`)
    .join("; ");
  return new AppError(code, { detail });
}

export function parseOrThrow<S extends z.ZodType>(
  schema: S,
  data: unknown,
): z.output<S> {
  const result = schema.safeParse(data);
  if (result.success) return result.data;
  throw fromIssues(result.error);
}
