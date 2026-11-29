import { Body, Controller, Headers, Inject, Post, Res } from '@nestjs/common';
import type { Response } from 'express';
import { SERVICES, type Services } from '../../../bootstrap/services';
import { runWithCorrelation } from '../../../shared/logger';
import type { SubmitResult } from '../application/process-wager-transaction';
import { parseSubmit } from './wagering.schemas';

// The one place that knows the status codes of a result: PROCESSED is 201 and its replay 200, a rejection is 422 and so is its replay, a
// transaction that waits for its reference is 202 and so is its replay. The errors (400, 409, 422 WALLET_NOT_FOUND, 503, 500) are the filter's.
export function statusOf(result: SubmitResult): number {
  if (result.status === 'PROCESSED') return result.idempotentReplay ? 200 : 201;
  if (result.status === 'REJECTED') return 422;
  return 202;
}

@Controller('wagering')
export class WageringController {
  constructor(@Inject(SERVICES) private readonly s: Services) {}

  @Post('transactions')
  async submit(@Body() body: unknown, @Headers('idempotency-key') key: string | undefined, @Res() res: Response): Promise<void> {
    const command = parseSubmit(body, key);
    const correlationId = res.locals.correlationId as string;
    const result = await runWithCorrelation(correlationId, () => this.s.processWager.execute(command, { correlationId, source: { type: 'HTTP' } }));
    res.status(statusOf(result)).json(result);
  }
}
