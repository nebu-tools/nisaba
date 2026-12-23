/** The screens for people who are not signed in: setup, sign in, invitation, password reset, and a share link. */
import { Effect, Schema } from "effect"
import { Command, Head, UiSchema, type View } from "effect/ui"
import { Html } from "effect/ui/html"
import { LIMITS, type InvitationInfo, type PasswordResetInfo, type Session, type ShareLinkPublicInfo } from "../../api/api.gen"
import { Go, Routes } from "../Router"
import { button, errorLine, link, textField, waiting } from "../shared/controls"
import { focusOn } from "../shared/dom"
import { roleSentence } from "../shared/format"
import { column } from "../shared/frame"
import { opaque } from "../shared/opaque"
import { at, general, Problem, problem, request } from "../shared/request"

const SessionProp = opaque<Session>("Session")
/** Who is signed in changed: the app asks the server again. */
const Entered = UiSchema.TaggedEnum({ Entered: {} })
const form = <M, C extends View.Children<M>>(h: Html.H<M>, submit: M, ...children: C) =>
  h.form.class("flex flex-col gap-4").attr("novalidate", "").on("submit", submit, { preventDefault: true }).children(...children)
const shortPassword = `A password has at least ${LIMITS.passwordMinChars} characters.`
const firstError = focusOn("main [aria-invalid=true]|main [role=alert]")

// ---- Setup -------------------------------------------------------------------

const SetupMessage = UiSchema.TaggedEnum({
  Typed: { field: Schema.Literals(["code", "name", "email", "password"]), value: Schema.String },
  Submitted: {},
  Done: {},
  Failed: { problem: Problem },
})
const RunSetup = Command.make(
  "Setup",
  { args: { code: Schema.String, name: Schema.String, email: Schema.String, password: Schema.String } },
  ({ code, name, email, password }) =>
    request(
      "setup",
      { body: { name, email, password, ...(code ? { setup_code: code } : {}) } },
      { ok: () => SetupMessage.Done(), fail: (p) => SetupMessage.Failed({ problem: p }) },
    ),
)
export const Setup = Html.component({
  name: "Setup",
  props: Schema.Struct({ codeNeeded: Schema.Boolean }),
  model: Schema.Struct({
    code: Schema.String,
    name: Schema.String,
    email: Schema.String,
    password: Schema.String,
    problem: Schema.NullOr(Problem),
  }),
  message: SetupMessage,
  events: Entered,
}).make({
  init: () => ({ code: "", name: "", email: "", password: "", problem: null }),
  head: () => [Head.title("Set up Nisaba")],
  update: {
    Typed: ($, { field, value }) => $.evolve({ [field]: value }),
    Submitted: ($) =>
      $.model.password.length < LIMITS.passwordMinChars
        ? $.evolve({ problem: problem(shortPassword, "password") }).run(firstError)
        : $.evolve({ problem: null }).run(
            RunSetup.make({ code: $.model.code.trim(), name: $.model.name.trim(), email: $.model.email.trim(), password: $.model.password }),
          ),
    Done: ($) => $.evolve({}).emit(Entered.Entered()),
    Failed: ($, { problem }) => $.evolve({ problem: problem.code === "wrong_setup_code" ? { ...problem, field: "setup_code" } : problem }).run(firstError),
  },
  view: (h, m) =>
    column(h, {
      title: "Set up Nisaba",
      children: [
        h.p("The first account is the administrator. It can make accounts for others."),
        form(
          h,
          SetupMessage.Submitted(),
          h.props.codeNeeded &&
            textField(h, {
              key: "code",
              label: "Setup code",
              value: m.code,
              hint: "The server printed it to its log when it started.",
              error: at(m.problem, "setup_code"),
              onUpdate: (value) => SetupMessage.Typed({ field: "code", value }),
            }),
          textField(h, {
            key: "name",
            label: "Name",
            value: m.name,
            autocomplete: "name",
            error: at(m.problem, "name"),
            onUpdate: (value) => SetupMessage.Typed({ field: "name", value }),
          }),
          textField(h, {
            key: "email",
            label: "Email",
            type: "email",
            value: m.email,
            autocomplete: "username",
            error: at(m.problem, "email"),
            onUpdate: (value) => SetupMessage.Typed({ field: "email", value }),
          }),
          textField(h, {
            key: "password",
            label: "Password",
            type: "password",
            value: m.password,
            autocomplete: "new-password",
            hint: `At least ${LIMITS.passwordMinChars} characters.`,
            error: at(m.problem, "password"),
            onUpdate: (value) => SetupMessage.Typed({ field: "password", value }),
          }),
          general(m.problem, "setup_code", "name", "email", "password") && errorLine(h, m.problem!.message),
          h.div(button(h, { label: "Create administrator account", submit: true, variant: "primary", busy: h.isRunning(RunSetup) })),
        ),
      ],
    }),
})

