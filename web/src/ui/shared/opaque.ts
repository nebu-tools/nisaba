import { Schema } from "effect"
/** A value a component holds or passes on without looking inside, such as the studio session. */
export const opaque = <T>(name: string) => Schema.declare((input: unknown): input is T => Object.is(input, input), { identifier: name })
