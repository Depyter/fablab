import type { GenericCtx } from "@convex-dev/better-auth";
import type { DataModel } from "../_generated/dataModel";
import { createAuth } from "../auth";

// Export a static instance for Better Auth schema generation.
// The schema generator only inspects auth options; no Convex request context
// exists at module load, so the runtime ctx is a typed placeholder.
export const auth = createAuth({} as GenericCtx<DataModel>);
