import { Controller, Get, Inject, Res } from "@nestjs/common";
import type { Response } from "express";
import { SERVICES, type Services } from "../../bootstrap/services";

@Controller("health")
export class HealthController {
  constructor(@Inject(SERVICES) private readonly s: Services) {}

  // The process is alive and says who it is: the cluster of the tests uses the id and the pid to be sure it is talking to its own child.
  @Get("live")
  live(): { status: "ok"; instanceId: string; pid: number } {
    return {
      status: "ok",
      instanceId: this.s.config.instanceId,
      pid: process.pid,
    };
  }

  @Get("ready")
  async ready(@Res() res: Response): Promise<void> {
    const report = await this.s.health.ready();
    res.status(report.ok ? 200 : 503).json(report.body);
  }
}