// ---- Sign in -----------------------------------------------------------------

const SignInMessage = UiSchema.TaggedEnum({
  Typed: { field: Schema.Literals(["email", "password"]), value: Schema.String },
  Submitted: {},
  Done: {},
  Failed: { problem: Problem },
})
const LogIn = Command.make("LogIn", { args: { email: Schema.String, password: Schema.String } }, (body) =>
  request("login", { body }, { ok: () => SignInMessage.Done(), fail: (p) => SignInMessage.Failed({ problem: p }) }),
)
export const SignIn = Html.component({
  name: "SignIn",
  model: Schema.Struct({ email: Schema.String, password: Schema.String, problem: Schema.NullOr(Problem) }),
  message: SignInMessage,
  events: Entered,
}).make({
  init: () => ({ email: "", password: "", problem: null }),
  head: () => [Head.title("Sign in, Nisaba")],
  update: {
    Typed: ($, { field, value }) => $.evolve({ [field]: value }),
    Submitted: ($) => $.evolve({ problem: null }).run(LogIn.make({ email: $.model.email.trim(), password: $.model.password })),
    Done: ($) => $.evolve({}).emit(Entered.Entered()),
    Failed: ($, { problem }) => $.evolve({ problem }).run(firstError),
  },
  view: (h, m) =>
    column(h, {
      title: "Sign in",
      children: [
        form(
          h,
          SignInMessage.Submitted(),
          textField(h, {
            key: "email",
            label: "Email",
            type: "email",
            value: m.email,
            autocomplete: "username",
            onUpdate: (value) => SignInMessage.Typed({ field: "email", value }),
          }),
          textField(h, {
            key: "password",
            label: "Password",
            type: "password",
            value: m.password,
            autocomplete: "current-password",
            onUpdate: (value) => SignInMessage.Typed({ field: "password", value }),
          }),
          m.problem && errorLine(h, m.problem.message),
          h.div(button(h, { label: "Sign in", submit: true, variant: "primary", busy: h.isRunning(LogIn) })),
        ),
        h.p.class("text-ink-2").children("Forgot your password? An administrator of this server can send you a link to set a new one."),
      ],
    }),
})

// ---- Invitation ----------------------------------------------------------------

