import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, test } from "vitest";
import * as contentService from "../convex/content/service";
import * as moderationService from "../convex/content/service/moderation";
import * as moderationQueueService from "../convex/content/service/moderationQueue";
import * as moderationTargetsService from "../convex/content/service/moderationTargets";
import {
  getModerationTargetAdapter,
  getModerationTargetStateMachine,
  isModerationTargetVisible,
  MODERATION_TARGET_ADAPTERS,
  MODERATION_TARGET_TYPES,
} from "../convex/content/service/moderationTargets";
import { isModerationVisible } from "../convex/lib/moderationState";

function readSource(relativePath: string): string {
  return readFileSync(path.resolve(relativePath), "utf8");
}

describe("content moderation target boundary", () => {
  test("content service barrel re-exports moderation, queue, and target registry APIs", () => {
    const expectedKeys = [
      ...new Set([
        ...Object.keys(moderationService),
        ...Object.keys(moderationQueueService),
        ...Object.keys(moderationTargetsService),
      ]),
    ].sort();

    expect(Object.keys(contentService).sort()).toEqual(expectedKeys);
    expect(contentService.getModerationTargetAdapter).toBe(
      getModerationTargetAdapter,
    );
    expect(contentService.isModerationTargetVisible).toBe(
      isModerationTargetVisible,
    );
    expect(contentService.enqueueTargetModeration).toBe(
      moderationQueueService.enqueueTargetModeration,
    );
    expect(contentService.eventTypeModerationTexts).toBe(
      moderationTargetsService.eventTypeModerationTexts,
    );
    expect(contentService.validateTextContent).toBe(
      moderationService.validateTextContent,
    );
  });

  test("moderation queue and target registry route all cross-domain target access through domain services", () => {
    const serviceDir = path.resolve("convex/content/service");
    const disallowedTargetAccess =
      /ctx\.db(?:\.system)?\.(?:get|query|insert|patch|replace|delete)\(\s*"(?:eventTypes|catalogResources|catalogMaterials|bookings|commsMessages|fileRecords)"/;
    const queueSource = readFileSync(
      path.join(serviceDir, "moderationQueue.ts"),
      "utf8",
    );
    const targetsSource = readFileSync(
      path.join(serviceDir, "moderationTargets.ts"),
      "utf8",
    );

    expect(queueSource).not.toMatch(disallowedTargetAccess);
    expect(targetsSource).not.toMatch(disallowedTargetAccess);
    expect(queueSource).not.toContain("loadTargetModerationState");
    expect(queueSource).not.toContain("patchTargetModeration");
    expect(queueSource).not.toContain("clearTargetTaskReference");
    expect(queueSource).toContain('from "./moderationTargets"');

    expect(targetsSource).toMatch(/from "\.\.\/\.\.\/events\/service"/);
    expect(targetsSource).toMatch(/from "\.\.\/\.\.\/catalog\/service"/);
    expect(targetsSource).toMatch(/from "\.\.\/\.\.\/bookings\/service"/);
    expect(targetsSource).toMatch(/from "\.\.\/\.\.\/comms\/service"/);
    expect(targetsSource).toMatch(/from "\.\.\/\.\.\/filesGateway\/service"/);
    for (const api of [
      "getEventTypeById",
      "getEventTypeModerationTextsById",
      "applyEventTypeModerationState",
      "clearEventTypeModerationTaskReference",
      "getResourceById",
      "getMaterialById",
      "applyResourceModerationState",
      "applyMaterialModerationState",
      "clearResourceModerationTaskReference",
      "clearMaterialModerationTaskReference",
      "getBookingById",
      "applyBookingModerationState",
      "clearBookingModerationTaskReference",
      "getMessageInternal",
      "applyMessageModerationState",
      "clearMessageModerationTaskReference",
      "getFileRecordById",
      "applyFileModeration",
      "clearFileModerationTaskReference",
    ]) {
      expect(targetsSource).toContain(api);
    }

    for (const pathRead of [
      readSource("convex/content/service/moderationQueue.ts"),
      readSource("convex/content/service/moderationTargets.ts"),
    ]) {
      expect(pathRead).not.toMatch(
        /ctx\.db(?:\.system)?\.(?:get|patch|replace|delete)\(\s*"(?:eventTypes|catalogResources|catalogMaterials|bookings|commsMessages|fileRecords)"/,
      );
      expect(pathRead).not.toMatch(
        /ctx\.db\s*\.query\(\s*"(?:eventTypes|catalogResources|catalogMaterials|bookings|commsMessages|fileRecords)"/,
      );
    }
  });

  test("target registry exposes one adapter/state-machine contract with pooled clean-only visibility", () => {
    expect([...MODERATION_TARGET_TYPES]).toEqual([
      "eventType",
      "catalogResource",
      "catalogMaterial",
      "booking",
      "commsMessage",
      "fileRecord",
    ]);
    expect(Object.keys(MODERATION_TARGET_ADAPTERS).sort()).toEqual(
      [...MODERATION_TARGET_TYPES].sort(),
    );

    for (const targetType of MODERATION_TARGET_TYPES) {
      const adapter = getModerationTargetAdapter(targetType);
      expect(adapter.moderationTargetType).toBe(targetType);
      expect(getModerationTargetStateMachine(targetType)).toBe(adapter);
      expect(MODERATION_TARGET_ADAPTERS[targetType]).toBe(adapter);
      expect(adapter.supportsGenericTextQueue).toBe(
        targetType !== "fileRecord",
      );
      expect(typeof adapter.loadState).toBe("function");
      expect(typeof adapter.gatherTexts).toBe("function");
      expect(typeof adapter.applyState).toBe("function");
      expect(typeof adapter.clearTaskReference).toBe("function");
      expect(typeof adapter.visibilityGate).toBe("function");

      expect(adapter.visibilityGate("clean")).toBe(true);
      expect(isModerationTargetVisible(targetType, "clean")).toBe(true);
      for (const status of [
        undefined,
        "pending",
        "flagged",
        "failed",
        "skipped",
      ]) {
        expect(adapter.visibilityGate(status)).toBe(false);
        expect(isModerationTargetVisible(targetType, status)).toBe(false);
      }
    }

    // Shared gate is strict: only clean is visible.
    expect(isModerationVisible(undefined)).toBe(false);
    expect(isModerationVisible("clean")).toBe(true);
    expect(isModerationVisible("pending")).toBe(false);
    expect(isModerationVisible("flagged")).toBe(false);
    expect(isModerationVisible("failed")).toBe(false);
  });
});
