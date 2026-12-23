/** A person's own settings. Each section saves by itself. */
import { Effect, Schema } from "effect"
import { Command, Head, UiSchema, type View } from "effect/ui"
import { Html } from "effect/ui/html"
import { LIMITS, type User } from "../../api/api.gen"
import { loadPrefs, savePrefs, type Prefs } from "../../workspace/prefs"
import { applyAppearance } from "../shared/appearance"
import { button, checkbox, confirm, errorLine, segmented, textField } from "../shared/controls"
import { focusOn, rememberFocus, returnFocus } from "../shared/dom"
import { heading, page } from "../shared/frame"
import { failure, toast } from "../shared/notifications"
import { opaque } from "../shared/opaque"
import { editorPrefs, stepper, themePrefs } from "../shared/PrefsForm"
import { at, general, Problem, problem, request } from "../shared/request"

const PrefsSchema = opaque<Prefs>("Prefs")
const Message = UiSchema.TaggedEnum({
  Typed: { field: Schema.Literals(["name", "current", "next"]), value: Schema.String },
  SaveName: {},
  SavedName: {},
  SavePassword: {},
  SavedPassword: {},
  Failed: { problem: Problem, form: Schema.Literals(["name", "password", "session"]) },
  Changed: { prefs: PrefsSchema },
  Stored: { ok: Schema.Boolean },
  SignOut: {},
  AskEverywhere: { open: Schema.Boolean },
  SignOutEverywhere: {},
  SignedOut: {},
})
const SaveName = Command.make("SaveName", { args: { name: Schema.String } }, (body) =>
  request("account_update", { body }, { ok: () => Message.SavedName(), fail: (problem) => Message.Failed({ problem, form: "name" }) }),
)
const SavePassword = Command.make("SavePassword", { args: { current: Schema.String, next: Schema.String } }, ({ current, next }) =>
  request(
    "password_change",
    { body: { current_password: current, new_password: next } },
    { ok: () => Message.SavedPassword(), fail: (problem) => Message.Failed({ problem, form: "password" }) },
  ),
)
const SignOut = Command.make("SignOut", { args: { everywhere: Schema.Boolean } }, ({ everywhere }) =>
  request(
    everywhere ? "logout_everywhere" : "logout",
    {},
    { ok: () => Message.SignedOut(), fail: (problem) => Message.Failed({ problem, form: "session" }) },
  ),
)
const Store = Command.make("StorePrefs", { args: { prefs: PrefsSchema }, mode: "queue" }, ({ prefs }) =>
  Effect.sync(() => {
    applyAppearance(prefs)
    return Message.Stored({ ok: savePrefs(prefs) })
  }),
)
const section = <M, C extends View.Children<M>>(h: Html.H<M>, id: string, title: string, children: C) =>
  h.section
    .class("flex flex-col gap-3 border-t border-line py-6")
    .attr("aria-labelledby", id)
    .children(h.h2.id(id).class("font-paper text-title font-semibold").children(title), ...children)

