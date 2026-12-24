/** Who can open the project: share links first, then the people in it. */
import { Effect, Schema } from "effect"
import { Command, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { LIMITS, type Invitation, type Member, type Project, type Role, type ShareLink, type ShareRole } from "../../api/api.gen"
import { button, confirm, dialog, errorLine, SelectField, textField, waiting } from "../shared/controls"
import { copyText, focusOn } from "../shared/dom"
import { plural, roleName, shareRoleName, shortDate } from "../shared/format"
import { announce, failure, toast } from "../shared/notifications"
import { opaque } from "../shared/opaque"
import { at, general, Problem, request } from "../shared/request"

const Links = opaque<readonly ShareLink[]>("ShareLinks")
const Members = opaque<readonly Member[]>("Members")
const Invites = opaque<readonly Invitation[]>("Invitations")
const Asked = UiSchema.TaggedEnum({
  Revoke: { id: Schema.String, guests: Schema.Number },
  Remove: { id: Schema.String, name: Schema.String, self: Schema.Boolean },
  RevokeInvite: { id: Schema.String },
})
const Message = UiSchema.TaggedEnum({
  LoadedLinks: { links: Links },
  LoadedMembers: { members: Members },
  LoadedInvites: { invites: Invites },
  FailedLoad: { problem: Problem },
  TypedLabel: { value: Schema.String },
  PickedLinkRole: { value: Schema.String },
  CreateLink: {},
  CreatedLink: { link: opaque<ShareLink>("ShareLink") },
  Copy: { key: Schema.String, text: Schema.String },
  Copied: { key: Schema.String, done: Schema.Boolean },
  CopyFaded: {},
  Ask: { what: Asked },
  Cancel: {},
  Confirmed: {},
  Done: { words: Schema.String, left: Schema.Boolean },
  TypedEmail: { value: Schema.String },
  PickedMemberRole: { value: Schema.String },
  AddMember: {},
  AddedMember: { name: Schema.String },
  CreateInvite: {},
  CreatedInvite: { id: Schema.String, url: Schema.String },
  ChangeRole: { id: Schema.String, role: Schema.String },
  Failed: { problem: Problem, form: Schema.Literals(["link", "member", "none"]) },
  ToggledRoles: {},
  Close: {},
})
const fail = (form: "link" | "member" | "none") => (problem: Problem) => Message.Failed({ problem, form })

const Load = Command.make("LoadShare", { args: { project: Schema.String, what: Schema.Literals(["links", "members", "invites"]) } }, ({ project, what }): Effect.Effect<typeof Message.Type> => {
  const params = { project }
  const failed = (problem: Problem) => Message.FailedLoad({ problem })
  if (what === "links") return request("share_links_list", { params }, { ok: (links) => Message.LoadedLinks({ links }), fail: failed })
  if (what === "members") return request("members_list", { params }, { ok: (members) => Message.LoadedMembers({ members }), fail: failed })
  return request("invitations_list", { params }, { ok: (invites) => Message.LoadedInvites({ invites }), fail: failed })
})
const CreateLink = Command.make("CreateLink", { args: { project: Schema.String, role: Schema.String, label: Schema.String } }, ({ project, role, label }) =>
  request(
    "share_link_create",
    { params: { project }, body: { role: role as ShareRole, ...(label ? { label } : {}) } },
    { ok: (link) => Message.CreatedLink({ link }), fail: fail("link") },
  ),
)
const AddMember = Command.make("AddMember", { args: { project: Schema.String, role: Schema.String, email: Schema.String } }, ({ project, role, email }) =>
  request(
    "member_add",
    { params: { project }, body: { role: role as Role, email } },
    { ok: (m) => Message.AddedMember({ name: m.name }), fail: fail("member") },
  ),
)
const CreateInvite = Command.make("CreateInvite", { args: { project: Schema.String, role: Schema.String } }, ({ project, role }) =>
  request(
    "invitation_create",
    { params: { project }, body: { role: role as Role } },
    { ok: (i) => Message.CreatedInvite({ id: i.id, url: i.url }), fail: fail("member") },
  ),
)
const ChangeRole = Command.make("ChangeRole", { args: { project: Schema.String, user: Schema.String, role: Schema.String } }, ({ project, user, role }) =>
  request(
    "member_update",
    { params: { project, user }, body: { role: role as Role } },
    { ok: (m) => Message.Done({ words: `${m.name} is now ${roleName[m.role].toLowerCase()}.`, left: false }), fail: fail("none") },
  ),
)
const RunAsked = Command.make("RunAsked", { args: { project: Schema.String, what: Asked } }, ({ project, what }) =>
  Asked.match(what, {
    Revoke: ({ id }) =>
      request("share_link_revoke", { params: { project, link: id } }, { ok: () => Message.Done({ words: "Link revoked.", left: false }), fail: fail("none") }),
    Remove: ({ id, name, self }) =>
      request(
        "member_remove",
        { params: { project, user: id } },
        { ok: () => Message.Done({ words: self ? "You left the project." : `${name} removed.`, left: self }), fail: fail("none") },
      ),
    RevokeInvite: ({ id }) =>
      request(
        "invitation_revoke",
        { params: { project, invitation: id } },
        { ok: () => Message.Done({ words: "Invitation revoked.", left: false }), fail: fail("none") },
      ),
  }),
)
const Copy = Command.make("CopyLink", { args: { key: Schema.String, text: Schema.String } }, ({ key, text }) =>
  copyText(text).pipe(Effect.map((done) => Message.Copied({ key, done }))),
)
const Fade = Command.make("CopyFade", { mode: "switch" }, () => Effect.sleep("2 seconds").pipe(Effect.as(Message.CopyFaded())))
const linkUrl = (token: string) => `${location.origin}/s/${token}`
const absolute = (url: string) => new URL(url, location.origin).href
const memberRoles = (["editor", "commenter", "viewer", "owner"] as const).map((value) => ({ value, label: roleName[value] }))

const abilities = [
  ["Read, copy and export", "viewer"],
  ["Comment and suggest edits", "commenter"],
  ["Edit files, accept and reject", "editor"],
  ["Restore versions", "editor"],
  ["Share, change roles, rename", "owner"],
  ["Delete the project", "owner"],
] as const
const rank: Record<Role, number> = { viewer: 0, commenter: 1, editor: 2, owner: 3 }

export const ShareModal = Html.component({
  name: "ShareModal",
  props: Schema.Struct({ project: opaque<Project>("Project"), me: Schema.String }),
  model: Schema.Struct({
    links: Schema.NullOr(Links),
    members: Schema.NullOr(Members),
    invites: Invites,
    /** Invitation addresses are shown by the server once, so they last as long as this dialog. */
    urls: opaque<Readonly<Record<string, string>>>("InviteUrls"),
    loadProblem: Schema.NullOr(Problem),
    label: Schema.String,
    linkRole: Schema.String,
    email: Schema.String,
    memberRole: Schema.String,
    problem: Schema.NullOr(Problem),
    problemIn: Schema.Literals(["link", "member", "none"]),
    copied: Schema.NullOr(Schema.String),
    asked: Schema.NullOr(Asked),
    roles: Schema.Boolean,
  }),
  message: Message,
  events: UiSchema.TaggedEnum({ Closed: {}, Left: {} }),
}).make({
  init: ($) => {
    const project = $.props.project.id
    const start = $.set({
      links: null,
      members: null,
      invites: [],
      urls: {},
      loadProblem: null,
      label: "",
      linkRole: "commenter",
      email: "",
      memberRole: "editor",
      problem: null,
      problemIn: "none",
      copied: null,
      asked: null,
      roles: false,
    }).run(Load.make({ project, what: "members" }))
    return $.props.project.role === "owner" ? start.run(Load.make({ project, what: "links" }), Load.make({ project, what: "invites" })) : start
  },
  update: {
    LoadedLinks: ($, { links }) => $.evolve({ links }),
    LoadedMembers: ($, { members }) => $.evolve({ members }),
    LoadedInvites: ($, { invites }) => $.evolve({ invites }),
    FailedLoad: ($, { problem }) => $.evolve({ loadProblem: problem }),
    TypedLabel: ($, { value }) => $.evolve({ label: value }),
    PickedLinkRole: ($, { value }) => $.evolve({ linkRole: value }),
    CreateLink: ($) => $.evolve({ problem: null }).run(CreateLink.make({ project: $.props.project.id, role: $.model.linkRole, label: $.model.label.trim() })),
    CreatedLink: ($, { link }) =>
      $.evolve({ links: [link, ...($.model.links ?? [])], label: "" }).run(...(link.token ? [Copy.make({ key: link.id, text: linkUrl(link.token) })] : [])),
    Copy: ($, { key, text }) => $.evolve({}).run(Copy.make({ key, text })),
    Copied: ($, { key, done }) =>
      done
        ? $.evolve({ copied: key }).run(Fade.make(), announce("Link copied."))
        : $.evolve({}).run(failure("The browser did not allow copying", "Select the address and copy it yourself.")),
    CopyFaded: ($) => $.evolve({ copied: null }),
    Ask: ($, { what }) => $.evolve({ asked: what, problem: null }),
    Cancel: ($) => $.evolve({ asked: null, problem: null }).run(focusOn("[data-share-new] button")),
    Confirmed: ($) => ($.model.asked ? $.evolve({}).run(RunAsked.make({ project: $.props.project.id, what: $.model.asked })) : $.model),
    Done: ($, { words, left }) => {
      const project = $.props.project.id
      const next = $.evolve({ asked: null, problem: null }).run(toast(words))
      if (left) return next.emit({ _tag: "Left" })
      const reload = next.run(Load.make({ project, what: "members" }))
      return $.props.project.role === "owner" ? reload.run(Load.make({ project, what: "links" }), Load.make({ project, what: "invites" })) : reload
    },
    TypedEmail: ($, { value }) => $.evolve({ email: value }),
    PickedMemberRole: ($, { value }) => $.evolve({ memberRole: value }),
    AddMember: ($) =>
      $.model.email.trim()
        ? $.evolve({ problem: null }).run(AddMember.make({ project: $.props.project.id, role: $.model.memberRole, email: $.model.email.trim() }))
        : $.evolve({}).run(CreateInvite.make({ project: $.props.project.id, role: $.model.memberRole })),
    AddedMember: ($, { name }) =>
      $.evolve({ email: "" }).run(Load.make({ project: $.props.project.id, what: "members" }), announce(`${name} added.`)),
    CreateInvite: ($) => $.evolve({ problem: null }).run(CreateInvite.make({ project: $.props.project.id, role: $.model.memberRole })),
    CreatedInvite: ($, { id, url }) =>
      $.evolve({ urls: { ...$.model.urls, [id]: absolute(url) } }).run(
        Load.make({ project: $.props.project.id, what: "invites" }),
        Copy.make({ key: id, text: absolute(url) }),
      ),
    ChangeRole: ($, { id, role }) => $.evolve({}).run(ChangeRole.make({ project: $.props.project.id, user: id, role })),
    Failed: ($, { problem, form }) => {
      const next = $.evolve({ problem, problemIn: form })
      return form === "none" && !$.model.asked ? next.run(failure(problem.message)) : next
    },
    ToggledRoles: ($) => $.evolve({ roles: !$.model.roles }),
    Close: ($) => $.evolve({}).emit({ _tag: "Closed" }),
  },
  view: (h, m) => {
    const { project, me } = h.props
    const owner = project.role === "owner"
    const owners = m.members?.filter((p) => p.role === "owner").length ?? 0
    const copyLabel = (key: string, words: string) => (m.copied === key ? "Copied" : words)
    const rowClass = "flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-line py-2"
    if (m.asked) {
      const words = Asked.match(m.asked, {
        Revoke: ({ guests }) => ({
          title: "Revoke this link?",
          text: `${guests ? `${plural(guests, "guest")} who joined with it lose${guests === 1 ? "s" : ""} access now. Their comments stay.` : "Nobody has joined with it yet."}`,
          action: "Revoke link",
        }),
        Remove: ({ name, self }) =>
          self
            ? { title: `Leave "${project.name}"?`, text: "You lose access now. An owner can add you again.", action: "Leave project" }
            : { title: `Remove ${name}?`, text: "They lose access now. Their comments and edits stay.", action: "Remove member" },
        RevokeInvite: () => ({ title: "Revoke this invitation?", text: "The link in it stops working.", action: "Revoke invitation" }),
      })
      return confirm(h, {
        key: "ask",
        ...words,
        onConfirm: Message.Confirmed(),
        onClose: Message.Cancel(),
        busy: h.isRunning(RunAsked),
        error: m.problem?.message,
      })
    }
    return dialog(h, {
      key: "share",
      title: owner ? `Share "${project.name}"` : `People in "${project.name}"`,
      width: "wide",
      onClose: Message.Close(),
      body: [
        m.loadProblem && errorLine(h, m.loadProblem.message),
        owner &&
          h.section
            .class("mb-4")
            .attr("aria-labelledby", "share-links")
            .children(
              h.h3.id("share-links").class("font-bold").children("Share links"),
              h.p.class("text-ink-2").children("Anyone with a link can join with just a name. No account needed."),
              h.form
                .class("my-2.5 flex flex-wrap items-end gap-2")
                .attr("data-share-new", "")
                .on("submit", Message.CreateLink(), { preventDefault: true })
                .children(
                  SelectField(h, {
                    key: "link-role",
                    props: {
                      label: "New link",
                      value: m.linkRole,
                      items: (["commenter", "viewer", "editor"] as const).map((value) => ({ value, label: shareRoleName[value] })),
                    },
                    onEmit: { Picked: ({ value }) => Message.PickedLinkRole({ value }) },
                  }),
                  h.div.class("min-w-40 flex-1").children(
                    textField(h, {
                      key: "link-label",
                      label: "Label, optional",
                      value: m.label,
                      placeholder: "For reviewers",
                      maxLength: LIMITS.shareLabelMaxChars,
                      onUpdate: (value) => Message.TypedLabel({ value }),
                    }),
                  ),
                  button(h, { label: "Create link", submit: true, variant: "primary", busy: h.isRunning(CreateLink) }),
                ),
              m.linkRole === "editor" && h.p.class("text-note text-warn").children("Anyone who gets this link can change the paper."),
              m.problemIn === "link" && m.problem && errorLine(h, m.problem.message),
              m.links === null
                ? !m.loadProblem && waiting(h, "Loading the links…")
                : m.links.length === 0
                  ? h.p.class("text-ink-2").children("No links yet.")
                  : h.ul(
                      m.links.map((l) =>
                        h.li
                          .key(l.id)
                          .class(rowClass)
                          .children(
                            h.div.class("min-w-0 flex-1").children(
                              h.p(
                                h.span.class("font-bold").children(shareRoleName[l.role]),
                                h.span.class("text-ink-2").children(", " + plural(l.guest_count, "guest")),
                              ),
                              l.token
                                ? h.p.class("truncate font-source text-note text-ink-2 select-all").children(linkUrl(l.token))
                                : h.p.class("text-note text-ink-2").children("This link still works, but its address can no longer be shown. Make a new one to share it again."),
                              h.p
                                .class("text-note text-ink-2 break-words")
                                .children([l.label, `${l.label ? "made" : "Made"} ${shortDate(l.created_at * 1000)}${l.created_by_name ? " by " + l.created_by_name : ""}`].filter(Boolean).join(", ")),
                            ),
                            l.token && button(h, {
                              label: copyLabel(l.id, "Copy"),
                              name: `${copyLabel(l.id, "Copy")}, link ${l.label ?? shareRoleName[l.role]}`,
                              icon: m.copied === l.id ? "check" : "link",
                              onPress: Message.Copy({ key: l.id, text: linkUrl(l.token) }),
                            }),
                            button(h, {
                              label: "Revoke",
                              name: `Revoke link ${l.label ?? shareRoleName[l.role]}`,
                              variant: "danger",
                              onPress: Message.Ask({ what: Asked.Revoke({ id: l.id, guests: l.guest_count }) }),
                            }),
                          ),
                      ),
                    ),
            ),
        h.section.attr("aria-labelledby", "share-members").children(
          h.h3.id("share-members").class("font-bold").attr("tabindex", "-1").children("Members"),
          owner &&
            h.form
              .class("my-2.5 flex flex-wrap items-end gap-2")
              .on("submit", Message.AddMember(), { preventDefault: true })
              .children(
                h.div.class("min-w-48 flex-1").children(
                  textField(h, {
                    key: "email",
                    label: "Email of an account",
                    type: "email",
                    value: m.email,
                    error: m.problemIn === "member" ? at(m.problem, "email") : null,
                    onUpdate: (value) => Message.TypedEmail({ value }),
                  }),
                ),
                SelectField(h, {
                  key: "member-role",
                  props: { label: "Role", value: m.memberRole, items: memberRoles },
                  onEmit: { Picked: ({ value }) => Message.PickedMemberRole({ value }) },
                }),
                button(h, { label: "Add", submit: true, busy: h.isRunning(AddMember), ...(m.email.trim() ? {} : { blocked: "Enter an email first." }) }),
                button(h, { label: "Create invite link", icon: "link", onPress: Message.CreateInvite(), busy: h.isRunning(CreateInvite) }),
              ),
          m.problemIn === "member" && general(m.problem, "email") && errorLine(h, m.problem!.message),
          m.members === null
            ? !m.loadProblem && waiting(h, "Loading the members…")
            : h.ul(
                m.members.filter((p) => p.agent !== "gone").map((p) => {
                  const self = p.user_id === me
                  const last = p.role === "owner" && owners === 1
                  return h.li
                    .key(p.user_id)
                    .class(rowClass)
                    .children(
                      h.div.class("min-w-0 flex-1").children(
                        h.p.class("font-bold break-words").children(p.name + (self ? " (you)" : "")),
                        h.p
                          .class("text-note text-ink-2 break-words")
                          .children(p.agent ? "Agent" : p.is_guest ? (p.share_link_label ? `Guest, "${p.share_link_label}"` : "Guest") : p.email),
                      ),
                      owner && !p.is_guest && !p.agent
                        ? SelectField(h, {
                            key: "role",
                            props: {
                              label: `role of ${p.name}`,
                              hideLabel: true,
                              value: p.role,
                              items: memberRoles,
                              disabled: last,
                              ...(last ? { hint: "A project needs an owner.", quiet: true } : {}),
                            },
                            onEmit: { Picked: ({ value }) => Message.ChangeRole({ id: p.user_id, role: value }) },
                          })
                        : h.span.class("text-ink-2").children(roleName[p.role]),
                      !p.is_guest &&
                        !p.agent &&
                        !last &&
                        (owner || self) &&
                        button(h, {
                          label: self ? "Leave" : "Remove",
                          name: self ? "Leave project" : `Remove ${p.name}`,
                          variant: "quiet",
                          onPress: Message.Ask({ what: Asked.Remove({ id: p.user_id, name: p.name, self }) }),
                        }),
                    )
                }),
                m.invites
                  .filter((i) => i.status === "valid")
                  .map((i) =>
                    h.li
                      .key("invite-" + i.id)
                      .class(rowClass)
                      .children(
                        h.div.class("min-w-0 flex-1").children(
                          h.p.class("font-bold").children("Invitation"),
                          h.p
                            .class("text-note text-ink-2")
                            .children(`${roleName[i.role]}, works once, until ${shortDate(i.expires_at * 1000)}`),
                          m.urls[i.id] !== undefined && h.p.class("truncate font-source text-note select-all").children(m.urls[i.id]!),
                        ),
                        m.urls[i.id] !== undefined &&
                          button(h, { label: copyLabel(i.id, "Copy invite"), icon: "link", onPress: Message.Copy({ key: i.id, text: m.urls[i.id]! }) }),
                        button(h, { label: "Revoke", name: "Revoke invitation", variant: "quiet", onPress: Message.Ask({ what: Asked.RevokeInvite({ id: i.id }) }) }),
                      ),
                  ),
              ),
          h.div.class("mt-3 pb-1").children(
            h.button
              .class("rounded-control text-accent underline underline-offset-2")
              .attrs({ type: "button", "aria-expanded": m.roles ? "true" : "false" })
              .on("click", Message.ToggledRoles())
              .children("What each role can do"),
            m.roles &&
              h.div.class("mt-2 overflow-x-auto").attrs({ tabindex: "0", role: "region", "aria-label": "What each role can do" }).children(
                h.table.class("w-full text-left").children(
                  h.thead(h.tr(h.th.class("py-1 pr-3 font-bold").attr("scope", "col").children("Action"), (["viewer", "commenter", "editor", "owner"] as const).map((r) => h.th.class("px-2 font-bold").attr("scope", "col").children(roleName[r])))),
                  h.tbody(
                    abilities.map(([what, least]) =>
                      h.tr.class("border-t border-line").children(
                        h.th.class("py-1 pr-3 font-normal").attr("scope", "row").children(what),
                        (["viewer", "commenter", "editor", "owner"] as const).map((r) => h.td.class("px-2").children(rank[r] >= rank[least] ? "Yes" : "No")),
                      ),
                    ),
                  ),
                ),
              ),
          ),
        ),
      ],
    })
  },
})
