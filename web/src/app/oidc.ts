/** User-facing messages for OIDC callback redirect error codes (`?oidc_error=...`). */

export const OIDC_ERRORS: Record<string, string> = {
  invitation_required: "An invitation link is required to create an account on this server.",
  email_taken: "An account with that email already exists. Sign in with your password instead.",
  invitation_invalid: "That invitation link is no longer valid.",
  invalid_state: "Your sign-in session expired or did not match. Please try again.",
  not_configured: "Single sign-on is not configured on this server.",
  provider_error: "Could not reach the single sign-on provider. Please try again.",
  auth_failed: "Single sign-on did not complete. Please try again.",
}

const FALLBACK_OIDC_ERROR = "Single sign-on failed. Please try again."

/** Maps an `oidc_error` query code to a user-facing message. */
export function oidcErrorMessage(code: string): string {
  return OIDC_ERRORS[code] ?? FALLBACK_OIDC_ERROR
}

/**
 * Reads `oidc_error` from the current URL query string, removes it with
 * `history.replaceState` so reloads do not keep showing it, and returns the
 * user-facing error message if one was present.
 */
export function consumeOidcError(
  loc: Pick<Location, "pathname" | "search" | "hash"> = location,
  hist: Pick<History, "replaceState"> = history,
): string | undefined {
  const params = new URLSearchParams(loc.search)
  const code = params.get("oidc_error")
  if (!code) return undefined
  params.delete("oidc_error")
  const rest = params.toString()
  const cleanUrl = `${loc.pathname}${rest ? `?${rest}` : ""}${loc.hash}`
  hist.replaceState(null, "", cleanUrl)
  return oidcErrorMessage(code)
}