export const Account = Html.component({
  name: "Account",
  props: Schema.Struct({ user: opaque<User>("User") }),
  model: Schema.Struct({
    name: Schema.String,
    current: Schema.String,
    next: Schema.String,
    problem: Schema.NullOr(Problem),
    form: Schema.Literals(["name", "password", "session"]),
    prefs: PrefsSchema,
    asking: Schema.Boolean,
  }),
  message: Message,
  events: UiSchema.TaggedEnum({ Entered: {} }),
}).make({
  init: ($) => ({ name: $.props.user.name, current: "", next: "", problem: null, form: "name", prefs: loadPrefs(), asking: false }),
  head: () => [Head.title("Account, Nisaba")],
  update: {
    Typed: ($, { field, value }) => $.evolve({ [field]: value }),
    SaveName: ($) => $.evolve({ problem: null }).run(SaveName.make({ name: $.model.name.trim() })),
    SavedName: ($) => $.evolve({}).run(toast("Name saved")).emit({ _tag: "Entered" }),
    SavePassword: ($) =>
      $.model.next.length < LIMITS.passwordMinChars
        ? $.evolve({ problem: problem(`A password has at least ${LIMITS.passwordMinChars} characters.`, "new_password"), form: "password" }).run(
            focusOn("[data-field=next]"),
          )
        : $.evolve({ problem: null }).run(SavePassword.make({ current: $.model.current, next: $.model.next })),
    SavedPassword: ($) => $.evolve({ current: "", next: "" }).run(toast("Password changed", "Every other session has ended.")),
    Failed: ($, { problem, form }) => {
      const next = $.evolve({ problem, form, asking: false })
      return form === "session" ? next.run(failure(problem.message)) : next.run(focusOn("main [aria-invalid=true]|main [role=alert]"))
    },
    Changed: ($, { prefs }) => $.evolve({ prefs }).run(Store.make({ prefs })),
    Stored: ($, { ok }) => (ok ? $.model : $.evolve({}).run(failure("This browser does not keep settings", "They last until you close the page."))),
    SignOut: ($) => $.evolve({}).run(SignOut.make({ everywhere: false })),
    AskEverywhere: ($, { open }) => $.evolve({ asking: open }).run(open ? rememberFocus() : returnFocus()),
    SignOutEverywhere: ($) => $.evolve({}).run(SignOut.make({ everywhere: true })),
    SignedOut: ($) => $.evolve({ asking: false }).emit({ _tag: "Entered" }),
  },
  view: (h, m) => {
    const { user } = h.props
    const change = (prefs: Prefs) => Message.Changed({ prefs })
    const shown = (form: "name" | "password") => (m.form === form ? m.problem : null)
    return h.div(
      page(h, {
        user,
        current: "account",
        narrow: true,
        children: [
          h.div.class("mb-6").children(heading(h, "Account"), h.p.class("text-ink-2").children(user.email)),
          section(h, "profile", "Profile", [
            h.form
              .class("flex flex-col items-start gap-3")
              .on("submit", Message.SaveName(), { preventDefault: true })
              .children(
                h.div.class("w-80 max-w-full").children(
                  textField(h, {
                    key: "name",
                    label: "Name",
                    value: m.name,
                    autocomplete: "name",
                    maxLength: LIMITS.nameMaxChars,
                    hint: "Others see it next to your comments and edits.",
                    error: at(shown("name"), "name"),
                    onUpdate: (value) => Message.Typed({ field: "name", value }),
                  }),
                ),
                general(shown("name"), "name") && errorLine(h, m.problem!.message),
                button(h, { label: "Save name", submit: true, busy: h.isRunning(SaveName) }),
              ),
          ]),
          section(h, "password", "Password", [
            h.form
              .class("flex flex-col items-start gap-3")
              .on("submit", Message.SavePassword(), { preventDefault: true })
              .children(
                h.div.class("flex w-80 max-w-full flex-col gap-3").children(
                  textField(h, {
                    key: "current",
                    label: "Current password",
                    type: "password",
                    value: m.current,
                    autocomplete: "current-password",
                    error: shown("password")?.code === "wrong_credentials" ? m.problem!.message : at(shown("password"), "current_password"),
                    onUpdate: (value) => Message.Typed({ field: "current", value }),
                  }),
                  textField(h, {
                    key: "next",
                    label: "New password",
                    type: "password",
                    value: m.next,
                    autocomplete: "new-password",
                    hint: `At least ${LIMITS.passwordMinChars} characters. Every other session ends.`,
                    error: at(shown("password"), "new_password"),
                    onUpdate: (value) => Message.Typed({ field: "next", value }),
                  }),
                ),
                shown("password")?.code !== "wrong_credentials" &&
                  general(shown("password"), "current_password", "new_password") &&
                  errorLine(h, m.problem!.message),
                button(h, { label: "Change password", submit: true, busy: h.isRunning(SavePassword) }),
              ),
          ]),
          section(h, "appearance", "Appearance", [...themePrefs(h, m.prefs, change), ...editorPrefs(h, m.prefs, change)]),
          section(h, "reading", "Reading", [
            h.div.class("flex flex-wrap items-center justify-between gap-2").children(
              h.span.attr("aria-hidden", "true").children("Open papers as"),
              segmented<typeof Message.Type, Prefs["previewMode"]>(h, {
                key: "mode",
                label: "Open papers as",
                value: m.prefs.previewMode,
                items: [
                  { value: "pages", label: "Pages" },
                  { value: "text", label: "Text" },
                ],
                onPick: (previewMode) => change({ ...m.prefs, previewMode }),
              }),
            ),
            stepper(h, {
              label: "Text view size",
              value: m.prefs.textViewFontSize,
              min: 14,
              max: 28,
              unit: "px",
              onChange: (textViewFontSize) => change({ ...m.prefs, textViewFontSize }),
            }),
            checkbox(h, {
              label: "Describe marks while reading",
              hint: 'For screen readers. Text view says "inserted" and "end insertion" around each comment and edit.',
              checked: m.prefs.srMarkBoundaries,
              onChange: (srMarkBoundaries) => change({ ...m.prefs, srMarkBoundaries }),
            }),
            h.p.class("text-note text-ink-2").children("These settings are kept on this device."),
          ]),
          section(h, "sessions", "Sessions", [
            h.div.class("flex flex-wrap gap-2").children(
              button(h, { label: "Sign out", onPress: Message.SignOut(), busy: h.isRunning(SignOut) }),
              button(h, { label: "Sign out everywhere", variant: "danger", onPress: Message.AskEverywhere({ open: true }) }),
            ),
          ]),
        ],
      }),
      m.asking &&
        confirm(h, {
          key: "everywhere",
          title: "Sign out everywhere?",
          text: "This ends every session of your account, on this device too. Changes that are not saved yet stay unsent.",
          action: "Sign out everywhere",
          onConfirm: Message.SignOutEverywhere(),
          onClose: Message.AskEverywhere({ open: false }),
          busy: h.isRunning(SignOut),
        }),
    )
  },
})
