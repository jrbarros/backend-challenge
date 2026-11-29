import { Body, Controller, Inject, Post, Res } from '@nestjs/common';
import type { Response } from 'express';
import { SERVICES, type Services } from '../../../bootstrap/services';
import { runWithCorrelation } from '../../../shared/logger';
import type { CreatedWallet } from '../application/create-wallet';
import { parseCreateWallet } from './wallet.schemas';

@Controller('wallets')
export class WalletController {
  constructor(@Inject(SERVICES) private readonly s: Services) {}

  // 201 with the wallet; 409 WALLET_ALREADY_EXISTS for the same player and currency; 400 for a body that is not the contract.
  @Post()
  create(@Body() body: unknown, @Res({ passthrough: true }) res: Response): Promise<CreatedWallet> {
    const command = parseCreateWallet(body);
    const correlationId = res.locals.correlationId as string;
    return runWithCorrelation(correlationId, () => this.s.createWallet.execute(command, { correlationId }));
  }
}
