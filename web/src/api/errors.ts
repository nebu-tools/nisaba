import type { ErrorCode, Problem } from "./api.gen"
/** `unreachable` is the one code the client makes itself: no answer came. */
export type FailureCode = ErrorCode | "unreachable"

/** A refusal: the server's code, its sentence, and what else it sent. */
export function isApiFailure(error: unknown): error is ApiFailure {
  return error instanceof ApiFailure
}
export class ApiFailure extends Error {
  readonly _tag = "ApiFailure"
  readonly field: string | undefined
  /** Seconds to wait before the next try, when the server said so. */
  readonly retryAfter: number | undefined
  readonly problems: Problem[] | undefined

  constructor(
    readonly code: FailureCode,
    message: string,
    more: { field?: string | null; retry_after?: number | null; problems?: Problem[] | null } = {},
  ) {
    super(message)
    this.field = more.field ?? undefined
    this.retryAfter = more.retry_after ?? undefined
    this.problems = more.problems ?? undefined
  }
}