const InviteMessage = UiSchema.TaggedEnum({
  Loaded: { info: opaque<InvitationInfo>("InvitationInfo") },
  Missing: { problem: Problem },
  Typed: { field: Schema.Literals(["email", "name", "password"]), value: Schema.String },
  Switched: {},
  Submitted: {},
  Joined: { project: Schema.String },
  Failed: { problem: Problem },
})
const LoadInvite = Command.make("LoadInvite", { args: { token: Schema.String } }, ({ token }) =>
  request("invitation_get", { params: { token } }, { ok: (info) => InviteMessage.Loaded({ info }), fail: (p) => InviteMessage.Missing({ problem: p }) }),
)
const Accept = Command.make(
  "AcceptInvite",
  {
    args: {
      token: Schema.String,
      mode: Schema.Literals(["register", "login", "signed-in"]),
      email: Schema.String,
      name: Schema.String,
      password: Schema.String,
    },
  },
  ({ token, mode, email, name, password }) =>
    request(
      "invitation_accept",
      { params: { token }, body: mode === "signed-in" ? {} : { mode, email, password, ...(mode === "register" ? { name } : {}) } },
      { ok: (r) => InviteMessage.Joined({ project: r.project_id }), fail: (p) => InviteMessage.Failed({ problem: p }) },
    ),
)
const may = { owner: "to own", editor: "to edit", commenter: "to comment on", viewer: "to read" } as const
export const Invite = Html.component({
  name: "Invite",
  props: Schema.Struct({ token: Schema.String, session: SessionProp }),
  model: Schema.Struct({
    info: Schema.NullOr(opaque<InvitationInfo>("InvitationInfo")),
    missing: Schema.NullOr(Problem),
    register: Schema.Boolean,
    email: Schema.String,
    name: Schema.String,
    password: Schema.String,
    problem: Schema.NullOr(Problem),
  }),
  message: InviteMessage,
  events: Entered,
}).make({
  init: ($) =>
    $.set({ info: null, missing: null, register: true, email: "", name: "", password: "", problem: null }).run(LoadInvite.make({ token: $.props.token })),
  head: () => [Head.title("Invitation, Nisaba")],
  update: {
    Loaded: ($, { info }) => $.evolve({ info }),
    Missing: ($, { problem }) => $.evolve({ missing: problem }),
    Typed: ($, { field, value }) => $.evolve({ [field]: value }),
    Switched: ($) => $.evolve({ register: !$.model.register, problem: null }),
    Submitted: ($) => {
      const { register, email, name, password } = $.model
      const mode = $.props.session.user ? "signed-in" : register ? "register" : "login"
      if (mode === "register" && password.length < LIMITS.passwordMinChars) return $.evolve({ problem: problem(shortPassword, "password") }).run(firstError)
      return $.evolve({ problem: null }).run(Accept.make({ token: $.props.token, mode, email: email.trim(), name: name.trim(), password }))
    },
    Joined: ($, { project }) => $.evolve({}).run(Go.Workspace.replace({ params: { id: project } }).pipe(Command.asNoop)).emit(Entered.Entered()),
    Failed: ($, { problem }) => $.evolve({ problem }).run(firstError),
  },
  view: (h, m) => {
    const user = h.props.session.user
    if (m.missing || (m.info && m.info.status !== "valid"))
      return column(h, {
        title: "This invitation no longer works",
        children: [
          h.p(
            m.info?.status === "used"
              ? "It has already been used. Ask the person who sent it for a new one."
              : m.info?.status === "expired"
                ? "It has expired. Ask the person who sent it for a new one."
                : (m.missing?.message ?? ""),
          ),
          h.p(link(h, { href: Routes.Projects.href(), label: "Go to Nisaba" })),
        ],
      })
    if (!m.info) return column(h, { title: "Invitation", children: [waiting(h, "Loading the invitation…")] })
    const busy = h.isRunning(Accept)
    return column(h, {
      title: m.info.project_name,
      paper: true,
      children: [
        h.p(`You are invited ${may[m.info.role]} this project.`),
        user
          ? form(
              h,
              InviteMessage.Submitted(),
              m.problem && errorLine(h, m.problem.message),
              h.div(button(h, { label: `Join as ${user.name}`, submit: true, variant: "primary", busy })),
            )
          : form(
              h,
              InviteMessage.Submitted(),
              m.register &&
                textField(h, {
                  key: "name",
                  label: "Name",
                  value: m.name,
                  autocomplete: "name",
                  error: at(m.problem, "name"),
                  onUpdate: (value) => InviteMessage.Typed({ field: "name", value }),
                }),
              textField(h, {
                key: "email",
                label: "Email",
                type: "email",
                value: m.email,
                autocomplete: "username",
                error: at(m.problem, "email"),
                onUpdate: (value) => InviteMessage.Typed({ field: "email", value }),
              }),
              textField(h, {
                key: "password",
                label: "Password",
                type: "password",
                value: m.password,
                autocomplete: m.register ? "new-password" : "current-password",
                hint: m.register ? `At least ${LIMITS.passwordMinChars} characters.` : undefined,
                error: at(m.problem, "password"),
                onUpdate: (value) => InviteMessage.Typed({ field: "password", value }),
              }),
              general(m.problem, "name", "email", "password") && errorLine(h, m.problem!.message),
              h.div.class("flex flex-wrap items-center gap-2").children(
                button(h, { label: m.register ? "Create account and join" : "Sign in and join", submit: true, variant: "primary", busy }),
                button(h, { label: m.register ? "I have an account" : "I need an account", variant: "quiet", onPress: InviteMessage.Switched() }),
              ),
            ),
      ],
    })
  },
})

// ---- Password reset ---------------------------------------------------------------

