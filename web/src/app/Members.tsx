/**
 * The members of a project. Everyone sees the list. An owner adds a member
 * by the email of an existing account, changes roles and removes members;
 * anyone may leave. The server refuses to leave a project without an owner
 * and says so; the message appears beside the member it was about.
 */
import { For, Show, createEffect, createResource, createSignal, type JSX } from "solid-js"
import { createStore, reconcile } from "solid-js/store"
import { ApiFailure, call } from "./api"
import type { CreatedInvitation, Invitation, Member, Project, Role } from "./api.gen"
import { Dialog, Field, Submit, createForm, when } from "./ui"

export const ROLES: { role: Role; label: string; can: string }[] = [
  { role: "owner", label: "Owner", can: "Edits, and manages members and the project" },
  { role: "editor", label: "Editor", can: "Edits the files" },
  { role: "commenter", label: "Commenter", can: "Suggests changes and comments" },
  { role: "viewer", label: "Viewer", can: "Reads" },
]

export const roleLabel = (role: Role): string => ROLES.find((r) => r.role === role)!.label

export function Members(props: { project: Project; me: string; onClose: () => void; onLeft: () => void; onChanged?: () => void }): JSX.Element {
  // The rows are matched by account, so a refreshed list keeps its elements and the focus in them.
  const [list, setList] = createStore<Member[]>([])
  const [members, { refetch }] = createResource(async () => {
    const answer = await call("members_list", { params: { project: props.project.id } })
    setList(reconcile(answer, { key: "user_id" }))
    return answer
  })
  /** The server's refusal of the last change, and the member it was about. */
  const [refusal, setRefusal] = createSignal<{ user: string; message: string }>()
  const owner = (): boolean => props.project.role === "owner"

  const [invitations, setInvitations] = createSignal<Invitation[]>([])
  const [createdInvite, setCreatedInvite] = createSignal<CreatedInvitation>()
  const [copiedInvite, setCopiedInvite] = createSignal(false)
  const [inviteError, setInviteError] = createSignal<string>()

  const loadInvitations = async (): Promise<void> => {
    if (!owner()) {
      setInvitations([])
      return
    }
    try {
      const list = await call("invitations_list", { params: { project: props.project.id } })
      setInvitations(list)
    } catch {
      // Non-fatal: the invite creation form remains usable.
    }
  }
  createEffect(() => {
    if (owner()) void loadInvitations()
    else setInvitations([])
  })

  const createInvite = createForm({
    fields: ["role"],
    submit: async (v) => {
      setInviteError(undefined)
      setCopiedInvite(false)
      const created = await call("invitation_create", {
        params: { project: props.project.id },
        body: { role: (v.role ?? "editor") as Role },
      })
      setCreatedInvite(created)
      await loadInvitations()
    },
  })

  const revokeInvite = async (inv: Invitation): Promise<void> => {
    setInviteError(undefined)
    try {
      await call("invitation_revoke", { params: { project: props.project.id, invitation: inv.id } })
      if (createdInvite()?.id === inv.id) setCreatedInvite(undefined)
      await loadInvitations()
    } catch (error) {
      setInviteError(error instanceof ApiFailure ? error.message : String(error))
    }
  }

  const copyUrl = async (url: string): Promise<void> => {
    try {
      await navigator.clipboard.writeText(url)
      setCopiedInvite(true)
    } catch {
      // Clipboard may be unavailable; the URL input stays selectable.
    }
  }

  const change = async (member: Member, act: () => Promise<unknown>): Promise<void> => {
    setRefusal(undefined)
    try {
      await act()
      if (member.user_id === props.me) props.onChanged?.()
    } catch (error) {
      setRefusal({ user: member.user_id, message: error instanceof ApiFailure ? error.message : String(error) })
    }
    await refetch()
  }
  const remove = async (member: Member): Promise<void> => {
    setRefusal(undefined)
    try {
      await call("member_remove", { params: { project: props.project.id, user: member.user_id } })
      if (member.user_id === props.me) return props.onLeft()
    } catch (error) {
      setRefusal({ user: member.user_id, message: error instanceof ApiFailure ? error.message : String(error) })
    }
    await refetch()
  }

  const add = createForm({
    fields: ["email", "role"],
    fieldOf: { already_member: "email" },
    submit: async (v) => {
      await call("member_add", { params: { project: props.project.id }, body: { email: v.email ?? "", role: (v.role ?? "editor") as Role } })
      form.reset()
      await refetch()
    },
  })
  let form!: HTMLFormElement

  return (
    <Dialog title={`Members of ${props.project.name}`} onClose={props.onClose} wide>
      <Show when={members.error}>
        <p class="form-error" role="alert">
          {(members.error as Error).message}
        </p>
      </Show>
      <ul class="rows members" aria-label="Members">
        <For each={list}>
          {(m) => (
            <li>
              <span class="row-main">
                <span class="row-title">
                  {m.name}
                  <Show when={m.user_id === props.me}> (you)</Show>
                </span>
                <span class="row-sub">{m.email}</span>
                <Show when={refusal()?.user === m.user_id}>
                  <span class="field-error" role="alert">
                    {refusal()!.message}
                  </span>
                </Show>
              </span>
              <Show when={owner()} fallback={<span class="role">{roleLabel(m.role)}</span>}>
                <select
                  aria-label={`Role of ${m.name}`}
                  value={m.role}
                  onChange={(e) => {
                    const select = e.currentTarget
                    const role = select.value as Role
                    // After the answer the choice shows the role the server holds, also when it refused the change.
                    void change(m, () => call("member_update", { params: { project: props.project.id, user: m.user_id }, body: { role } })).then(() => (select.value = m.role))
                  }}
                >
                  <For each={ROLES}>{(r) => <option value={r.role}>{r.label}</option>}</For>
                </select>
              </Show>
              <Show when={owner() || m.user_id === props.me}>
                <button type="button" class="quiet" onClick={() => void remove(m)}>
                  {m.user_id === props.me ? "Leave" : "Remove"}
                  <span class="sr-only"> {m.user_id === props.me ? "this project" : m.name}</span>
                </button>
              </Show>
            </li>
          )}
        </For>
      </ul>
      <Show when={owner()}>
        <form ref={(el) => (form = el)} class="add-member" onSubmit={add.submit} novalidate>
          <h3>Add a member</h3>
          <div class="inline-fields">
            <Field form={add} name="email" label="Email of their account" type="email" required autocomplete="off" />
            <div class="field">
              <label for="new-member-role">Role</label>
              <select id="new-member-role" name="role">
                <For each={ROLES}>
                  {(r) => (
                    <option value={r.role} selected={r.role === "editor"}>
                      {r.label}
                    </option>
                  )}
                </For>
              </select>
            </div>
          </div>
          <Submit form={add}>Add member</Submit>
        </form>

        <section class="invite-section" aria-labelledby="invite-links-heading">
          <h3 id="invite-links-heading">Invite link</h3>
          <p class="hint">Create a single-use link that expires in seven days. Share it with anyone you want to invite.</p>
          <form class="inline-invite-form" onSubmit={createInvite.submit} novalidate>
            <div class="field">
              <label for="invite-link-role">Invite role</label>
              <select id="invite-link-role" name="role">
                <For each={ROLES}>
                  {(r) => (
                    <option value={r.role} selected={r.role === "editor"}>
                      {r.label}
                    </option>
                  )}
                </For>
              </select>
            </div>
            <Submit form={createInvite}>Create invite link</Submit>
          </form>

          <Show when={createdInvite()}>
            {(inv) => (
              <div class="copy-link-box" role="status">
                <label class="sr-only" for="created-invite-url">
                  Invitation URL
                </label>
                <input
                  id="created-invite-url"
                  type="text"
                  readonly
                  value={inv().url}
                  onFocus={(e) => e.currentTarget.select()}
                />
                <button type="button" onClick={() => void copyUrl(inv().url)}>
                  {copiedInvite() ? "Copied" : "Copy link"}
                </button>
              </div>
            )}
          </Show>

          <Show when={inviteError()}>
            <p class="form-error" role="alert">
              {inviteError()}
            </p>
          </Show>

          <Show when={invitations().length > 0}>
            <ul class="rows invitations" aria-label="Invitations">
              <For each={invitations()}>
                {(inv) => (
                  <li>
                    <span class="row-main">
                      <span class="row-title">{roleLabel(inv.role)} invite</span>
                      <span class="row-sub">
                        {inv.status === "valid"
                          ? `Expires ${when(inv.expires_at)}`
                          : inv.status === "used"
                            ? "Used"
                            : "Expired"}
                      </span>
                    </span>
                    <Show when={inv.status === "valid"}>
                      <button type="button" class="quiet" onClick={() => void revokeInvite(inv)}>
                        Revoke<span class="sr-only"> {roleLabel(inv.role)} invitation</span>
                      </button>
                    </Show>
                  </li>
                )}
              </For>
            </ul>
          </Show>
        </section>

        <dl class="role-notes">
          <For each={ROLES}>
            {(r) => (
              <>
                <dt>{r.label}</dt>
                <dd>{r.can}.</dd>
              </>
            )}
          </For>
        </dl>
      </Show>
    </Dialog>
  )
}
