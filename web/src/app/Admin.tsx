/**
 * The administrator's account screen: every account, a form that makes one
 * with a first password, and deleting one. Until invitations exist this is
 * how a person gets an account (DESIGN.md section 6).
 */
import { For, Show, createResource, createSignal, type JSX } from "solid-js"
import { call } from "./api"
import { LIMITS, type User } from "./api.gen"
import { Frame } from "./Frame"
import { Confirm, Field, Submit, createForm } from "./ui"

export function Admin(props: { user: User }): JSX.Element {
  const [users, { refetch }] = createResource(() => call("users_list"))
  const [deleting, setDeleting] = createSignal<User>()
  const [made, setMade] = createSignal<User>()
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
  return (
    <Frame>
      <div class="page-head">
        <h1>Accounts</h1>
      </div>
      <Show when={props.user.is_admin} fallback={<p class="form-error">Only an administrator of this server sees the accounts.</p>}>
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

        <section aria-labelledby="new-account" class="narrow-section">
          <h2 id="new-account">New account</h2>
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
    </Frame>
  )
}
