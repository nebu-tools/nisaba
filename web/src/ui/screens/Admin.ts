/** What an administrator looks after: accounts, cached Typst packages, and fonts. */
import { Effect, Schema } from "effect"
import { Command, Head, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { LIMITS, type AdminFonts, type AdminPackages, type CachedPackage, type User } from "../../api/api.gen"
import { button, checkbox, confirm, dialog, errorLine, MenuButton, tag, textField, waiting } from "../shared/controls"
import { copyText, focusOn, rememberFocus, returnFocus } from "../shared/dom"
import { bytes, shortDate } from "../shared/format"
import { heading, page } from "../shared/frame"
import { announce, failure, toast } from "../shared/notifications"
import { opaque } from "../shared/opaque"
import { at, general, Problem, request } from "../shared/request"

const Users = opaque<readonly User[]>("Users")
const Packages = opaque<AdminPackages>("Packages")
const Fonts = opaque<AdminFonts>("Fonts")
const Pack = opaque<CachedPackage>("Package")
const Open = UiSchema.TaggedEnum({
  Add: {},
  DeleteUser: { id: Schema.String, name: Schema.String },
  Link: { name: Schema.String, url: Schema.String, until: Schema.Number },
  DeletePackage: { pack: Pack },
})
const Message = UiSchema.TaggedEnum({
  LoadedUsers: { users: Users },
  LoadedPackages: { packages: Packages },
  LoadedFonts: { fonts: Fonts },
  Failed: { problem: Problem, where: Schema.Literals(["load", "dialog", "package"]) },
  Typed: { field: Schema.Literals(["name", "email", "password", "spec"]), value: Schema.String },
  ToggledAdmin: { on: Schema.Boolean },
  Show: { what: Open },
  Hide: {},
  AddUser: {},
  AddedUser: { name: Schema.String },
  ResetLink: { id: Schema.String, name: Schema.String },
  Confirmed: {},
  Done: { words: Schema.String },
  Copy: { text: Schema.String },
  Copied: { done: Schema.Boolean },
  AddPackage: {},
  AddedPackage: { name: Schema.String },
})
const fail = (where: "load" | "dialog" | "package") => (problem: Problem) => Message.Failed({ problem, where })
const Load = Command.make(
  "LoadAdmin",
  { args: { what: Schema.Literals(["users", "packages", "fonts"]) } },
  ({ what }): Effect.Effect<typeof Message.Type> =>
    what === "users"
      ? request("users_list", {}, { ok: (users) => Message.LoadedUsers({ users }), fail: fail("load") })
      : what === "packages"
        ? request("admin_packages_list", {}, { ok: (packages) => Message.LoadedPackages({ packages }), fail: fail("load") })
        : request("admin_fonts_list", {}, { ok: (fonts) => Message.LoadedFonts({ fonts }), fail: fail("load") }),
)
const AddUser = Command.make(
  "AddUser",
  { args: { name: Schema.String, email: Schema.String, password: Schema.String, is_admin: Schema.Boolean } },
  (body) => request("user_create", { body }, { ok: (u) => Message.AddedUser({ name: u.name }), fail: fail("dialog") }),
)
const DeleteUser = Command.make("DeleteUser", { args: { id: Schema.String, name: Schema.String } }, ({ id, name }) =>
  request("user_delete", { params: { user: id } }, { ok: () => Message.Done({ words: `Deleted the account of ${name}` }), fail: fail("dialog") }),
)
const ResetLink = Command.make("ResetLink", { args: { id: Schema.String, name: Schema.String } }, ({ id, name }) =>
  request(
    "user_reset_link",
    { params: { user: id } },
    {
      ok: (r) => Message.Show({ what: Open.Link({ name, url: new URL(r.url, location.origin).href, until: r.expires_at }) }),
      fail: fail("load"),
    },
  ),
)
const AddPackage = Command.make("AddPackage", { args: { spec: Schema.String } }, (body) =>
  request("admin_package_add", { body }, { ok: (p) => Message.AddedPackage({ name: specOf(p) }), fail: fail("package") }),
)
const DeletePackage = Command.make("DeletePackage", { args: { pack: Pack } }, ({ pack }) =>
  request(
    "admin_package_delete",
    { params: { namespace: pack.namespace, name: pack.name, version: pack.version } },
    { ok: () => Message.Done({ words: `Removed ${specOf(pack)}` }), fail: fail("dialog") },
  ),
)
const Copy = Command.make("CopyReset", { args: { text: Schema.String } }, ({ text }) =>
  copyText(text).pipe(Effect.map((done) => Message.Copied({ done }))),
)
const specOf = (p: CachedPackage) => `@${p.namespace}/${p.name}:${p.version}`
const cell = "border-b border-line py-2 pr-4 align-top break-words"
const headCell = "border-b border-line py-1.5 pr-4 text-note font-normal text-ink-2"

export const Admin = Html.component({
  name: "Admin",
  props: Schema.Struct({ user: opaque<User>("User") }),
  model: Schema.Struct({
    users: Schema.NullOr(Users),
    packages: Schema.NullOr(Packages),
    fonts: Schema.NullOr(Fonts),
    problem: Schema.NullOr(Problem),
    where: Schema.Literals(["load", "dialog", "package"]),
    open: Schema.NullOr(Open),
    name: Schema.String,
    email: Schema.String,
    password: Schema.String,
    isAdmin: Schema.Boolean,
    spec: Schema.String,
    copied: Schema.Boolean,
  }),
  message: Message,
}).make({
  init: ($) =>
    $.set({
      users: null,
      packages: null,
      fonts: null,
      problem: null,
      where: "load",
      open: null,
      name: "",
      email: "",
      password: "",
      isAdmin: false,
      spec: "",
      copied: false,
    }).run(Load.make({ what: "users" }), Load.make({ what: "packages" }), Load.make({ what: "fonts" })),
  head: () => [Head.title("Accounts, Nisaba")],
  update: {
    LoadedUsers: ($, { users }) => $.evolve({ users }),
    LoadedPackages: ($, { packages }) => $.evolve({ packages }),
    LoadedFonts: ($, { fonts }) => $.evolve({ fonts }),
    Failed: ($, { problem, where }) => $.evolve({ problem, where }),
    Typed: ($, { field, value }) => $.evolve({ [field]: value }),
    ToggledAdmin: ($, { on }) => $.evolve({ isAdmin: on }),
    Show: ($, { what }) => $.evolve({ open: what, problem: null, copied: false }).run(rememberFocus()),
    Hide: ($) => $.evolve({ open: null, problem: null }).run(returnFocus()),
    AddUser: ($) =>
      $.evolve({ problem: null }).run(
        AddUser.make({ name: $.model.name.trim(), email: $.model.email.trim(), password: $.model.password, is_admin: $.model.isAdmin }),
      ),
    AddedUser: ($, { name }) =>
      $.evolve({ open: null, name: "", email: "", password: "", isAdmin: false }).run(toast(`Added ${name}`), Load.make({ what: "users" }), returnFocus()),
    ResetLink: ($, { id, name }) => $.evolve({ problem: null }).run(ResetLink.make({ id, name })),
    Confirmed: ($) => {
      const open = $.model.open
      if (Open.guards.DeleteUser(open)) return $.evolve({ problem: null }).run(DeleteUser.make({ id: open.id, name: open.name }))
      if (Open.guards.DeletePackage(open)) return $.evolve({ problem: null }).run(DeletePackage.make({ pack: open.pack }))
      return $.model
    },
    Done: ($, { words }) =>
      $.evolve({ open: null, problem: null }).run(toast(words), Load.make({ what: "users" }), Load.make({ what: "packages" }), returnFocus()),
    Copy: ($, { text }) => $.evolve({}).run(Copy.make({ text })),
    Copied: ($, { done }) =>
      done ? $.evolve({ copied: true }).run(announce("Link copied.")) : $.evolve({}).run(failure("The browser did not allow copying", "Select the address and copy it yourself.")),
    AddPackage: ($) => $.evolve({ problem: null }).run(AddPackage.make({ spec: $.model.spec.trim() })),
    AddedPackage: ($, { name }) => $.evolve({ spec: "" }).run(toast(`Added ${name}`), Load.make({ what: "packages" }), focusOn("[data-field=spec]")),
  },
  view: (h, m) => {
    const shown = (where: "load" | "dialog" | "package") => (m.where === where ? m.problem : null)
    const sectionClass = "border-t border-line py-6"
    return h.div(
      page(h, {
        user: h.props.user,
        current: "admin",
        children: [
          h.div.class("mb-5 flex flex-wrap items-center gap-3").children(
            h.div.class("flex-1").children(heading(h, "Accounts")),
            button(h, { label: "Add account", variant: "primary", onPress: Message.Show({ what: Open.Add() }) }),
          ),
          shown("load") && errorLine(h, m.problem!.message),
          m.users === null
            ? !shown("load") && waiting(h, "Loading the accounts…")
            : h.table.class("mb-8 w-full text-left").children(
                h.caption.class("sr-only").children("Accounts"),
                h.thead(h.tr(["Name", "Email"].map((t) => h.th.class(headCell).attr("scope", "col").children(t)), h.th.class("w-9 border-b border-line").children(h.span.class("sr-only").children("Actions")))),
                h.tbody(
                  m.users.map((u) =>
                    h.tr.key(u.id).children(
                      h.th.class(cell, "font-bold").attr("scope", "row").children(h.span.class("mr-2").children(u.name), u.is_admin && tag(h, "Administrator")),
                      h.td.class(cell, "break-all").children(u.email),
                      h.td.class("border-b border-line py-1.5 text-right").children(
                        MenuButton(h, {
                          key: "menu",
                          props: {
                            label: `Actions for ${u.name}`,
                            icon: "more",
                            iconOnly: true,
                            align: "end",
                            items: [
                              { value: "reset", label: "Create password-reset link" },
                              ...(u.id === h.props.user.id ? [] : [{ value: "delete", label: "Delete account", danger: true, line: true }]),
                            ],
                          },
                          onEmit: {
                            Picked: ({ value }) =>
                              value === "reset"
                                ? Message.ResetLink({ id: u.id, name: u.name })
                                : Message.Show({ what: Open.DeleteUser({ id: u.id, name: u.name }) }),
                          },
                        }),
                      ),
                    ),
                  ),
                ),
              ),
          h.section.class(sectionClass).attr("aria-labelledby", "packages").children(
            h.h2.id("packages").class("font-paper text-title font-semibold").children("Typst packages"),
            m.packages === null
              ? waiting(h, "Loading the packages…")
              : h.div(
                  h.p
                    .class("mb-3 text-ink-2 break-words")
                    .children(
                      m.packages.download_enabled
                        ? `Papers fetch missing packages from ${m.packages.registry}. A package added here also works offline.`
                        : "This server does not download packages by itself. Papers can use the ones listed here.",
                    ),
                  h.form
                    .class("mb-3 flex flex-wrap items-end gap-2")
                    .on("submit", Message.AddPackage(), { preventDefault: true })
                    .children(
                      h.div.class("w-80 max-w-full").children(
                        textField(h, {
                          key: "spec",
                          label: "Package",
                          value: m.spec,
                          placeholder: "@preview/cetz:0.3.4",
                          error: shown("package")?.message,
                          onUpdate: (value) => Message.Typed({ field: "spec", value }),
                        }),
                      ),
                      button(h, { label: "Add package", submit: true, busy: h.isRunning(AddPackage) }),
                    ),
                  m.packages.packages.length === 0
                    ? h.p.class("text-ink-2").children("No packages yet.")
                    : h.ul(
                        m.packages.packages.map((p) =>
                          h.li
                            .key(specOf(p))
                            .class("flex items-center gap-3 border-b border-line py-1.5")
                            .children(
                              h.span.class("min-w-0 flex-1 font-source text-source break-all").children(specOf(p)),
                              h.span.class("text-note text-ink-2").children(bytes(p.size)),
                              button(h, {
                                label: "Remove",
                                name: `Remove ${specOf(p)}`,
                                variant: "quiet",
                                small: true,
                                onPress: Message.Show({ what: Open.DeletePackage({ pack: p }) }),
                              }),
                            ),
                        ),
                      ),
                ),
          ),
          h.section.class(sectionClass).attr("aria-labelledby", "fonts").children(
            h.h2.id("fonts").class("font-paper text-title font-semibold").children("Fonts"),
            m.fonts === null
              ? waiting(h, "Loading the fonts…")
              : h.div(
                  h.p.class("mb-2 text-ink-2").children("Put font files into the fonts folder of the server's data directory and restart it. Every paper can use them."),
                  m.fonts.custom.length === 0
                    ? h.p.class("text-ink-2").children("No fonts of your own yet.")
                    : h.ul(
                        m.fonts.custom.map((f) =>
                          h.li
                            .class("flex flex-wrap gap-x-3 border-b border-line py-1.5")
                            .children(h.span.class("font-bold").children(f.family), h.span.class("flex-1 text-ink-2").children(`${f.weight}, ${f.style}`), h.span.class("text-note text-ink-2 break-all").children(f.file)),
                        ),
                      ),
                  h.details.class("mt-3").children(
                    h.summary.class("cursor-default text-accent").children(`${new Set(m.fonts.bundled.map((f) => f.family)).size} families come with Nisaba`),
                    h.p.class("pt-1 text-ink-2").children([...new Set(m.fonts.bundled.map((f) => f.family))].join(", ")),
                  ),
                ),
          ),
        ],
      }),
      m.open &&
        Open.match(m.open, {
          Add: () =>
            dialog(h, {
              key: "add",
              title: "Add account",
              width: "narrow",
              onClose: Message.Hide(),
              body: [
                h.form
                  .class("flex flex-col gap-4")
                  .on("submit", Message.AddUser(), { preventDefault: true })
                  .children(
                    textField(h, { key: "name", label: "Name", value: m.name, maxLength: LIMITS.nameMaxChars, error: at(shown("dialog"), "name"), onUpdate: (value) => Message.Typed({ field: "name", value }) }),
                    textField(h, { key: "email", label: "Email", type: "email", value: m.email, error: at(shown("dialog"), "email"), onUpdate: (value) => Message.Typed({ field: "email", value }) }),
                    textField(h, {
                      key: "password",
                      label: "First password",
                      type: "password",
                      value: m.password,
                      autocomplete: "new-password",
                      hint: "They change it after signing in.",
                      error: at(shown("dialog"), "password"),
                      onUpdate: (value) => Message.Typed({ field: "password", value }),
                    }),
                    checkbox(h, {
                      label: "Administrator",
                      hint: "Manages accounts, packages and fonts. Gives no access to projects.",
                      checked: m.isAdmin,
                      onChange: (on) => Message.ToggledAdmin({ on }),
                    }),
                    general(shown("dialog"), "name", "email", "password") && errorLine(h, m.problem!.message),
                  ),
              ],
              footer: [
                button(h, { label: "Cancel", onPress: Message.Hide() }),
                button(h, { label: "Add account", variant: "primary", onPress: Message.AddUser(), busy: h.isRunning(AddUser) }),
              ],
            }),
          DeleteUser: ({ name }) =>
            confirm(h, {
              key: "delete-user",
              title: `Delete the account of ${name}?`,
              text: "They are signed out and leave every project. Their comments and edits stay.",
              action: "Delete account",
              onConfirm: Message.Confirmed(),
              onClose: Message.Hide(),
              busy: h.isRunning(DeleteUser),
              error: shown("dialog")?.message,
            }),
          DeletePackage: ({ pack }) =>
            confirm(h, {
              key: "delete-package",
              title: `Remove ${specOf(pack)}?`,
              text: "Papers that use it need to fetch it again.",
              action: "Remove package",
              onConfirm: Message.Confirmed(),
              onClose: Message.Hide(),
              busy: h.isRunning(DeletePackage),
              error: shown("dialog")?.message,
            }),
          Link: ({ name, url, until }) =>
            dialog(h, {
              key: "link",
              title: `Password-reset link for ${name}`,
              onClose: Message.Hide(),
              body: [
                h.p(`Send this to ${name}. It works once, until ${shortDate(until * 1000)}, and is not shown again.`),
                h.p.class("my-3 rounded-control bg-sunken p-2 font-source text-source break-all select-all").children(url),
              ],
              footer: [
                button(h, { label: "Close", onPress: Message.Hide() }),
                button(h, { label: m.copied ? "Copied" : "Copy link", icon: m.copied ? "check" : "link", variant: "primary", onPress: Message.Copy({ text: url }) }),
              ],
            }),
        }),
    )
  },
})
