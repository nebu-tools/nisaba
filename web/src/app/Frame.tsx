/**
 * The frame of every screen but the workspace: the name of the product, the
 * way to the other screens, and the account menu.
 */
import { Show, type JSX } from "solid-js"
import { follow, navigate, route } from "./router"
import { currentUser, serverUnreachable, signOut } from "./session"
import { shownTheme, toggleTheme } from "./theme"
import { Icon, Menu } from "./ui"

export function Frame(props: { children: JSX.Element; narrow?: boolean }): JSX.Element {
  const user = currentUser
  return (
    <div class="frame">
      <header class="frame-head">
        <a class="wordmark" href="/" onClick={follow}>
          Nisaba
        </a>
        <Show when={user()}>
          {(u) => (
            <nav class="frame-nav" aria-label="Screens">
              <a href="/" aria-current={route().screen === "projects" ? "page" : undefined} onClick={follow}>
                Projects
              </a>
              <Show when={u().is_admin}>
                <a href="/admin" aria-current={route().screen === "admin" ? "page" : undefined} onClick={follow}>
                  Accounts
                </a>
              </Show>
            </nav>
          )}
        </Show>
        <span class="grow" />
        <button type="button" class="ghost square" aria-label={shownTheme() === "dark" ? "Use the light theme" : "Use the dark theme"} title="Switch theme" onClick={toggleTheme}>
          <Icon name={shownTheme() === "dark" ? "sun" : "moon"} />
        </button>
        <Show when={user()}>
          {(u) => (
            <Menu
              label={`Account of ${u().name}`}
              title="Account"
              align="right"
              class="ghost account-button"
              items={[
                { label: "Account", run: () => navigate("/account") },
                { label: "Sign out", run: () => void signOut().catch(() => {}), disabled: serverUnreachable() },
              ]}
            >
              <Icon name="person" />
              <span class="account-name">{u().name}</span>
            </Menu>
          )}
        </Show>
      </header>
      <Show when={serverUnreachable()}>
        <p class="strip warn" role="status">
          The server cannot be reached. You see what this device holds. This page tries again by itself.
        </p>
      </Show>
      <main class={props.narrow ? "screen narrow" : "screen"}>{props.children}</main>
    </div>
  )
}
