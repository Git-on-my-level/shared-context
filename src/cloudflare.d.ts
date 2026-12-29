declare module 'cloudflare:workers' {
  export class DurableObject<Env> {
    constructor(ctx: object, env: Env);
  }
}
