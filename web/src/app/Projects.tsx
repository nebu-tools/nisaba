/**
 * The project list: the projects the person is a member of, most recently
 * changed first, with a filter and the actions on each: rename and delete
 * for an owner, members, and leave.
 *
 * When the server cannot be reached, the list names the projects this
 * device holds a copy of. Those open from the copy.
 */
import { For, Match, Show, Switch, createEffect, createMemo, createResource, createSignal, onCleanup, type JSX } from "solid-js"
import { createStore, reconcile } from "solid-js/store"
import { DeviceLog, type Held } from "../sync/device-log"
import { call } from "./api"
import { LIMITS, type Project } from "./api.gen"
import { Frame } from "./Frame"
import { Members, roleLabel } from "./Members"
import { consumeOidcError } from "./oidc"
import { follow, navigate, projectPath } from "./router"
import { serverUnreachable } from "./session"
import type { User } from "./api.gen"
import { Confirm, Dialog, Field, Icon, Menu, Submit, createForm, when } from "./ui"

type Open =
  | { kind: "new" }
  | { kind: "rename"; project: Project }
  | { kind: "members"; project: Project }
  | { kind: "delete"; project: Project }
  | { kind: "leave"; project: Project }

export function Projects(props: { user: User }): JSX.Element {
  const oidcError = consumeOidcError()
  const [list, { refetch }] = createResource(
    () => !serverUnreachable(),
    (reachable) => (reachable ? call("projects_list") : Promise.resolve(undefined)),
  )
  const [held] = createResource(
    () => props.user.id,
    (user) => DeviceLog.held(user).catch((): Held[] => []),
  )
  const [filter, setFilter] = createSignal("")
  const [open, setOpen] = createSignal<Open>()
  const [importing, setImporting] = createSignal(false)
  const [importError, setImportError] = createSignal<string>()
  let importInput: HTMLInputElement | undefined
  const pickArchive = (): void => {
    setImportError(undefined)
    importInput?.click()
  }
  const onArchivePicked = async (event: Event): Promise<void> => {
    const input = event.currentTarget as HTMLInputElement
    const file = input.files?.[0]
    input.value = ""
    if (!file) return
    setImporting(true)
    setImportError(undefined)
    try {
      const created = await call("project_import", { body: file, query: {} })
      navigate(projectPath(created.id))
    } catch (error) {
      setImportError(error instanceof Error ? error.message : String(error))
    } finally {
      setImporting(false)
    }
  }
  // The rows are matched by project, so a refreshed list keeps its elements and the focus in them.
  const [rows, setRows] = createStore<Project[]>([])
  createEffect(() => setRows(reconcile(list() ?? [], { key: "id" })))
  const shown = createMemo(() => {
    const words = filter().toLowerCase().split(/\s+/).filter(Boolean)
    return rows.filter((p) => words.every((w) => p.name.toLowerCase().includes(w)))
  })
  const heldIds = createMemo(() => new Set((held() ?? []).map((h) => h.project)))
  const close = (): void => void setOpen(undefined)
  const done = async (): Promise<void> => {
    close()
    await refetch()
  }
  // Fetch the workspace's code while the person reads the list, so a project opens at once.
  const warm = setTimeout(() => void import("./Workspace").catch(() => {}), 300)
  onCleanup(() => clearTimeout(warm))
  let filterInput: HTMLInputElement | undefined
  // "/" puts the cursor in the filter, as in most lists.
  const onKey = (event: KeyboardEvent): void => {
    const target = event.target as HTMLElement
    if (event.key !== "/" || event.ctrlKey || event.metaKey || target.closest("input, textarea, select, dialog")) return
    event.preventDefault()
    filterInput?.focus()
  }
  window.addEventListener("keydown", onKey)
  onCleanup(() => window.removeEventListener("keydown", onKey))

  return (
    <Frame>
      <input
        ref={(el) => (importInput = el)}
        type="file"
        accept=".zip,application/zip"
        hidden
        aria-label="Import project archive file"
        onChange={(e) => void onArchivePicked(e)}
      />
      <div class="page-head">
        <h1>Projects</h1>
        <div class="page-head-actions">
          <button type="button" class="quiet" disabled={serverUnreachable() || importing()} onClick={pickArchive}>
            <Icon name="upload" /> {importing() ? "Importing…" : "Import archive"}
          </button>
          <button type="button" class="primary" disabled={serverUnreachable()} onClick={() => setOpen({ kind: "new" })}>
            <Icon name="plus" /> New project
          </button>
        </div>
      </div>
      <Show when={importError()}>
        {(msg) => (
          <p class="form-error" role="alert">
            {msg()}
          </p>
        )}
      </Show>
      <Show when={oidcError}>
        {(msg) => (
          <p class="form-error" role="alert">
            {msg()}
          </p>
        )}
      </Show>
      <Switch>
        <Match when={serverUnreachable()}>
          <Show when={(held() ?? []).length > 0} fallback={<p class="empty">This device holds no project. Projects open here once the server can be reached.</p>}>
            <p class="lead">These projects are on this device. You can open and edit them; your changes are sent when the server can be reached.</p>
            <ul class="rows projects" aria-label="Projects on this device">
              <For each={held()}>
                {(h) => (
                  <li>
                    <a class="row-main" href={projectPath(h.project)} onClick={follow}>
                      <span class="row-title">{h.name}</span>
                    </a>
                    <span class="row-when">opened {when(h.openedAt / 1000)}</span>
                  </li>
                )}
              </For>
            </ul>
          </Show>
        </Match>
        <Match when={list.error}>
          <p class="form-error" role="alert">
            {(list.error as Error).message}{" "}
            <button type="button" class="quiet" onClick={() => void refetch()}>
              Try again
            </button>
          </p>
        </Match>
        <Match when={list() === undefined}>
          <p class="empty" aria-busy="true">
            Loading…
          </p>
        </Match>
        <Match when={list()!.length === 0}>
          <div class="blank">
            <p>A project is a set of Typst files that you and others write together, with a live preview of the pages.</p>
            <div class="blank-actions">
              <button type="button" class="primary" onClick={() => setOpen({ kind: "new" })}>
                Start a project
              </button>
              <button type="button" class="quiet" disabled={importing()} onClick={pickArchive}>
                {importing() ? "Importing…" : "Import archive"}
              </button>
            </div>
          </div>
        </Match>
        <Match when={true}>
          <div class="filter">
            <Icon name="search" />
            <input
              ref={(el) => (filterInput = el)}
              type="search"
              aria-label="Filter projects by name"
              placeholder="Filter by name"
              value={filter()}
              onInput={(e) => setFilter(e.currentTarget.value)}
            />
            <kbd aria-hidden="true">/</kbd>
          </div>
          <Show when={shown().length > 0} fallback={<p class="empty">No project name contains “{filter()}”.</p>}>
            <ul class="rows projects" aria-label="Projects">
              <For each={shown()}>
                {(p) => (
                  <li>
                    <a class="row-main" href={projectPath(p.id)} onClick={follow}>
                      <span class="row-title">{p.name}</span>
                      <Show when={heldIds().has(p.id)}>
                        <span class="tag" title="This device holds a copy. It opens without the server.">
                          on this device
                        </span>
                      </Show>
                    </a>
                    <span class="role">{roleLabel(p.role)}</span>
                    <span class="row-when">
                      <span class="sr-only">Last changed </span>
                      {when(p.updated_at)}
                    </span>
                    <Menu
                      label={`Actions for ${p.name}`}
                      align="right"
                      class="ghost square"
                      items={[
                        ...(p.role === "owner" ? [{ label: "Rename", run: () => void setOpen({ kind: "rename", project: p }) }] : []),
                        { label: "Members", run: () => void setOpen({ kind: "members", project: p }) },
                        { label: "Leave", run: () => void setOpen({ kind: "leave", project: p }) },
                        ...(p.role === "owner" ? [{ label: "Delete", danger: true, run: () => void setOpen({ kind: "delete", project: p }) }] : []),
                      ]}
                    >
                      <Icon name="more" />
                    </Menu>
                  </li>
                )}
              </For>
            </ul>
          </Show>
        </Match>
      </Switch>
      <Switch>
        <Match when={open()?.kind === "new"}>
          <NameDialog
            title="New project"
            action="Create project"
            initial=""
            onClose={close}
            save={async (name) => {
              const project = await call("project_create", { body: { name } })
              navigate(projectPath(project.id))
            }}
          />
        </Match>
        <Match when={open()?.kind === "rename" && (open() as { project: Project })}>
          {(o) => (
            <NameDialog
              title={`Rename ${o().project.name}`}
              action="Rename"
              initial={o().project.name}
              onClose={close}
              save={async (name) => {
                await call("project_update", { params: { project: o().project.id }, body: { name } })
                await done()
              }}
            />
          )}
        </Match>
        <Match when={open()?.kind === "members" && (open() as { project: Project })}>
          {(o) => <Members project={o().project} me={props.user.id} onClose={() => void done()} onLeft={() => void done()} onChanged={() => void refetch()} />}
        </Match>
        <Match when={open()?.kind === "leave" && (open() as { project: Project })}>
          {(o) => (
            <Confirm
              title={`Leave ${o().project.name}?`}
              text="You will no longer see this project. An owner can add you again."
              action="Leave project"
              onClose={close}
              run={async () => {
                await call("member_remove", { params: { project: o().project.id, user: props.user.id } })
                await refetch()
              }}
            />
          )}
        </Match>
        <Match when={open()?.kind === "delete" && (open() as { project: Project })}>
          {(o) => (
            <Confirm
              title={`Delete ${o().project.name}?`}
              text="This deletes the project's files and history for every member. It cannot be undone."
              action="Delete project"
              onClose={close}
              run={async () => {
                await call("project_delete", { params: { project: o().project.id } })
                await refetch()
              }}
            />
          )}
        </Match>
      </Switch>
    </Frame>
  )
}

/** A dialog with one field: a project's name. */
export function NameDialog(props: { title: string; action: string; initial: string; save: (name: string) => Promise<void>; onClose: () => void }): JSX.Element {
  const form = createForm({ fields: ["name"], submit: (v) => props.save(v.name ?? "") })
  return (
    <Dialog title={props.title} onClose={props.onClose}>
      <form onSubmit={form.submit} novalidate>
        <Field form={form} name="name" label="Name" value={props.initial} required maxLength={LIMITS.projectNameMaxChars} autofocus autocomplete="off" />
        <div class="dialog-actions">
          <button type="button" class="quiet" onClick={props.onClose}>
            Cancel
          </button>
          <Submit form={form}>{props.action}</Submit>
        </div>
      </form>
    </Dialog>
  )
}
