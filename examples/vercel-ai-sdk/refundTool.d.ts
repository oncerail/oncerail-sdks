import type { OnceRail } from "../../packages/oncerail-js/dist/index.js";

export { OnceRail, OnceRailError } from "../../packages/oncerail-js/dist/index.js";
export { OnceRail as OnceRailClient } from "../../packages/oncerail-js/dist/index.js";

export type RefundResult =
  | { status: "executed"; executed: true; via: "proceed" | "approval"; actionId: string; payloadHash: string; providerReceiptId: string; rollbackToken: string | null }
  | { status: "duplicate" | "rejected"; executed: false; actionId: string; payloadHash?: string; idempotencyKey?: string; actionStatus?: string; providerReceiptId: string | null; resumeRequired?: boolean }
  | { status: "awaiting_approval"; executed: false; actionId: string; payloadHash?: string; idempotencyKey?: string; approvalId?: string; approvalUrl: string; expiresAt?: string; reason?: string }
  | { status: "denied"; executed: false; actionId: string; payloadHash?: string; idempotencyKey?: string; reason: string }
  | { status: "claim_conflict"; executed: false; actionId: string; payloadHash?: string; actionStatus?: string; providerReceiptId?: string | null; reason: string };

export interface RefundInput {
  chargeId: string;
  amount: number;
  currency?: string;
}

export type RefundFn = (input: { chargeId: string; amount: number; currency: string; idempotencyKey: string }) =>
  Promise<string | { id: string }> | string | { id: string };

export interface RefundGuardOptions {
  client?: OnceRail;
  refund: RefundFn;
  agentId?: string;
}

export interface RefundGuard {
  client: OnceRail;
  issueStripeRefund(input: RefundInput): Promise<RefundResult>;
  resumeAfterApproval(actionId: string, input: RefundInput): Promise<RefundResult>;
}

/** Shape accepted by the Vercel AI SDK `tool()`. `guard` is extra and ignored by `tool()`. */
export interface RefundToolDefinition {
  description: string;
  parameters?: unknown;
  inputSchema?: unknown;
  execute: (input: RefundInput, options?: unknown) => Promise<RefundResult>;
  guard: RefundGuard;
}

export declare const TOOL_NAME: "issueStripeRefund";
export declare const TOOL_DESCRIPTION: string;
export declare const TOOL_PARAMETERS: {
  type: "object";
  properties: Record<string, { type: string; description: string }>;
  required: string[];
  additionalProperties: false;
};
export declare function idempotencyKeyFor(chargeId: string): string;
export declare function createRefundGuard(options: RefundGuardOptions): RefundGuard;
export declare function createRefundTool(
  options: RefundGuardOptions & { parameters?: unknown; inputSchema?: unknown },
): RefundToolDefinition;
