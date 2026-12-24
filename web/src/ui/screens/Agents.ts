/** A person's agents: what each may do, its key and how to connect it. Part of the account page. */
import { Effect, Schema } from "effect"
import { Command, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { LIMITS, type Agent, type AgentAccess, type AgentKey, type Project } from "../../api/api.gen"
import { button, checkbox, choices, confirm, errorLine, segmented, textField, waiting } from "../shared/controls"
import { copyText, focusOn, rememberFocus, returnFocus } from "../shared/dom"
import { shortDate } from "../shared/format"
import { announce, failure, toast } from "../shared/notifications"
import { opaque } from "../shared/opaque"
import { at, general, Problem, problem, request } from "../shared/request"

const Clients = Schema.Literals(["claude", "codex", "pi", "other"])
type Client = typeof Clients.Type

/** What to run or fill in so that `client` uses the key. */
export function connection(client: Client, { url, token }: Pick<AgentKey, "url" | "token">): string {
  switch (client) {
    case "claude":
      return `claude mcp add --scope user --transport http nisaba ${url} --header "Authorization: Bearer ${token}"`
    case "codex":
    case "pi":
      return `export NISABA_KEY=${token}\n${client} mcp add nisaba --url ${url} --bearer-token-env-var NISABA_KEY`
    case "other":
      return `${url}\nAuthorization: Bearer ${token}`
  }
}
/** Starts Pi for the agent panel: with the tools of Nisaba and without its own, so the chat reaches nothing else on that computer. */
export function panelCommands({ url, token }: Pick<AgentKey, "url" | "token">): string {
  const base = url.replace(/\/mcp$/, "")
  return [
    `curl -fsSO ${base}/nisaba-pi.js`,
    `export NISABA_KEY=${token}`,
    `pi -ne -nbt -nc -ns -np --no-mcp -e ./nisaba-pi.js --nisaba ${base}`,
  ].join("\n")
}
const hints: Record<Client, string> = {
  claude: "Run this once in a terminal.",
  codex: "Run this in a terminal. NISABA_KEY must also be set whenever Codex runs.",
  pi: "Run this in a terminal. NISABA_KEY must also be set whenever Pi runs. To chat with Pi inside Nisaba, open Agent in a project instead.",
  other: "Any program that speaks MCP over HTTP needs this address and header.",
}
export const accessName: Record<AgentAccess, string> = { suggest: "Comments and suggests", full: "Full access" }

const Message = UiSchema.TaggedEnum({
  Loaded: { agents: opaque<readonly Agent[]>("Agents") },
  LoadedProjects: { projects: opaque<readonly Project[]>("Projects") },
  FailedLoad: { problem: Problem },
  Typed: { value: Schema.String },
  PickedAccess: { value: Schema.Literals(["suggest", "full"]) },
  PickedScope: { value: Schema.Literals(["all", "some"]) },
  Ticked: { id: Schema.String, on: Schema.Boolean },
  Create: {},
  Created: { key: opaque<AgentKey>("AgentKey") },
  Failed: { problem: Problem },
  PickedClient: { value: Clients },
  Copy: {},
  Copied: { done: Schema.Boolean },
  DoneWithKey: {},
  Ask: { agent: Schema.NullOr(opaque<Agent>("Agent")) },
  Revoke: {},
  Revoked: {},
  FailedRevoke: { problem: Problem },
})
const Load = Command.make("LoadAgents", {}, () =>
  request("agents_list", {}, { ok: (agents) => Message.Loaded({ agents }), fail: (problem) => Message.FailedLoad({ problem }) }),
)
const LoadProjects = Command.make("LoadAgentProjects", {}, () =>
  request("projects_list", {}, { ok: (projects) => Message.LoadedProjects({ projects }), fail: (problem) => Message.FailedLoad({ problem }) }),
)
const Create = Command.make(
  "CreateAgent",
  { args: { name: Schema.String, access: Schema.Literals(["suggest", "full"]), projects: Schema.NullOr(Schema.Array(Schema.String)) } },
  ({ name, access, projects }) =>
    request(
      "agent_create",
      { body: { name, access, ...(projects ? { projects: [...projects] } : {}) } },
      { ok: (key) => Message.Created({ key }), fail: (problem) => Message.Failed({ problem }) },
    ),
)
const Revoke = Command.make("RevokeAgent", { args: { id: Schema.String } }, ({ id }) =>
  request("agent_revoke", { params: { agent: id } }, { ok: () => Message.Revoked(), fail: (problem) => Message.FailedRevoke({ problem }) }),
)
const Copy = Command.make("CopyConnection", { args: { text: Schema.String } }, ({ text }) =>
  copyText(text).pipe(Effect.map((done) => Message.Copied({ done }))),
)

export const Agents = Html.component({
  name: "Agents",
  props: Schema.Struct({}),
  model: Schema.Struct({
    agents: Schema.NullOr(opaque<readonly Agent[]>("Agents")),
    projects: opaque<readonly Project[]>("Projects"),
    loadProblem: Schema.NullOr(Problem),
    name: Schema.String,
    access: Schema.Literals(["suggest", "full"]),
    scope: Schema.Literals(["all", "some"]),
    ticked: Schema.Array(Schema.String),
    problem: Schema.NullOr(Problem),
    /** The server gives the key once, so it lasts until the person is done with it. */
    key: Schema.NullOr(opaque<AgentKey>("AgentKey")),
    client: Clients,
    copied: Schema.Boolean,
    asked: Schema.NullOr(opaque<Agent>("Agent")),
  }),
  message: Message,
  events: UiSchema.TaggedEnum({}),
}).make({
  init: ($) =>
    $.set({
      agents: null,
      projects: [],
      loadProblem: null,
      name: "",
      access: "suggest",
      scope: "all",
      ticked: [],
      problem: null,
      key: null,
      client: "claude",
      copied: false,
      asked: null,
    }).run(Load.make(), LoadProjects.make()),
  update: {
    Loaded: ($, { agents }) => $.evolve({ agents, loadProblem: null }),
    LoadedProjects: ($, { projects }) => $.evolve({ projects }),
    FailedLoad: ($, { problem }) => $.evolve({ loadProblem: problem }),
    Typed: ($, { value }) => $.evolve({ name: value }),
    PickedAccess: ($, { value }) => $.evolve({ access: value }),
    PickedScope: ($, { value }) => $.evolve({ scope: value }),
    Ticked: ($, { id, on }) => $.evolve({ ticked: on ? [...$.model.ticked, id] : $.model.ticked.filter((t) => t !== id) }),
    Create: ($) => {
      const { name, access, scope, ticked } = $.model
      if (!name.trim()) return $.evolve({ problem: problem("Give the agent a name.", "name") }).run(focusOn("[data-field=agent-name]"))
      if (scope === "some" && ticked.length === 0) return $.evolve({ problem: problem("Choose at least one project.", "projects") })
      return $.evolve({ problem: null }).run(Create.make({ name: name.trim(), access, projects: scope === "some" ? ticked : null }))
    },
    Created: ($, { key }) =>
      $.evolve({ key, copied: false, name: "", access: "suggest", scope: "all", ticked: [], agents: [key.agent, ...($.model.agents ?? [])] }).run(
        focusOn("#agent-key"),
      ),
    Failed: ($, { problem }) => $.evolve({ problem }),
    PickedClient: ($, { value }) => $.evolve({ client: value, copied: false }),
    Copy: ($) => ($.model.key ? $.evolve({}).run(Copy.make({ text: connection($.model.client, $.model.key) })) : $.model),
    Copied: ($, { done }) =>
      done
        ? $.evolve({ copied: true }).run(announce("Copied."))
        : $.evolve({}).run(failure("The browser did not allow copying", "Select the text and copy it yourself.")),
    DoneWithKey: ($) => $.evolve({ key: null }).run(focusOn("[data-field=agent-name]")),
    Ask: ($, { agent }) => $.evolve({ asked: agent }).run(agent ? rememberFocus() : returnFocus()),
    Revoke: ($) => ($.model.asked ? $.evolve({}).run(Revoke.make({ id: $.model.asked.id })) : $.model),
    Revoked: ($) => {
      const id = $.model.asked?.id
      return $.evolve({
        asked: null,
        agents: $.model.agents?.filter((a) => a.id !== id) ?? null,
        key: $.model.key?.agent.id === id ? null : $.model.key,
      }).run(toast("Agent revoked"), focusOn("[data-field=agent-name]"))
    },
    FailedRevoke: ($, { problem }) => $.evolve({ asked: null }).run(failure(problem.message), returnFocus()),
  },
  view: (h, m) => {
    const projectName = (id: string) => m.projects.find((p) => p.id === id)?.name
    const reach = (a: Agent) => (a.projects ? a.projects.map((id) => projectName(id) ?? "a project you left").join(", ") : "All your projects")
    return h.div.class("flex flex-col gap-3").children(
      h.p
        .class("text-ink-2")
        .children(
          "Connect Claude Code, Codex, Pi or another agent that you run yourself. It reads papers, comments and highlighted text, and works under its own name with at most your rights.",
        ),
      h.p
        .class("text-ink-2")
        .children("The agent uses your own plan or API key with its provider. Nisaba never sees that login. Do not share an agent key: everyone makes their own."),
      m.loadProblem && errorLine(h, m.loadProblem.message),
      m.key &&
        h.div
          .id("agent-key")
          .attrs({ tabindex: "-1", role: "group", "aria-label": `Connect ${m.key.agent.name}` })
          .class("flex flex-col gap-2 rounded-control border border-line-strong bg-raised p-3")
          .children(
            h.p.class("font-bold break-words").children(`Connect ${m.key.agent.name}`),
            h.p.class("text-ink-2").children("The key is shown only now."),
            segmented<typeof Message.Type, Client>(h, {
              key: "client",
              label: "Agent program",
              value: m.client,
              items: [
                { value: "claude", label: "Claude Code" },
                { value: "codex", label: "Codex" },
                { value: "pi", label: "Pi" },
                { value: "other", label: "Other" },
              ],
              onPick: (value) => Message.PickedClient({ value }),
            }),
            h.pre
              .class("rounded-control bg-sunken p-2 font-source text-note break-all whitespace-pre-wrap select-all")
              .children(connection(m.client, m.key)),
            h.p.class("text-note text-ink-2").children(hints[m.client]),
            h.div.class("flex flex-wrap gap-2").children(
              button(h, { label: m.copied ? "Copied" : "Copy", icon: m.copied ? "check" : "link", variant: "primary", onPress: Message.Copy() }),
              button(h, { label: "Done", onPress: Message.DoneWithKey() }),
            ),
          ),
      m.agents === null
        ? !m.loadProblem && waiting(h, "Loading your agents…")
        : m.agents.length > 0 &&
            h.ul.attr("aria-label", "Your agents").children(
              m.agents.map((a) =>
                h.li
                  .key(a.id)
                  .class("flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-line py-2")
                  .children(
                    h.div.class("min-w-0 flex-1").children(
                      h.p.class("font-bold break-words").children(a.name),
                      h.p.class("text-note text-ink-2 break-words").children(`${accessName[a.access]}. ${reach(a)}.`),
                      h.p
                        .class("text-note text-ink-2")
                        .children(a.last_used_at == null ? "Not used yet" : `Last used ${shortDate(a.last_used_at * 1000)}`),
                    ),
                    button(h, { label: "Revoke", name: `Revoke ${a.name}`, variant: "danger", onPress: Message.Ask({ agent: a }) }),
                  ),
              ),
            ),
      h.form
        .class("flex flex-col items-start gap-3")
        .attr("aria-label", "New agent")
        .on("submit", Message.Create(), { preventDefault: true })
        .children(
          h.div.class("w-80 max-w-full").children(
            textField(h, {
              key: "agent-name",
              label: "Name of a new agent",
              value: m.name,
              placeholder: "Claude",
              maxLength: LIMITS.nameMaxChars,
              hint: "Others see it, with your name, next to its comments and edits.",
              error: at(m.problem, "name"),
              onUpdate: (value) => Message.Typed({ value }),
            }),
          ),
          choices<typeof Message.Type, AgentAccess>(h, {
            key: "agent-access",
            label: "What it may do",
            value: m.access,
            items: [
              { value: "suggest", label: accessName.suggest, hint: "People accept or reject every change it proposes." },
              {
                value: "full",
                label: accessName.full,
                hint: "Where you can edit, it can also edit directly, manage files, accept and reject suggestions, and restore versions.",
              },
            ],
            onPick: (value) => Message.PickedAccess({ value }),
          }),
          segmented<typeof Message.Type, "all" | "some">(h, {
            key: "agent-scope",
            label: "Projects it may open",
            value: m.scope,
            items: [
              { value: "all", label: "All my projects" },
              { value: "some", label: "Only some" },
            ],
            onPick: (value) => Message.PickedScope({ value }),
          }),
          m.scope === "some" &&
            h.div.attrs({ role: "group", "aria-label": "Projects" }).children(
              m.projects.length === 0
                ? h.p.class("text-ink-2").children("You have no projects yet.")
                : m.projects.map((p) => checkbox(h, { label: p.name, checked: m.ticked.includes(p.id), onChange: (on) => Message.Ticked({ id: p.id, on }) })),
            ),
          general(m.problem, "name") && errorLine(h, m.problem!.message),
          button(h, { label: "Create agent key", submit: true, busy: h.isRunning(Create) }),
        ),
      m.asked &&
        confirm(h, {
          key: "revoke-agent",
          title: `Revoke ${m.asked.name}?`,
          text: "Its key stops working now. Its comments and suggestions stay.",
          action: "Revoke agent",
          onConfirm: Message.Revoke(),
          onClose: Message.Ask({ agent: null }),
          busy: h.isRunning(Revoke),
        }),
    )
  },
})
