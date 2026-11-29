/**
 * The file panel: the project's files as a tree, and every change to them.
 *
 * Creating, renaming, moving and deleting a file are changes to the project
 * document (sync/files.ts); they sync like text. An upload of a text file
 * becomes text in the document. Any other upload goes to the server as an
 * asset, and the server adds its entry.
 *
 * Keys in the tree: Up and Down move, Right opens a folder, Left closes it
 * or goes to its parent, Enter opens a file, F2 renames or moves, Delete
 * deletes. A viewer sees the tree and can open files; the actions are absent.
 */
import { For, Match, Show, Switch, createEffect, createMemo, createSignal, on, type JSX } from "solid-js"
import type { LoroDoc } from "loro-crdt"
import { buildTree, createTextFile, deleteFiles, isTextPath, moveFile, moveFolder, pathProblem, type ProjectFile, type TreeNode } from "../sync/files"
import { ApiFailure, call } from "./api"
import { LIMITS } from "./api.gen"
import { Confirm, Dialog, Field, Icon, Menu, Submit, createForm } from "./ui"

type Open =
  | { kind: "new"; folder: string }
  | { kind: "move"; node: TreeNode }
  | { kind: "delete"; node: TreeNode }

/** The files under a node: the file itself, or everything in the folder. */
function filesOf(node: TreeNode): ProjectFile[] {
  return node.file ? [node.file] : node.children.flatMap(filesOf)
}

const IMAGE = /\.(png|jpe?g|gif|svg|webp)$/i

