/**
 * The administration screen: accounts, the Typst package cache, and server
 * fonts (DESIGN.md sections 6 and 8).
 */
import { For, Show, createMemo, createResource, createSignal, type JSX } from "solid-js"
import { ApiFailure, call } from "./api"
import { LIMITS, type AdminFont, type CachedPackage, type PasswordResetLink, type User } from "./api.gen"
import { Frame } from "./Frame"
import { refreshSession } from "./session"
import { Confirm, Dialog, Field, Submit, createForm, when } from "./ui"

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

function packageSpec(pkg: CachedPackage): string {
  return `@${pkg.namespace}/${pkg.name}:${pkg.version}`
}

interface FontFamilySummary {
  family: string
  faces: number
  bytes: number
}

function summarizeFamilies(fonts: AdminFont[]): FontFamilySummary[] {
  const byFamily = new Map<string, { faces: number; files: Map<string, number> }>()
  for (const font of fonts) {
    let entry = byFamily.get(font.family)
    if (!entry) {
      entry = { faces: 0, files: new Map() }
      byFamily.set(font.family, entry)
    }
    entry.faces++
    entry.files.set(font.file, font.size)
  }
  return [...byFamily.entries()]
    .map(([family, { faces, files }]) => ({
      family,
      faces,
      bytes: [...files.values()].reduce((sum, n) => sum + n, 0),
    }))
    .sort((a, b) => a.family.localeCompare(b.family))
}