const ResetMessage = UiSchema.TaggedEnum({
  Loaded: { info: opaque<PasswordResetInfo>("PasswordResetInfo") },
  Missing: { problem: Problem },
  Typed: { value: Schema.String },
  Submitted: {},
  Done: {},
  Failed: { problem: Problem },
})
const LoadReset = Command.make("LoadReset", { args: { token: Schema.String } }, ({ token }) =>
  request("password_reset_get", { params: { token } }, { ok: (info) => ResetMessage.Loaded({ info }), fail: (p) => ResetMessage.Missing({ problem: p }) }),
)
const RunReset = Command.make("Reset", { args: { token: Schema.String, password: Schema.String } }, ({ token, password }) =>
  request(
    "password_reset_complete",
    { params: { token }, body: { password } },
    { ok: () => ResetMessage.Done(), fail: (p) => ResetMessage.Failed({ problem: p }) },
  ),
)
export const ResetPassword = Html.component({
  name: "ResetPassword",
  props: Schema.Struct({ token: Schema.String }),
  model: Schema.Struct({ user: Schema.NullOr(Schema.String), missing: Schema.NullOr(Problem), password: Schema.String, problem: Schema.NullOr(Problem) }),
  message: ResetMessage,
  events: Entered,
}).make({
  init: ($) => $.set({ user: null, missing: null, password: "", problem: null }).run(LoadReset.make({ token: $.props.token })),
  head: () => [Head.title("New password, Nisaba")],
  update: {
    Loaded: ($, { info }) => $.evolve({ user: info.user_name }),
    Missing: ($, { problem }) => $.evolve({ missing: problem }),
    Typed: ($, { value }) => $.evolve({ password: value }),
    Submitted: ($) =>
      $.model.password.length < LIMITS.passwordMinChars
        ? $.evolve({ problem: problem(shortPassword, "password") }).run(firstError)
        : $.evolve({ problem: null }).run(RunReset.make({ token: $.props.token, password: $.model.password })),
    Done: ($) => $.evolve({}).run(Go.Projects.replace().pipe(Command.asNoop)).emit(Entered.Entered()),
    Failed: ($, { problem }) => $.evolve({ problem }).run(firstError),
  },
  view: (h, m) =>
    m.missing
      ? column(h, {
          title: "This link no longer works",
          children: [h.p(m.missing.message), h.p(link(h, { href: Routes.Projects.href(), label: "Sign in" }))],
        })
      : m.user === null
        ? column(h, { title: "New password", children: [waiting(h, "Checking the link…")] })
        : column(h, {
            title: "Set a new password",
            children: [
              h.p(`For ${m.user}. This signs you out everywhere else.`),
              form(
                h,
                ResetMessage.Submitted(),
                textField(h, {
                  key: "password",
                  label: "New password",
                  type: "password",
                  value: m.password,
                  autocomplete: "new-password",
                  hint: `At least ${LIMITS.passwordMinChars} characters.`,
                  error: at(m.problem, "password"),
                  onUpdate: (value) => ResetMessage.Typed({ value }),
                }),
                general(m.problem, "password") && errorLine(h, m.problem!.message),
                h.div(button(h, { label: "Set password and sign in", submit: true, variant: "primary", busy: h.isRunning(RunReset) })),
              ),
            ],
          }),
})

// ---- Share link -------------------------------------------------------------------

