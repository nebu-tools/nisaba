/**
 * The administration screen: accounts, the Typst package cache, and server
 * fonts (DESIGN.md sections 6 and 8).
 */
import { For, Show, createMemo, createResource, createSignal, type JSX } from "solid-js"
import { call } from "./api"
import { LIMITS, type AdminFont, type CachedPackage, type User } from "./api.gen"
import { Frame } from "./Frame"
import { Confirm, Field, Submit, createForm } from "./ui"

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

  const [deleting, setDeleting] = createSignal<User>()
  const [made, setMade] = createSignal<User>()
  const [deletingPackage, setDeletingPackage] = createSignal<CachedPackage>()
  const [addedPackage, setAddedPackage] = createSignal<CachedPackage>()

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
