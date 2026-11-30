import { Controller, Get, Inject, Res } from "@nestjs/common";
import type { Response } from "express";
import { SERVICES, type Services } from "../../bootstrap/services";

@Controller("metrics")
export class MetricsController {
  constructor(@Inject(SERVICES) private readonly s: Services) {}

  // Always served, whatever the roles of the instance: a publisher-only instance has metrics to be scraped too.
  @Get()
  async scrape(@Res() res: Response): Promise<void> {
    res
      .type(this.s.metrics.registry.contentType)
      .send(await this.s.metrics.render());
  }
}
