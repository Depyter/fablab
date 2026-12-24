// Outbox domain service barrel. Other contexts should import the emitter and
// outbox helpers from here instead of reading or writing `domainEvents`
// directly. The bookings/outbox.ts and bookings/events.ts modules remain thin
// compatibility endpoint/emitter wrappers preserving existing paths.
export * from "./service/emitter";
export * from "./service/lanes";
export * from "./service/outbox";
export * from "./service/providers";
export * from "./service/read";