export function Admin(props: { user: User }): JSX.Element {
  const [users, { refetch }] = createResource(() => (props.user.is_admin ? call("users_list") : undefined))
  const [packages, { refetch: refetchPackages }] = createResource(() =>
    props.user.is_admin ? call("admin_packages_list") : undefined,
  )
  const [fonts] = createResource(() => (props.user.is_admin ? call("admin_fonts_list") : undefined))
  const [oidc, { refetch: refetchOidc }] = createResource(() =>
    props.user.is_admin ? call("admin_oidc_get") : undefined,
  )

  const [deleting, setDeleting] = createSignal<User>()
  const [made, setMade] = createSignal<User>()
  const [resetDialog, setResetDialog] = createSignal<{ user: User; link: PasswordResetLink }>()
  const [resetError, setResetError] = createSignal<string>()
  const [copiedReset, setCopiedReset] = createSignal(false)
  const [deletingPackage, setDeletingPackage] = createSignal<CachedPackage>()
  const [addedPackage, setAddedPackage] = createSignal<CachedPackage>()
  const [oidcSaved, setOidcSaved] = createSignal(false)
  const [removingOidc, setRemovingOidc] = createSignal(false)

  const makeResetLink = async (target: User): Promise<void> => {
    setResetError(undefined)
    setCopiedReset(false)
    try {
      const link = await call("user_reset_link", { params: { user: target.id } })
      setResetDialog({ user: target, link })
    } catch (error) {
      setResetError(error instanceof ApiFailure ? error.message : String(error))
    }
  }

  const copyResetUrl = async (url: string): Promise<void> => {
    try {
      await navigator.clipboard.writeText(url)
      setCopiedReset(true)
    } catch {
      // Clipboard may be unavailable; the URL input stays selectable.
    }
  }

  const oidcForm = createForm({
    fields: ["issuer", "client_id", "client_secret"],
    submit: async (v) => {
      setOidcSaved(false)
      const secret = (v.client_secret ?? "").trim()
      const clearSecret = v.clear_client_secret === "on"
      await call("admin_oidc_put", {
        body: {
          issuer: (v.issuer ?? "").trim(),
          client_id: (v.client_id ?? "").trim(),
          ...(secret ? { client_secret: secret } : clearSecret ? { client_secret: "" } : {}),
          open_signup: v.open_signup === "on",
        },
      })
      setOidcSaved(true)
      await refetchOidc()
      await refreshSession()
    },
  })

  let formElement!: HTMLFormElement
  const form = createForm({
    fields: ["name", "email", "password"],
    fieldOf: { email_taken: "email" },
    submit: async (v) => {
      setMade(undefined)
      const user = await call("user_create", {
        body: { name: v.name ?? "", email: v.email ?? "", password: v.password ?? "", is_admin: v.is_admin === "on" },
      })
      formElement.reset()
      setMade(user)
      await refetch()
    },
  })

  let pkgFormElement!: HTMLFormElement
  const pkgForm = createForm({
    fields: ["spec"],
    fieldOf: { not_found: "spec", package_unavailable: "spec" },
    submit: async (v) => {
      setAddedPackage(undefined)
      const pkg = await call("admin_package_add", {
        body: { spec: (v.spec ?? "").trim() },
      })
      pkgFormElement.reset()
      setAddedPackage(pkg)
      await refetchPackages()
    },
  })

  const bundledFamilies = createMemo(() => summarizeFamilies(fonts()?.bundled ?? []))

  return (
    <Frame>
      <div class="page-head">
        <h1>Administration</h1>
      </div>
      <Show when={props.user.is_admin} fallback={<p class="form-error">Only an administrator of this server sees the accounts.</p>}>
        <section aria-labelledby="accounts-heading" class="admin-section">
          <h2 id="accounts-heading">Accounts</h2>
          <Show when={users.error}>
            <p class="form-error" role="alert">
              {(users.error as Error).message}
            </p>
          </Show>
          <Show when={resetError()}>
            <p class="form-error" role="alert">
              {resetError()}
            </p>
          </Show>
          <ul class="rows accounts" aria-label="Accounts">
            <For each={users()}>
              {(u) => (
                <li>
                  <span class="row-main">
                    <span class="row-title">
                      {u.name}
                      <Show when={u.id === props.user.id}> (you)</Show>
                    </span>
                    <span class="row-sub">{u.email}</span>
                  </span>
                  <span class="role">{u.is_admin ? "Administrator" : "Member"}</span>
                  <button type="button" class="quiet" onClick={() => void makeResetLink(u)}>
                    Reset link<span class="sr-only"> for {u.name}</span>
                  </button>
                  <button type="button" class="quiet" disabled={u.id === props.user.id} onClick={() => setDeleting(u)}>
                    Delete<span class="sr-only"> {u.name}</span>
                  </button>
                </li>
              )}
            </For>
          </ul>

          <div class="narrow-section">
            <h3 id="new-account">New account</h3>
            <p class="hint">Give the person the email and the first password. They change the password on their account screen.</p>
            <form ref={(el) => (formElement = el)} onSubmit={form.submit} novalidate>
              <Field form={form} name="name" label="Name" maxLength={LIMITS.nameMaxChars} autocomplete="off" />
              <Field form={form} name="email" label="Email" type="email" required autocomplete="off" />
              <Field form={form} name="password" label="First password" type="text" hint={`At least ${LIMITS.passwordMinChars} characters.`} required autocomplete="off" spellcheck={false} />
              <label class="check">
                <input type="checkbox" name="is_admin" /> Administrator of this server
              </label>
              <Submit form={form}>Create account</Submit>
              <Show when={made()}>
                {(u) => (
                  <span class="done" role="status">
                    Account for {u().email} created.
                  </span>
                )}
              </Show>
            </form>
          </div>
        </section>

        <section aria-labelledby="oidc-heading" class="admin-section">
          <h2 id="oidc-heading">Single sign-on (OIDC)</h2>
          <Show when={oidc.error}>
            <p class="form-error" role="alert">
              {(oidc.error as Error).message}
            </p>
          </Show>
          <Show when={oidc()}>
            {(cfg) => (
              <div class="narrow-section">
                <p class="hint">
                  Optional OpenID Connect sign-in using Authorization Code + PKCE. Configure your provider's redirect URI to{" "}
                  <code>{`${location.origin}/api/oidc/callback`}</code>.
                </p>
                <form onSubmit={oidcForm.submit} novalidate>
                  <Field
                    form={oidcForm}
                    name="issuer"
                    label="Issuer URL"
                    placeholder="https://idp.example.org"
                    value={cfg().issuer}
                    required
                    autocomplete="off"
                    spellcheck={false}
                  />
                  <Field
                    form={oidcForm}
                    name="client_id"
                    label="Client ID"
                    value={cfg().client_id}
                    required
                    autocomplete="off"
                    spellcheck={false}
                  />
                  <Field
                    form={oidcForm}
                    name="client_secret"
                    label="Client secret"
                    type="password"
                    placeholder={cfg().client_secret_set ? "Saved — leave blank to keep" : "Optional for public PKCE clients"}
                    hint={
                      cfg().client_secret_set
                        ? "Leave blank to keep the existing client secret."
                        : "Optional for public PKCE clients; required for confidential clients."
                    }
                    autocomplete="new-password"
                  />
                  <Show when={cfg().client_secret_set}>
                    <label class="check">
                      <input type="checkbox" name="clear_client_secret" /> Remove saved client secret (public PKCE client)
                    </label>
                  </Show>
                  <label class="check">
                    <input type="checkbox" name="open_signup" checked={cfg().open_signup} /> Allow open sign-up without an invitation
                  </label>
                  <div class="button-row">
                    <Submit form={oidcForm}>Save OIDC settings</Submit>
                    <Show when={cfg().enabled}>
                      <button type="button" class="quiet" onClick={() => setRemovingOidc(true)}>
                        Remove OIDC
                      </button>
                    </Show>
                  </div>
                  <Show when={oidcSaved()}>
                    <span class="done" role="status">
                      OIDC settings saved.
                    </span>
                  </Show>
                </form>
              </div>
            )}
          </Show>
        </section>

        <section aria-labelledby="packages-heading" class="admin-section">
          <h2 id="packages-heading">Package cache</h2>
          <Show when={packages.error}>
            <p class="form-error" role="alert">
              {(packages.error as Error).message}
            </p>
          </Show>
          <Show when={packages()}>
            {(info) => (
              <>
                <p class="hint">
                  <Show
                    when={info().download_enabled}
                    fallback={
                      <>
                        Automatic downloads are turned off (<code>--no-package-downloads</code>). Registry: <code>{info().registry}</code>.
                      </>
                    }
                  >
                    <>
                      Downloads are enabled from <code>{info().registry}</code>.
                    </>
                  </Show>
                </p>
                <Show
                  when={info().packages.length > 0}
                  fallback={<p class="hint">No packages are cached on this server yet.</p>}
                >
                  <ul class="rows" aria-label="Cached packages">
                    <For each={info().packages}>
                      {(pkg) => {
                        const spec = packageSpec(pkg)
                        return (
                          <li>
                            <span class="row-main">
                              <span class="row-title mono">{spec}</span>
                            </span>
                            <span class="row-when">{formatBytes(pkg.size)}</span>
                            <button type="button" class="quiet" onClick={() => setDeletingPackage(pkg)}>
                              Delete<span class="sr-only"> {spec}</span>
                            </button>
                          </li>
                        )
                      }}
                    </For>
                  </ul>
                </Show>

                <div class="narrow-section">
                  <h3 id="add-package">Add package</h3>
                  <p class="hint">Pre-fetch a Typst package into the server cache so projects can use it immediately and offline.</p>
                  <form ref={(el) => (pkgFormElement = el)} onSubmit={pkgForm.submit} novalidate>
                    <Field
                      form={pkgForm}
                      name="spec"
                      label="Package spec"
                      placeholder="@preview/cetz:0.3.4"
                      hint="Use @namespace/name:version."
                      required
                      autocomplete="off"
                      spellcheck={false}
                    />
                    <Submit form={pkgForm} disabled={!info().download_enabled}>
                      Add package
                    </Submit>
                    <Show when={addedPackage()}>
                      {(pkg) => (
                        <span class="done" role="status">
                          Cached {packageSpec(pkg())} ({formatBytes(pkg().size)}).
                        </span>
                      )}
                    </Show>
                  </form>
                </div>
              </>
            )}
          </Show>
        </section>

        <section aria-labelledby="fonts-heading" class="admin-section">
          <h2 id="fonts-heading">Fonts</h2>
          <Show when={fonts.error}>
            <p class="form-error" role="alert">
              {(fonts.error as Error).message}
            </p>
          </Show>
          <Show when={fonts()}>
            {(catalogue) => (
              <>
                <h3>Custom server fonts</h3>
                <Show
                  when={catalogue().custom.length > 0}
                  fallback={
                    <p class="hint">
                      No custom fonts are installed in <code>DATA/fonts</code>. Place <code>.ttf</code>, <code>.otf</code>, <code>.ttc</code>, or <code>.otc</code> files there and restart the server.
                    </p>
                  }
                >
                  <ul class="rows" aria-label="Custom fonts">
                    <For each={catalogue().custom}>
                      {(font) => (
                        <li>
                          <span class="row-main">
                            <span class="row-title">{font.family}</span>
                            <span class="row-sub">
                              {font.style} {font.weight} · {font.file}
                            </span>
                          </span>
                          <span class="row-when">{formatBytes(font.size)}</span>
                        </li>
                      )}
                    </For>
                  </ul>
                </Show>

                <h3 class="admin-subhead">Bundled Typst defaults</h3>
                <ul class="rows" aria-label="Bundled fonts">
                  <For each={bundledFamilies()}>
                    {(fam) => (
                      <li>
                        <span class="row-main">
                          <span class="row-title">{fam.family}</span>
                          <span class="row-sub">
                            {fam.faces} {fam.faces === 1 ? "face" : "faces"}
                          </span>
                        </span>
                        <span class="row-when">{formatBytes(fam.bytes)}</span>
                      </li>
                    )}
                  </For>
                </ul>
              </>
            )}
          </Show>
        </section>
      </Show>

      <Show when={resetDialog()}>
        {(dlg) => (
          <Dialog title={`Password-reset link for ${dlg().user.name}`} onClose={() => setResetDialog(undefined)} wide>
            <p class="hint">
              Send this one-time link to <strong>{dlg().user.email}</strong>. It expires {when(dlg().link.expires_at)} and signs out all existing sessions once used.
            </p>
            <div class="copy-link-box">
              <label class="sr-only" for="reset-link-url">
                Password-reset URL
              </label>
              <input
                id="reset-link-url"
                type="text"
                readonly
                value={dlg().link.url}
                onFocus={(e) => e.currentTarget.select()}
              />
              <button type="button" class="primary" onClick={() => void copyResetUrl(dlg().link.url)}>
                {copiedReset() ? "Copied" : "Copy link"}
              </button>
            </div>
            <div class="dialog-actions">
              <button type="button" onClick={() => setResetDialog(undefined)}>
                Done
              </button>
            </div>
          </Dialog>
        )}
      </Show>

      <Show when={removingOidc()}>
        <Confirm
          title="Remove single sign-on (OIDC)?"
          text="Clears the OIDC issuer, client ID, and client secret. Users who signed in only with OIDC will need a password-reset link or OIDC re-enabled to sign in."
          action="Remove OIDC"
          onClose={() => setRemovingOidc(false)}
          run={async () => {
            setOidcSaved(false)
            await call("admin_oidc_delete")
            await refetchOidc()
            await refreshSession()
          }}
        />
      </Show>

      <Show when={deleting()}>
        {(u) => (
          <Confirm
            title={`Delete the account of ${u().name}?`}
            text="This deletes the account, signs it out everywhere and removes it from every project. Text the person wrote stays in the projects."
            action="Delete account"
            onClose={() => setDeleting(undefined)}
            run={async () => {
              // `sole_owner` and `last_admin` say what to do first; the dialog shows the sentence.
              try {
                await call("user_delete", { params: { user: u().id } })
              } finally {
                await refetch()
              }
            }}
          />
        )}
      </Show>

      <Show when={deletingPackage()}>
        {(pkg) => {
          const spec = packageSpec(pkg())
          return (
            <Confirm
              title={`Delete ${spec} from the cache?`}
              text="Removes the cached archive from this server. If downloads are enabled, a project that imports it will fetch it again."
              action="Delete package"
              onClose={() => setDeletingPackage(undefined)}
              run={async () => {
                try {
                  await call("admin_package_delete", {
                    params: { namespace: pkg().namespace, name: pkg().name, version: pkg().version },
                  })
                } finally {
                  await refetchPackages()
                }
              }}
            />
          )
        }}
      </Show>
    </Frame>
  )
}