export function FileTree(props: {
  doc: LoroDoc
  project: string
  files: ProjectFile[]
  current: string | undefined
  canWrite: boolean
  /** False while the server cannot take an upload. */
  online: boolean
  open: (id: string) => void
  /** Hands the tree's "new file" and "upload" actions to the command palette. */
  actions?: (actions: { newFile: () => void; upload: () => void; focus: () => void }) => void
}): JSX.Element {
  const tree = createMemo(() => buildTree(props.files))
  const [closed, setClosed] = createSignal(new Set<string>())
  const [active, setActive] = createSignal<string>()
  const [dialog, setDialog] = createSignal<Open>()
  const [notice, setNotice] = createSignal<{ text: string; bad: boolean }>()
  const [dropping, setDropping] = createSignal(false)
  let treeElement!: HTMLUListElement
  let picker!: HTMLInputElement
  let uploadFolder = ""

  /** The nodes on screen, top to bottom, with their depth. Files are keyed by id, folders by path. */
  type Row = { node: TreeNode; depth: number; key: string }
  // A row that did not change keeps its object, so its element stays on the page and keeps the focus.
  let known = new Map<string, Row>()
  const rows = createMemo(() => {
    const out: Row[] = []
    const next = new Map<string, Row>()
    const walk = (nodes: TreeNode[], depth: number): void => {
      for (const node of nodes) {
        const key = node.file ? `f:${node.file.id}` : `d:${node.path}`
        const old = known.get(key)
        const row = old && old.node === node && old.depth === depth ? old : { node, depth, key }
        next.set(key, row)
        out.push(row)
        if (!node.file && !closed().has(node.path)) walk(node.children, depth + 1)
      }
    }
    walk(tree(), 0)
    known = next
    return out
  })
  // When the files change while the keyboard is in the tree, the rows are made again; the focus goes to the active one.
  let inTree = false
  createEffect(
    on(rows, () => {
      if (!inTree) return
      queueMicrotask(() => {
        const row = activeRow()
        if (row && document.activeElement === document.body) focusRow(row.key)
      })
    }),
  )
  const activeRow = (): { node: TreeNode; depth: number; key: string } | undefined => {
    const all = rows()
    return all.find((r) => r.key === active()) ?? all.find((r) => r.node.file?.id === props.current) ?? all[0]
  }
  // The open file is the active row until the person moves in the tree.
  createEffect(() => props.current && setActive(`f:${props.current}`))

  const toggle = (path: string, open?: boolean): void => {
    const next = new Set(closed())
    if (open ?? next.has(path)) next.delete(path)
    else next.add(path)
    setClosed(next)
  }
  const folderOf = (node: TreeNode | undefined): string => (!node ? "" : node.file ? node.path.split("/").slice(0, -1).join("/") : node.path)
  const focusRow = (key: string): void => {
    setActive(key)
    queueMicrotask(() => treeElement.querySelector<HTMLElement>(`[data-key="${CSS.escape(key)}"]`)?.focus())
  }

  const onKey = (event: KeyboardEvent): void => {
    if ((event.target as HTMLElement).closest(".menu")) return
    const all = rows()
    const row = activeRow()
    if (!row) return
    const at = all.indexOf(row)
    const go = (i: number): void => {
      const next = all[Math.min(Math.max(0, i), all.length - 1)]
      if (next) focusRow(next.key)
    }
    const { node } = row
    switch (event.key) {
      case "ArrowDown":
        go(at + 1)
        break
      case "ArrowUp":
        go(at - 1)
        break
      case "Home":
        go(0)
        break
      case "End":
        go(all.length - 1)
        break
      case "ArrowRight":
        if (node.file) return
        if (closed().has(node.path)) toggle(node.path, true)
        else go(at + 1)
        break
      case "ArrowLeft":
        if (!node.file && !closed().has(node.path)) toggle(node.path, false)
        else {
          const above = node.path.split("/").slice(0, -1).join("/")
          const parent = all.find((r) => !r.node.file && r.node.path === above)
          if (parent) focusRow(parent.key)
        }
        break
      case "Enter":
      case " ":
        if (node.file) props.open(node.file.id)
        else toggle(node.path)
        break
      case "F2":
        if (props.canWrite) setDialog({ kind: "move", node })
        break
      case "Delete":
        if (props.canWrite) setDialog({ kind: "delete", node })
        break
      default:
        return
    }
    event.preventDefault()
  }

  /** Adds the chosen files under `folder`: text files as text, the rest as assets. */
  const upload = async (list: File[], folder: string): Promise<void> => {
    let done = 0
    const failed: string[] = []
    for (const file of list) {
      setNotice({ text: `Adding ${done + 1} of ${list.length}: ${file.name}`, bad: false })
      const path = folder ? `${folder}/${file.name}` : file.name
      const problem = pathProblem(path)
      try {
        if (problem) throw new Error(problem)
        const existing = props.files.filter((f) => f.path === path)
        const text = isTextPath(path) && file.size <= 4 << 20 ? await asText(file) : undefined
        if (text !== undefined) {
          const old = existing.find((f) => f.text)
          if (old?.text) {
            // The same path again replaces the text, as one change that history keeps.
            old.text.delete(0, old.text.length)
            old.text.insert(0, text)
            props.doc.commit({ origin: "upload" })
          } else createTextFile(props.doc, path, text)
        } else {
          if (file.size > LIMITS.assetBytes) throw new Error(`A file may have at most ${LIMITS.assetBytes >> 20} MiB.`)
          await call("asset_upload", { params: { project: props.project }, query: { path }, body: file })
          // The server added a new entry at this path; the older ones go.
          if (existing.length > 0) deleteFiles(props.doc, existing.map((f) => f.id))
        }
        done++
      } catch (error) {
        failed.push(`${file.name}: ${error instanceof ApiFailure || error instanceof Error ? error.message : String(error)}`)
      }
    }
    if (folder) toggle(folder, true)
    setNotice(
      failed.length > 0
        ? { text: `${done} of ${list.length} added. ${failed.join(" ")}`, bad: true }
        : { text: list.length === 1 ? `Added ${list[0]!.name}.` : `Added ${done} files.`, bad: false },
    )
  }
  const pick = (folder: string): void => {
    uploadFolder = folder
    picker.value = ""
    picker.click()
  }
  props.actions?.({
    newFile: () => setDialog({ kind: "new", folder: folderOf(activeRow()?.node) }),
    upload: () => pick(folderOf(activeRow()?.node)),
    focus: () => {
      const row = activeRow()
      if (row) focusRow(row.key)
      else treeElement.focus()
    },
  })

  const onDrop = (event: DragEvent, folder: string): void => {
    event.preventDefault()
    event.stopPropagation()
    setDropping(false)
    if (!props.canWrite || !event.dataTransfer) return
    const moved = event.dataTransfer.getData("application/x-nisaba-node")
    if (moved) {
      const row = rows().find((r) => r.key === moved)
      if (!row) return
      const target = folder ? `${folder}/${row.node.name}` : row.node.name
      if (target === row.node.path || (!row.node.file && `${folder}/`.startsWith(`${row.node.path}/`))) return
      if (props.files.some((f) => f.path === target || f.path.startsWith(`${target}/`))) {
        return void setNotice({ text: `${target} exists already.`, bad: true })
      }
      if (row.node.file) moveFile(props.doc, row.node.file.id, target)
      else moveFolder(props.doc, row.node.path, target)
      return
    }
    const files = [...event.dataTransfer.files]
    if (files.length > 0) void upload(files, folder)
  }

  const menuFor = (node: TreeNode): { label: string; run: () => void; danger?: boolean; disabled?: boolean }[] => [
    ...(node.file ? [] : [{ label: "New file here", run: () => void setDialog({ kind: "new", folder: node.path }) }, { label: "Upload here", run: () => pick(node.path), disabled: !props.online }]),
    { label: "Rename or move", run: () => void setDialog({ kind: "move", node }) },
    { label: "Delete", danger: true, run: () => void setDialog({ kind: "delete", node }) },
  ]

  return (
    <section
      class="panel file-panel"
      classList={{ dropping: dropping() }}
      aria-label="Files"
      onDragOver={(e) => props.canWrite && (e.preventDefault(), setDropping(true))}
      onDragLeave={() => setDropping(false)}
      onDrop={(e) => onDrop(e, "")}
    >
      <header class="panel-head">
        <h2>Files</h2>
        <Show when={props.canWrite}>
          <button type="button" class="ghost square" aria-label="New file" title="New file" onClick={() => setDialog({ kind: "new", folder: folderOf(activeRow()?.node) })}>
            <Icon name="plus" />
          </button>
          <button
            type="button"
            class="ghost square"
            aria-label="Upload files"
            title={props.online ? "Upload files" : "Uploads need the server"}
            disabled={!props.online}
            onClick={() => pick(folderOf(activeRow()?.node))}
          >
            <Icon name="upload" />
          </button>
        </Show>
      </header>
      <input ref={(el) => (picker = el)} type="file" multiple hidden tabindex="-1" aria-hidden="true" onChange={(e) => void upload([...(e.currentTarget.files ?? [])], uploadFolder)} />
      <Show when={props.files.length === 0}>
        <p class="empty pad">This project has no files.</p>
      </Show>
      <ul
        ref={(el) => (treeElement = el)}
        class="tree"
        role="tree"
        aria-label="Project files"
        onKeyDown={onKey}
        onFocusIn={() => (inTree = true)}
        onFocusOut={(e) => e.relatedTarget && !treeElement.contains(e.relatedTarget as Node) && (inTree = false)}
      >
        <For each={rows()}>
          {(row) => {
            const { node } = row
            const isActive = (): boolean => activeRow()?.key === row.key
            return (
              <li
                role="treeitem"
                data-key={row.key}
                aria-label={node.conflict ? `${node.name}, another file has this path` : node.name}
                tabindex={isActive() ? 0 : -1}
                aria-level={row.depth + 1}
                aria-expanded={node.file ? undefined : !closed().has(node.path)}
                aria-selected={node.file ? node.file.id === props.current : undefined}
                aria-current={node.file && node.file.id === props.current ? "true" : undefined}
                style={{ "padding-left": `${8 + row.depth * 14}px` }}
                draggable={props.canWrite}
                onDragStart={(e) => e.dataTransfer?.setData("application/x-nisaba-node", row.key)}
                onDragOver={(e) => !node.file && props.canWrite && e.preventDefault()}
                onDrop={(e) => !node.file && onDrop(e, node.path)}
                onFocus={() => setActive(row.key)}
                onClick={(e) => {
                  if ((e.target as HTMLElement).closest(".menu")) return
                  setActive(row.key)
                  if (node.file) props.open(node.file.id)
                  else toggle(node.path)
                }}
              >
                <Show when={!node.file} fallback={<Icon name={IMAGE.test(node.name) ? "image" : "file"} class="tree-icon" />}>
                  <Icon name="chevron" class={`tree-icon twist ${closed().has(node.path) ? "" : "open"}`} />
                </Show>
                <span class="tree-name">{node.name}</span>
                <Show when={node.conflict}>
                  <span class="tree-conflict" title="Another file has this path. Rename one of them.">
                    <Icon name="warning" />
                    <span class="sr-only">Another file has this path. Rename one of them.</span>
                  </span>
                </Show>
                <Show when={props.canWrite}>
                  <Menu label={`Actions for ${node.path}`} class="ghost square tree-more" align="right" items={menuFor(node)}>
                    <Icon name="more" />
                  </Menu>
                </Show>
              </li>
            )
          }}
        </For>
      </ul>
      <Show when={notice()}>
        {(n) => (
          <p class="panel-note" classList={{ bad: n().bad }} role="status">
            {n().text}
          </p>
        )}
      </Show>
      <Switch>
        <Match when={dialog()?.kind === "new" && (dialog() as { folder: string })}>
          {(d) => (
            <PathDialog
              title="New file"
              action="Create file"
              initial={d().folder ? `${d().folder}/` : ""}
              hint="A path such as chapters/tides.typ. Folders are made as needed."
              taken={(path) => props.files.some((f) => f.path === path)}
              onClose={() => setDialog(undefined)}
              save={(path) => {
                const id = createTextFile(props.doc, path)
                setDialog(undefined)
                props.open(id)
              }}
            />
          )}
        </Match>
        <Match when={dialog()?.kind === "move" && (dialog() as { node: TreeNode })}>
          {(d) => (
            <PathDialog
              title={`Rename or move ${d().node.path}`}
              action="Rename"
              initial={d().node.path}
              hint={d().node.file ? "Change the name, or the folders before it to move the file." : "Every file in the folder moves with it."}
              taken={(path) => path !== d().node.path && props.files.some((f) => f.path === path || (!d().node.file && f.path.startsWith(`${path}/`)))}
              onClose={() => setDialog(undefined)}
              save={(path) => {
                const { node } = d()
                if (path !== node.path) {
                  if (node.file) moveFile(props.doc, node.file.id, path)
                  else moveFolder(props.doc, node.path, path)
                }
                setDialog(undefined)
              }}
            />
          )}
        </Match>
        <Match when={dialog()?.kind === "delete" && (dialog() as { node: TreeNode })}>
          {(d) => {
            const files = filesOf(d().node)
            return (
              <Confirm
                title={`Delete ${d().node.path}?`}
                text={
                  d().node.file
                    ? "The file is removed for every member. This version of Nisaba cannot bring it back."
                    : `The folder and its ${files.length} ${files.length === 1 ? "file" : "files"} are removed for every member. This version of Nisaba cannot bring them back.`
                }
                action="Delete"
                onClose={() => setDialog(undefined)}
                run={() => Promise.resolve(deleteFiles(props.doc, files.map((f) => f.id)))}
              />
            )
          }}
        </Match>
      </Switch>
    </section>
  )
}

/** The text of an uploaded file, or undefined when it is not UTF-8. */
async function asText(file: File): Promise<string | undefined> {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(await file.arrayBuffer())
  } catch {
    return undefined
  }
}

/** A dialog with one field: a file path, checked as the server would check it. */
function PathDialog(props: { title: string; action: string; initial: string; hint: string; taken: (path: string) => boolean; save: (path: string) => void; onClose: () => void }): JSX.Element {
  const form = createForm({
    fields: ["path"],
    submit: (v) => {
      const path = (v.path ?? "").trim()
      const problem = pathProblem(path) ?? (props.taken(path) ? "A file or folder with this path exists already." : undefined)
      if (problem) return Promise.reject(new ApiFailure("invalid_field", problem, { field: "path" }))
      props.save(path)
      return Promise.resolve()
    },
  })
  return (
    <Dialog title={props.title} onClose={props.onClose}>
      <form onSubmit={form.submit} novalidate>
        <Field form={form} name="path" label="Path" hint={props.hint} value={props.initial} required autofocus autocomplete="off" spellcheck={false} />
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
