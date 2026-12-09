import type { MemoryService } from "./service";
import { buildFailureSignature, normalizeFailureTarget } from "./failureSignature";

export function recordFailureObservation(input: {
  memoryService: MemoryService;
  topicId: string;
  sessionCwd: string;
  turnRef: string;
  toolName: string;
  lastArgs: string;
  lastError: string;
}): void {
  const parsed = buildFailureSignature({
    toolName: input.toolName,
    argsText: input.lastArgs,
    lastError: input.lastError,
  });
  input.memoryService.recordFailureObservation({
    topicId: input.topicId,
    sessionCwd: input.sessionCwd,
    signature: parsed.signature,
    toolName: parsed.toolName,
    target: parsed.target,
    normalizedError: parsed.normalizedError,
    turnRef: input.turnRef,
  });
}

export function resolveFailureObservationOnSuccess(input: {
  memoryService: MemoryService;
  sessionCwd: string;
  toolName: string;
  argsText: string;
}): void {
  const target = normalizeFailureTarget(input.toolName, input.argsText);
  input.memoryService.resolveFailureObservation({
    sessionCwd: input.sessionCwd,
    toolName: input.toolName,
    target,
    note: `succeeded at ${new Date().toISOString()} (${input.toolName}/${target})`,
  });
}

