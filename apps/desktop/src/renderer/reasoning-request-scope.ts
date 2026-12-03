export interface ReasoningScopeToken {
  identity: string;
  lifetime: number;
  generation?: number;
}

/** Owns this mounted task/detail lifetime; reading never authorizes a command retry. */
export class ReasoningRequestScope {
  private lifetime = 0;
  private generation = 0;
  private alive = true;
  constructor(private identity: string) {}
  setIdentity(identity: string): void {
    if (this.identity === identity) return;
    this.identity = identity;
    this.lifetime++;
    this.generation++;
  }
  activate(): void {
    this.alive = true;
    this.lifetime++;
    this.generation++;
  }
  dispose(): void {
    this.alive = false;
    this.lifetime++;
    this.generation++;
  }
  capture(): ReasoningScopeToken {
    return { identity: this.identity, lifetime: this.lifetime };
  }
  beginRead(): ReasoningScopeToken {
    return { ...this.capture(), generation: ++this.generation };
  }
  current(token: ReasoningScopeToken): boolean {
    return (
      this.alive &&
      token.identity === this.identity &&
      token.lifetime === this.lifetime &&
      (token.generation === undefined || token.generation === this.generation)
    );
  }
}
