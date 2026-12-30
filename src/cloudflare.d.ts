type IrreversibleCommitGuard = 'warn' | 'enforce';

interface ScheduledController {
  readonly scheduledTime: number;
  readonly cron: string;
}

declare module 'cloudflare:workers' {
  export class DurableObject<Env> {
    constructor(ctx: object, env: Env);
  }
}
