import { Schema } from "effect";

import { TaggedError } from "../domain/tagged-error.ts";

/**
 * The setup controller's own failure. Every setup phase reports through this
 * one tag so the failure taxonomy stays additive: `category` selects the exit
 * class at the CLI boundary.
 *
 * - `usage`: the operator's setup invocation is incomplete (no plan, invalid
 *   role/scope, or role conflict). Exit 2.
 * - `prerequisite`: the machine cannot take the requested role yet (missing
 *   key storage, changed inputs, or unreadable prior plan). Exit 3.
 * - `conflict`: the reviewed plan changed or another process owns setup. Exit 4.
 * - `state`: the setup plan file itself is unreadable or unwritable. Exit 1.
 */
export class SetupError extends TaggedError<SetupError>()("SetupError", {
  operation: Schema.String,
  message: Schema.String,
  recovery: Schema.optional(Schema.String),
  category: Schema.Literals(["usage", "prerequisite", "conflict", "state"]),
}) {}
