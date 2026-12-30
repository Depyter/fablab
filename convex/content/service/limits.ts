// Shared content input bounds. Kept as a leaf module (no imports) so queue
// and moderation modules can read limits without circular barrel init.
// Content mutations must reject text beyond these limits so every stored text
// fits the moderation queue without truncation.
export const MODERATION_LIMITS = {
  maxTexts: 20,
  maxTextLength: 10_000,
  maxTotalTextLength: 50_000,
  maxTitleLength: 200,
  maxDescriptionLength: 5_000,
  maxCategoryLength: 100,
  maxTypeLength: 100,
  maxUnitLength: 50,
  maxColorLength: 100,
  maxTags: 20,
  maxTagLength: 50,
  maxRequirements: 20,
  maxRequirementLength: 500,
  maxNotesLength: 5_000,
  maxFormResponsesLength: 10_000,
} as const;
