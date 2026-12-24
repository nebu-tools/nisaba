/** Two-way GitHub repository synchronization: connect, pull, push, and resolve conflicts. */
import { Schema } from "effect"
import { Command, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import type { DiskFileChange, DiskResolutionAction, GitPullResult, GitPushResult, GitStatus, Project } from "../../api/api.gen"
import { button, confirm, dialog, errorLine, segmented, tag, textField, waiting } from "../shared/controls"
import { diffView } from "../shared/diffView"
import { plural, shortDate } from "../shared/format"
import { toast } from "../shared/notifications"
import { opaque } from "../shared/opaque"
import { at, general, Problem, request } from "../shared/request"
import { defaultChoices } from "./DiskReconcileModal"

const StatusSchema = opaque<GitStatus>("GitStatus")
const ConflictsSchema = opaque<readonly DiskFileChange[]>("GitConflicts")
type Choices = Readonly<Record<string, DiskResolutionAction>>
const ChoicesSchema = opaque<Choices>("GitChoices")

const Message = UiSchema.TaggedEnum({
  Loaded: { status: StatusSchema },
  FailedLoad: { problem: Problem },
  TypedRepoUrl: { value: Schema.String },
  TypedBranch: { value: Schema.String },
  TypedSubdir: { value: Schema.String },
  TypedToken: { value: Schema.String },
  Connect: {},
  Connected: { status: StatusSchema },
  AskToken: {},
  CancelToken: {},
  SaveToken: {},
  SavedToken: { status: StatusSchema },
  Pull: {},
  Pulled: { result: opaque<GitPullResult>("GitPullResult") },
  TypedMessage: { value: Schema.String },
  Push: {},
  Pushed: { result: opaque<GitPushResult>("GitPushResult") },
  Chose: { path: Schema.String, action: Schema.Literals(["use_disk", "keep_nisaba", "delete"]) },
  Compare: { path: Schema.NullOr(Schema.String) },
  ApplyConflicts: {},
  Reconciled: { count: Schema.Number },
  CancelConflicts: {},
  AskDisconnect: {},
  CancelDisconnect: {},
  ConfirmDisconnect: {},
  Disconnected: {},
  Failed: { problem: Problem },
  Close: {},
})

const Load = Command.make("GitStatus", { args: { project: Schema.String } }, ({ project }) =>
  request("git_status", { params: { project } }, { ok: (status) => Message.Loaded({ status }), fail: (problem) => Message.FailedLoad({ problem }) }),
)

const Connect = Command.make(
  "GitConnect",
  { args: { project: Schema.String, repo_url: Schema.String, branch: Schema.String, subdir: Schema.String, token: Schema.String } },
  ({ project, repo_url, branch, subdir, token }) =>
    request(
      "git_connect",
      {
        params: { project },
        body: {
          repo_url,
          branch: branch || "main",
          ...(subdir ? { subdir } : {}),
          ...(token ? { token } : {}),
        },
      },
      { ok: (status) => Message.Connected({ status }), fail: (problem) => Message.Failed({ problem }) },
    ),
)

const SaveToken = Command.make("GitToken", { args: { project: Schema.String, token: Schema.String } }, ({ project, token }) =>
  request("git_token_update", { params: { project }, body: { token } }, { ok: (status) => Message.SavedToken({ status }), fail: (problem) => Message.Failed({ problem }) }),
)

const Disconnect = Command.make("GitDisconnect", { args: { project: Schema.String } }, ({ project }) =>
  request("git_disconnect", { params: { project } }, { ok: () => Message.Disconnected(), fail: (problem) => Message.Failed({ problem }) }),
)

const Pull = Command.make("GitPull", { args: { project: Schema.String } }, ({ project }) =>
  request("git_pull", { params: { project } }, { ok: (result) => Message.Pulled({ result }), fail: (problem) => Message.Failed({ problem }) }),
)

const Push = Command.make("GitPush", { args: { project: Schema.String, message: Schema.String } }, ({ project, message }) =>
  request("git_push", { params: { project }, body: { message } }, { ok: (result) => Message.Pushed({ result }), fail: (problem) => Message.Failed({ problem }) }),
)

const Reconcile = Command.make("GitReconcile", { args: { project: Schema.String, choices: ChoicesSchema } }, ({ project, choices }) =>
  request(
    "git_reconcile",
    { params: { project }, body: { resolutions: Object.entries(choices).map(([path, action]) => ({ path, action })) } },
    { ok: (r) => Message.Reconciled({ count: r.applied }), fail: (problem) => Message.Failed({ problem }) },
  ),
)

const conflictWords = {
  modified_in_both: "Changed in both",
  modified_on_disk: "Changed on GitHub",
  added_on_disk: "New on GitHub",
  deleted_on_disk: "Deleted on GitHub",
} as const

export const shortCommit = (sha: string | null | undefined) => (sha ? sha.slice(0, 7) : null)

export const GitSyncModal = Html.component({
  name: "GitSyncModal",
  props: Schema.Struct({ project: opaque<Project>("Project") }),
  model: Schema.Struct({
    status: Schema.NullOr(StatusSchema),
    loadProblem: Schema.NullOr(Problem),
    problem: Schema.NullOr(Problem),
    repoUrl: Schema.String,
    branch: Schema.String,
    subdir: Schema.String,
    token: Schema.String,
    message: Schema.String,
    conflicts: ConflictsSchema,
    choices: ChoicesSchema,
    compare: Schema.NullOr(Schema.String),
    askingDisconnect: Schema.Boolean,
    enteringToken: Schema.Boolean,
  }),
  message: Message,
  events: UiSchema.TaggedEnum({ Closed: {} }),
}).make({
  init: ($) =>
    $.set({
      status: null,
      loadProblem: null,
      problem: null,
      repoUrl: "",
      branch: "main",
      subdir: "",
      token: "",
      message: "",
      conflicts: [],
      choices: {},
      compare: null,
      askingDisconnect: false,
      enteringToken: false,
    }).run(Load.make({ project: $.props.project.id })),
  update: {
    Loaded: ($, { status }) => $.evolve({ status, loadProblem: null }),
    FailedLoad: ($, { problem }) => $.evolve({ loadProblem: problem }),
    TypedRepoUrl: ($, { value }) => $.evolve({ repoUrl: value }),
    TypedBranch: ($, { value }) => $.evolve({ branch: value }),
    TypedSubdir: ($, { value }) => $.evolve({ subdir: value }),
    TypedToken: ($, { value }) => $.evolve({ token: value }),
    Connect: ($) =>
      $.model.repoUrl.trim()
        ? $.evolve({ problem: null }).run(
            Connect.make({
              project: $.props.project.id,
              repo_url: $.model.repoUrl.trim(),
              branch: $.model.branch.trim() || "main",
              subdir: $.model.subdir.trim(),
              token: $.model.token.trim(),
            }),
          )
        : $.model,
    Connected: ($, { status }) =>
      $.evolve({ status, problem: null, token: "", conflicts: [], choices: {}, compare: null }).run(toast("Connected to GitHub")),
    AskToken: ($) => $.evolve({ enteringToken: true, token: "", problem: null }),
    CancelToken: ($) => $.evolve({ enteringToken: false, token: "", problem: null }),
    SaveToken: ($) =>
      $.model.token.trim()
        ? $.evolve({ problem: null }).run(SaveToken.make({ project: $.props.project.id, token: $.model.token.trim() }))
        : $.model,
    SavedToken: ($, { status }) => $.evolve({ status, enteringToken: false, token: "", problem: null }).run(toast("Token saved")),
    Pull: ($) => $.evolve({ problem: null }).run(Pull.make({ project: $.props.project.id })),
    Pulled: ($, { result }) => {
      if (result.conflicts.length > 0) {
        return $.evolve({
          problem: null,
          conflicts: result.conflicts,
          choices: defaultChoices(result.conflicts),
          compare: null,
        })
      }
      return $.evolve({ problem: null, conflicts: [], choices: {}, compare: null }).run(
        Load.make({ project: $.props.project.id }),
        toast(result.applied ? `${plural(result.applied, "file")} pulled from GitHub` : "Already up to date with GitHub"),
      )
    },
    TypedMessage: ($, { value }) => $.evolve({ message: value }),
    Push: ($) =>
      $.model.message.trim()
        ? $.evolve({ problem: null }).run(Push.make({ project: $.props.project.id, message: $.model.message.trim() }))
        : $.model,
    Pushed: ($, { result }) =>
      $.evolve({ problem: null, message: "" }).run(
        Load.make({ project: $.props.project.id }),
        toast(result.pushed ? `Pushed ${result.commit.slice(0, 7)} to GitHub` : "Nothing new to push"),
      ),
    Chose: ($, { path, action }) => $.evolve({ choices: { ...$.model.choices, [path]: action } }),
    Compare: ($, { path }) => $.evolve({ compare: $.model.compare === path ? null : path }),
    ApplyConflicts: ($) =>
      $.evolve({ problem: null }).run(Reconcile.make({ project: $.props.project.id, choices: $.model.choices })),
    Reconciled: ($, { count }) =>
      $.evolve({ problem: null, conflicts: [], choices: {}, compare: null }).run(
        Load.make({ project: $.props.project.id }),
        toast(count ? `${plural(count, "file")} updated from GitHub` : "Nisaba and GitHub agree"),
      ),
    CancelConflicts: ($) => $.evolve({ conflicts: [], choices: {}, compare: null, problem: null }),
    AskDisconnect: ($) => $.evolve({ askingDisconnect: true, problem: null }),
    CancelDisconnect: ($) => $.evolve({ askingDisconnect: false, problem: null }),
    ConfirmDisconnect: ($) => $.evolve({ problem: null }).run(Disconnect.make({ project: $.props.project.id })),
    Disconnected: ($) =>
      $.evolve({
        askingDisconnect: false,
        problem: null,
        status: { connected: false, has_token: false, token_unreadable: false, changes: [] },
        conflicts: [],
        choices: {},
        compare: null,
        message: "",
        token: "",
      }).run(toast("Disconnected from GitHub")),
    Failed: ($, { problem }) => $.evolve({ problem }),
    Close: ($) => $.evolve({}).emit({ _tag: "Closed" }),
  },
  view: (h, m) => {
    const { project } = h.props
    const owner = project.role === "owner"
    const writer = owner || project.role === "editor"

    if (m.askingDisconnect) {
      return confirm(h, {
        key: "git-disconnect",
        title: "Disconnect from GitHub?",
        text: "Your files in Nisaba and on GitHub stay where they are. Nisaba removes its local clone and saved token.",
        action: "Disconnect",
        busy: h.isRunning(Disconnect),
        error: m.problem?.message,
        onConfirm: Message.ConfirmDisconnect(),
        onClose: Message.CancelDisconnect(),
      })
    }

    if (m.conflicts.length > 0) {
      const open = m.conflicts.filter((c) => !m.choices[c.path]).length
      return dialog(h, {
        key: "git-conflicts",
        title: `${plural(m.conflicts.length, "file")} need attention`,
        width: "wide",
        onClose: Message.CancelConflicts(),
        body: [
          m.problem && errorLine(h, m.problem.message),
          h.p.class("mb-3 text-ink-2").children("These files are different in Nisaba and on GitHub. Choose which side to keep for each."),
          h.ul(
            m.conflicts.map((c) =>
              h.li
                .key(c.path)
                .class("border-b border-line py-2.5")
                .children(
                  h.div.class("flex flex-wrap items-center gap-x-3 gap-y-1.5").children(
                    h.span.class("min-w-0 flex-1 basis-60 font-source text-source break-all").children(c.path),
                    tag(h, conflictWords[c.status]),
                    writer &&
                      segmented(h, {
                        key: "side-" + c.path,
                        label: `Keep for ${c.path}`,
                        value: m.choices[c.path] ?? ("" as DiskResolutionAction),
                        items:
                          c.status === "added_on_disk"
                            ? [
                                { value: "use_disk", label: "Add" },
                                { value: "keep_nisaba", label: "Leave out" },
                              ]
                            : c.status === "deleted_on_disk"
                              ? [
                                  { value: "keep_nisaba", label: "Keep" },
                                  { value: "delete", label: "Delete" },
                                ]
                              : [
                                  { value: "keep_nisaba", label: "Nisaba" },
                                  { value: "use_disk", label: "GitHub" },
                                ],
                        onPick: (action) => Message.Chose({ path: c.path, action }),
                      }),
                    c.is_binary
                      ? h.span.class("text-note text-ink-2").children("Not a text file")
                      : button(h, {
                          label: m.compare === c.path ? "Hide" : "Compare",
                          name: `${m.compare === c.path ? "Hide" : "Compare"} ${c.path}`,
                          variant: "quiet",
                          onPress: Message.Compare({ path: c.path }),
                        }),
                  ),
                  m.compare === c.path &&
                    h.div.class("mt-2 grid gap-2 tablet:grid-cols-2").children(
                      ...([
                        ["Nisaba", c.nisaba_text],
                        ["GitHub", c.disk_text],
                      ] as const).map(([side, text]) =>
                        h.section.class("min-w-0").children(
                          h.h3.class("text-note font-bold").children(side),
                          h.pre
                            .class("max-h-64 overflow-auto rounded-control bg-sunken p-2 font-source text-note whitespace-pre-wrap [overflow-wrap:anywhere]")
                            .attrs({ tabindex: "0", role: "region", "aria-label": `${c.path}, ${side}` })
                            .children(text ?? "Not there"),
                        ),
                      ),
                      c.nisaba_text != null &&
                        c.disk_text != null &&
                        h.div.class("max-h-72 overflow-auto rounded-control border border-line tablet:col-span-2").children(
                          diffView(h, { path: c.path, before: c.nisaba_text, after: c.disk_text }),
                        ),
                    ),
                ),
            ),
          ),
          h.p.class("mt-3 text-ink-2").children("Nisaba saves a version first, so you can go back."),
        ],
        footer: [
          button(h, { label: "Back", onPress: Message.CancelConflicts() }),
          button(h, {
            label: "Apply changes",
            variant: "primary",
            onPress: Message.ApplyConflicts(),
            busy: h.isRunning(Reconcile),
            blocked: open ? `Choose a side for ${plural(open, "file")} first.` : undefined,
          }),
        ],
      })
    }

    const busy = h.isRunning(Pull) || h.isRunning(Push) || h.isRunning(Connect) || h.isRunning(SaveToken)
    const locked = m.status?.token_unreadable === true
    const sha = shortCommit(m.status?.last_commit)

    return dialog(h, {
      key: "github-sync",
      title: "GitHub sync",
      width: "wide",
      onClose: Message.Close(),
      body: [
        m.loadProblem && errorLine(h, m.loadProblem.message),
        !m.status && !m.loadProblem && waiting(h, "Checking GitHub connection…"),
        m.status && !m.status.connected &&
          (owner
            ? h.form
                .class("flex flex-col gap-3")
                .on("submit", Message.Connect(), { preventDefault: true })
                .children(
                  h.p.class("text-ink-2").children("Connect a GitHub repository to pull changes into Nisaba and push commits back."),
                  textField(h, {
                    key: "repo-url",
                    label: "Repository URL",
                    value: m.repoUrl,
                    placeholder: "https://github.com/owner/repo",
                    error: at(m.problem, "repo_url"),
                    onUpdate: (value) => Message.TypedRepoUrl({ value }),
                  }),
                  h.div.class("grid gap-3 tablet:grid-cols-2").children(
                    textField(h, {
                      key: "branch",
                      label: "Branch",
                      value: m.branch,
                      placeholder: "main",
                      error: at(m.problem, "branch"),
                      onUpdate: (value) => Message.TypedBranch({ value }),
                    }),
                    textField(h, {
                      key: "subdir",
                      label: "Subdirectory, optional",
                      value: m.subdir,
                      placeholder: "paper",
                      hint: "Leave blank to sync the whole repository.",
                      error: at(m.problem, "subdir"),
                      onUpdate: (value) => Message.TypedSubdir({ value }),
                    }),
                  ),
                  textField(h, {
                    key: "token",
                    label: "GitHub personal access token, optional",
                    type: "password",
                    autocomplete: "new-password",
                    value: m.token,
                    hint: "Needed for private repositories and pushing. A fine-grained PAT needs Contents: Read and write.",
                    error: at(m.problem, "token"),
                    onUpdate: (value) => Message.TypedToken({ value }),
                  }),
                  general(m.problem, "repo_url", "branch", "subdir", "token") && errorLine(h, m.problem!.message),
                  h.div.class("flex justify-end gap-2 pt-1").children(
                    button(h, { label: "Cancel", onPress: Message.Close() }),
                    button(h, {
                      label: "Connect repository",
                      variant: "primary",
                      submit: true,
                      busy: h.isRunning(Connect),
                      blocked: m.repoUrl.trim() ? undefined : "Enter a repository URL first.",
                    }),
                  ),
                )
            : h.p.class("text-ink-2").children("This project is not connected to a GitHub repository. An owner of the project can connect one.")),
        m.status?.connected &&
          h.div.class("flex flex-col gap-4").children(
            h.section.class("rounded-control border border-line bg-sunken p-3").children(
              h.p.class("font-source text-source break-all").children(m.status.repo_url ?? ""),
              h.div.class("mt-2 flex flex-wrap items-center gap-1.5").children(
                m.status.branch && tag(h, m.status.branch),
                m.status.subdir && tag(h, m.status.subdir),
                sha && tag(h, sha),
                tag(h, locked ? "Token needed" : m.status.has_token ? "Token saved" : "No token"),
                owner &&
                  !locked &&
                  !m.enteringToken &&
                  button(h, { label: m.status.has_token ? "Replace token" : "Add token", variant: "quiet", onPress: Message.AskToken(), disabled: busy }),
              ),
              h.p.class("mt-2 text-note text-ink-2").children(
                [
                  m.status.last_synced_at ? `Last synced ${shortDate(m.status.last_synced_at * 1000)}` : "Not synced yet",
                  m.status.in_sync === true
                    ? "Nisaba and GitHub had the same files then."
                    : (m.status.changes?.length ?? 0) > 0
                      ? `${plural(m.status.changes?.length ?? 0, "file")} changed in Nisaba or on GitHub since then.`
                      : null,
                ]
                  .filter(Boolean)
                  .join(". "),
              ),
            ),
            locked &&
              h.p.children(
                "The server's secret key has changed, so it cannot read the saved token. " +
                  (owner ? "Enter a token to pull and push again." : "An owner of the project has to enter a token before anyone can pull or push."),
              ),
            owner &&
              (locked || m.enteringToken) &&
              h.form
                .class("flex flex-col gap-2.5 border-b border-line pb-4")
                .on("submit", Message.SaveToken(), { preventDefault: true })
                .children(
                  textField(h, {
                    key: "new-token",
                    label: "GitHub personal access token",
                    type: "password",
                    autocomplete: "new-password",
                    value: m.token,
                    hint: "A fine-grained token needs Contents: Read and write.",
                    error: at(m.problem, "token"),
                    onUpdate: (value) => Message.TypedToken({ value }),
                  }),
                  h.div.class("flex justify-end gap-2").children(
                    !locked && button(h, { label: "Cancel", onPress: Message.CancelToken() }),
                    button(h, {
                      label: "Save token",
                      variant: "primary",
                      submit: true,
                      busy: h.isRunning(SaveToken),
                      blocked: m.token.trim() ? undefined : "Enter a token first.",
                    }),
                  ),
                ),
            general(m.problem, "token", "message") && errorLine(h, m.problem!.message),
            writer
              ? h.div.class("flex flex-col gap-4").children(
                  h.section.class("flex flex-wrap items-center justify-between gap-2 border-b border-line pb-4").children(
                    h.div.class("min-w-0 flex-1").children(
                      h.h3.class("font-bold").children("Pull from GitHub"),
                      h.p.class("text-note text-ink-2").children("Fetch the latest commits and merge non-conflicting changes into Nisaba."),
                    ),
                    button(h, {
                      label: "Pull from GitHub",
                      onPress: Message.Pull(),
                      busy: h.isRunning(Pull),
                      disabled: locked || (busy && !h.isRunning(Pull)),
                    }),
                  ),
                  h.form
                    .class("flex flex-col gap-2.5")
                    .on("submit", Message.Push(), { preventDefault: true })
                    .children(
                      h.h3.class("font-bold").children("Push to GitHub"),
                      textField(h, {
                        key: "commit-message",
                        label: "Commit message",
                        value: m.message,
                        placeholder: "Update manuscript",
                        maxLength: 500,
                        error: at(m.problem, "message"),
                        onUpdate: (value) => Message.TypedMessage({ value }),
                      }),
                      h.div.class("flex flex-wrap items-center justify-between gap-2 pt-1").children(
                        owner
                          ? button(h, {
                              label: "Disconnect",
                              variant: "danger",
                              onPress: Message.AskDisconnect(),
                              disabled: busy,
                            })
                          : h.span(),
                        button(h, {
                          label: "Push to GitHub",
                          variant: "primary",
                          submit: true,
                          busy: h.isRunning(Push),
                          disabled: locked || (busy && !h.isRunning(Push)),
                          blocked: m.message.trim() ? undefined : "Enter a commit message first.",
                        }),
                      ),
                    ),
                )
              : h.p.class("text-ink-2").children("Only editors and owners can pull from or push to GitHub."),
          ),
      ],
    })
  },
})