const NAME_KEY = "nisaba.guest-name"
const rememberedName = () => {
  try {
    return localStorage.getItem(NAME_KEY) ?? ""
  } catch {
    return ""
  }
}
const GuestMessage = UiSchema.TaggedEnum({
  Loaded: { info: opaque<ShareLinkPublicInfo>("ShareLinkPublicInfo") },
  Missing: { problem: Problem },
  Typed: { name: Schema.String },
  AskedOtherName: {},
  Submitted: {},
  Joined: { project: Schema.String },
  Failed: { problem: Problem },
})
const LoadShare = Command.make("LoadShare", { args: { token: Schema.String } }, ({ token }) =>
  request("share_link_get", { params: { token } }, { ok: (info) => GuestMessage.Loaded({ info }), fail: (p) => GuestMessage.Missing({ problem: p }) }),
)
const Join = Command.make("JoinShare", { args: { token: Schema.String, name: Schema.String } }, ({ token, name }) =>
  Effect.sync(() => {
    try {
      localStorage.setItem(NAME_KEY, name)
    } catch {
      /* The name is typed again next time. */
    }
  }).pipe(
    Effect.andThen(
      request(
        "share_link_join",
        { params: { token }, body: { name } },
        { ok: (r) => GuestMessage.Joined({ project: r.project_id }), fail: (p) => GuestMessage.Failed({ problem: p }) },
      ),
    ),
  ),
)
export const GuestShareLink = Html.component({
  name: "GuestShareLink",
  props: Schema.Struct({ token: Schema.String, session: SessionProp }),
  model: Schema.Struct({
    info: Schema.NullOr(opaque<ShareLinkPublicInfo>("ShareLinkPublicInfo")),
    missing: Schema.NullOr(Problem),
    name: Schema.String,
    otherName: Schema.Boolean,
    problem: Schema.NullOr(Problem),
  }),
  message: GuestMessage,
  events: Entered,
}).make({
  init: ($) =>
    $.set({ info: null, missing: null, name: rememberedName(), otherName: false, problem: null }).run(LoadShare.make({ token: $.props.token })),
  head: ({ model }) => [Head.title(model.info ? `${model.info.project_name}, Nisaba` : "Shared paper, Nisaba")],
  update: {
    Loaded: ($, { info }) =>
      // Someone who joined before goes straight in.
      $.props.session.guest?.project_id === info.project_id
        ? $.evolve({ info }).run(Go.Workspace.replace({ params: { id: info.project_id } }).pipe(Command.asNoop))
        : $.evolve({ info }).run(focusOn("[data-field=name]|main button")),
    Missing: ($, { problem }) => $.evolve({ missing: problem }),
    Typed: ($, { name }) => $.evolve({ name }),
    AskedOtherName: ($) => $.evolve({ otherName: true }).run(focusOn("[data-field=name]")),
    Submitted: ($) => {
      const user = $.props.session.user
      const name = (user && !$.model.otherName ? user.name : $.model.name).trim()
      if (!name) return $.evolve({ problem: problem("Enter a name, so the authors know who writes.", "name") }).run(firstError)
      return $.evolve({ problem: null }).run(Join.make({ token: $.props.token, name: [...name].slice(0, LIMITS.guestNameMaxChars).join("") }))
    },
    // The address with the secret leaves the history here.
    Joined: ($, { project }) => $.evolve({}).run(Go.Workspace.replace({ params: { id: project } }).pipe(Command.asNoop)).emit(Entered.Entered()),
    Failed: ($, { problem }) => $.evolve({ problem }).run(firstError),
  },
  view: (h, m) => {
    if (m.missing)
      return column(h, {
        title: "Shared paper",
        children: [
          h.p(m.missing.code === "not_found" ? "This link no longer works. Ask the person who sent it for a new one." : m.missing.message),
          h.p(link(h, { href: Routes.Projects.href(), label: "Sign in" })),
        ],
      })
    if (!m.info) return column(h, { title: "Shared paper", children: [waiting(h, "Opening the link…")] })
    const user = h.props.session.user
    const own = user && !m.otherName
    const busy = h.isRunning(Join)
    return column(h, {
      title: m.info.project_name,
      paper: true,
      children: [
        h.p(`${m.info.shared_by_name ?? "Someone"} shared this paper with you.`, h.br, roleSentence[m.info.role]),
        form(
          h,
          GuestMessage.Submitted(),
          !own &&
            textField(h, {
              key: "name",
              label: "Your name",
              value: m.name,
              autocomplete: "name",
              maxLength: LIMITS.guestNameMaxChars,
              hint: "The authors see this next to your comments.",
              error: at(m.problem, "name"),
              onUpdate: (name) => GuestMessage.Typed({ name }),
            }),
          general(m.problem, own ? "" : "name") && errorLine(h, m.problem!.message),
          h.div.class("flex flex-wrap gap-2").children(
            button(h, { label: own ? `Join as ${user.name}` : "Open the paper", submit: true, variant: "primary", busy }),
            own && button(h, { label: "Use a different name", variant: "quiet", onPress: GuestMessage.AskedOtherName() }),
          ),
        ),
        !user && h.p("Have an account? ", link(h, { href: Routes.Projects.href(), label: "Sign in" })),
      ],
    })
  },
})
