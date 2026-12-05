import { describe, expect, it, vi } from "vitest"
import { OIDC_ERRORS, consumeOidcError, oidcErrorMessage } from "./oidc"

describe("OIDC error helpers", () => {
  it("maps known codes and falls back for unknown codes", () => {
    expect(oidcErrorMessage("invitation_invalid")).toBe(OIDC_ERRORS.invitation_invalid)
    expect(oidcErrorMessage("unknown_code")).toBe("Single sign-on failed. Please try again.")
  })

  it("consumes oidc_error from the query string and cleans the URL", () => {
    const replaceState = vi.fn()
    const msg = consumeOidcError(
      { pathname: "/", search: "?oidc_error=invitation_invalid", hash: "" },
      { replaceState },
    )
    expect(msg).toBe(OIDC_ERRORS.invitation_invalid)
    expect(replaceState).toHaveBeenCalledWith(null, "", "/")
  })

  it("preserves other query parameters and hash when removing oidc_error", () => {
    const replaceState = vi.fn()
    const msg = consumeOidcError(
      { pathname: "/", search: "?tab=recent&oidc_error=auth_failed", hash: "#top" },
      { replaceState },
    )
    expect(msg).toBe(OIDC_ERRORS.auth_failed)
    expect(replaceState).toHaveBeenCalledWith(null, "", "/?tab=recent#top")
  })

  it("returns undefined and does not modify history when oidc_error is absent", () => {
    const replaceState = vi.fn()
    const msg = consumeOidcError({ pathname: "/", search: "?other=1", hash: "" }, { replaceState })
    expect(msg).toBeUndefined()
    expect(replaceState).not.toHaveBeenCalled()
  })
})
