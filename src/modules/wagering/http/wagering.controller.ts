import {
  Body,
  Controller,
  Get,
  Headers,
  Inject,
  Param,
  Post,
  Res,
} from "@nestjs/common";
import type { Response } from "express";
import { SERVICES, type Services } from "../../../bootstrap/services";
import { AppError } from "../../../shared/errors";
import { parseOrThrow, text } from "../../../shared/http/edge";
import { runWithCorrelation } from "../../../shared/logger";
import { parseUuidParam } from "../../wallet/http/wallet.schemas";
import type { TransactionView } from "../application/transaction-queries";
import type { SubmitResult } from "../application/process-wager-transaction";
import { parseSubmit } from "./wagering.schemas";

// The one place that knows the status codes of a result: PROCESSED is 201 and its replay 200, a rejection is 422 and so is its replay, a
// transaction that waits for its reference is 202 and so is its replay. The errors (400, 409, 422 WALLET_NOT_FOUND, 503, 500) are the filter's.
export function statusOf(result: SubmitResult): number {
  if (result.status === "PROCESSED") return result.idempotentReplay ? 200 : 201;
  if (result.status === "REJECTED") return 422;
  return 202;
}

@Controller("wagering")
export class WageringController {
  constructor(@Inject(SERVICES) private readonly s: Services) {}

  @Post("transactions")
  async submit(
    @Body() body: unknown,
    @Headers("idempotency-key") key: string | undefined,
    @Res() res: Response,
  ): Promise<void> {
    const command = parseSubmit(body, key);
    const correlationId = res.locals.correlationId as string;
    const result = await runWithCorrelation(correlationId, () =>
      this.s.processWager.execute(command, {
        correlationId,
        source: { type: "HTTP" },
      }),
    );
    res.status(statusOf(result)).json(result);
  }

  @Get("transactions/:id")
  async get(@Param("id") id: string): Promise<TransactionView> {
    const found = await this.s.transactionQueries.byId(parseUuidParam(id));
    if (!found) throw new AppError("TRANSACTION_NOT_FOUND");
    return found;
  }
}

// What the provider calls the transaction: its own id, under its own name.
@Controller("providers")
export class ProviderTransactionsController {
  constructor(@Inject(SERVICES) private readonly s: Services) {}

  @Get(":providerId/wagering/transactions/:externalTransactionId")
  async get(
    @Param("providerId") providerId: string,
    @Param("externalTransactionId") externalTransactionId: string,
  ): Promise<TransactionView> {
    const found = await this.s.transactionQueries.byProvider(
      parseOrThrow(text(64), providerId),
      parseOrThrow(text(128), externalTransactionId),
    );
    if (!found) throw new AppError("TRANSACTION_NOT_FOUND");
    return found;
  }
}
