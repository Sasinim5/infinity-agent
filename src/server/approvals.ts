import type { ConfirmDecision } from "../tools";
import type { Hub } from "./hub";

export interface PendingApproval {
  approvalId: string;
  sessionId: string;
  turnId: string;
  tool: string;
  args: Record<string, unknown>;
  display: string;
}

interface ApprovalEntry extends PendingApproval {
  resolve: (decision: ConfirmDecision) => void;
}

/**
 * Approval registry (PROTOCOL §3 approval sequencing):
 * - confirm() suspends a Promise; approval.request is broadcast with full args.
 * - first-wins: the first approval.resolve resolves; later ones are rejected
 *   by the caller (WS error envelope).
 * - approval.resolved broadcast is the ONLY retract signal for clients.
 * - Disconnects never resolve; only turn abort / server shutdown resolve "no".
 */
export class ApprovalRegistry {
  private readonly pending = new Map<string, ApprovalEntry>();
  private counter = 0;

  constructor(private readonly hub: Hub) {}

  /** Suspend until a client resolves; broadcasts approval.request. */
  request(input: Omit<PendingApproval, "approvalId">): Promise<ConfirmDecision> {
    const approvalId = `ap_${++this.counter}`;
    return new Promise<ConfirmDecision>((resolve) => {
      this.pending.set(approvalId, { ...input, approvalId, resolve });
      this.hub.broadcast({
        type: "approval.request",
        approvalId,
        sessionId: input.sessionId,
        turnId: input.turnId,
        tool: input.tool,
        args: input.args,
        display: input.display,
      });
    });
  }

  /** First-wins resolve. Returns false for unknown/already-resolved ids. */
  resolve(approvalId: string, decision: ConfirmDecision): boolean {
    const entry = this.pending.get(approvalId);
    if (!entry) {
      return false;
    }
    this.pending.delete(approvalId);
    entry.resolve(decision);
    this.hub.broadcast({ type: "approval.resolved", approvalId, decision });
    return true;
  }

  /** Turn abort: pending approvals of that turn resolve "no". */
  resolveAllForTurn(sessionId: string, turnId: string): void {
    for (const [approvalId, entry] of [...this.pending.entries()]) {
      if (entry.sessionId === sessionId && entry.turnId === turnId) {
        this.pending.delete(approvalId);
        entry.resolve("no");
        this.hub.broadcast({ type: "approval.resolved", approvalId, decision: "no" });
      }
    }
  }

  /** Server shutdown: every pending approval resolves "no". */
  resolveAll(): void {
    for (const [approvalId, entry] of [...this.pending.entries()]) {
      this.pending.delete(approvalId);
      entry.resolve("no");
      this.hub.broadcast({ type: "approval.resolved", approvalId, decision: "no" });
    }
  }

  list(): PendingApproval[] {
    return [...this.pending.values()].map((entry) => ({
      approvalId: entry.approvalId,
      sessionId: entry.sessionId,
      turnId: entry.turnId,
      tool: entry.tool,
      args: entry.args,
      display: entry.display,
    }));
  }
}
