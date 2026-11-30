import {
  Body,
  Controller,
  Get,
  HttpCode,
  Inject,
  Param,
  Post,
  Query,
  Res,
} from "@nestjs/common";
import type { Response } from "express";
import { SERVICES, type Services } from "../../../bootstrap/services";
import { decodeCursor, encodeCursor } from "../../../shared/cursor";
import { AppError } from "../../../shared/errors";
import { runWithCorrelation } from "../../../shared/logger";
import type { ReconciliationResult } from "../application/reconcile-wallet";
import type { LedgerItem, WalletView } from "../application/wallet-queries";
import type { CreatedWallet } from "../application/create-wallet";
import {
  parseCreateWallet,
  parseCursorParam,
  parseLimit,
  parseUuidParam,
} from "./wallet.schemas";

@Controller("wallets")
export class WalletController {
  constructor(@Inject(SERVICES) private readonly s: Services) {}

  // 201 with the wallet; 409 WALLET_ALREADY_EXISTS for the same player and currency; 400 for a body that is not the contract.
  @Post()
  create(
    @Body() body: unknown,
    @Res({ passthrough: true }) res: Response,
  ): Promise<CreatedWallet> {
    const command = parseCreateWallet(body);
    const correlationId = res.locals.correlationId as string;
    return runWithCorrelation(correlationId, () =>
      this.s.createWallet.execute(command, { correlationId }),
    );
  }

  @Get(":id")
  async get(@Param("id") id: string): Promise<WalletView> {
    const wallet = await this.s.walletQueries.wallet(parseUuidParam(id));
    if (!wallet) throw new AppError("WALLET_NOT_FOUND", { status: 404 }); // the same code as on a submission, which is a 422 there
    return wallet;
  }

  // Newest first, `limit` entries from `cursor`; `nextCursor` is there when there is more.
  @Get(":id/ledger")
  async ledger(
    @Param("id") id: string,
    @Query("cursor") cursor: unknown,
    @Query("limit") limit: unknown,
  ): Promise<{ items: LedgerItem[]; nextCursor?: string }> {
    const walletId = parseUuidParam(id);
    const rawCursor = parseCursorParam(cursor);
    const page = await this.s.walletQueries.ledger(walletId, {
      limit: parseLimit(limit),
      beforeVersion:
        rawCursor === undefined ? undefined : decodeCursor(rawCursor, walletId),
    });
    if (!page) throw new AppError("WALLET_NOT_FOUND", { status: 404 });
    return {
      items: page.items,
      ...(page.nextBeforeVersion === undefined
        ? {}
        : { nextCursor: encodeCursor(walletId, page.nextBeforeVersion) }),
    };
  }

  // A POST because it is work the server does on request, not a resource; it writes nothing. 200 with the verdict, also when the wallet does not add up.
  @Post(":id/reconciliation")
  @HttpCode(200)
  async reconcile(
    @Param("id") id: string,
    @Res({ passthrough: true }) res: Response,
  ): Promise<ReconciliationResult> {
    const walletId = parseUuidParam(id);
    const result = await runWithCorrelation(
      res.locals.correlationId as string,
      () => this.s.reconcile.execute(walletId),
    );
    if (!result) throw new AppError("WALLET_NOT_FOUND", { status: 404 });
    return result;
  }
}
