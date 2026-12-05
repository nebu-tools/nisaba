/**
 * The colour theme: the system's choice unless the person picks one. The
 * choice is kept on this device. `data-theme` on the root element carries a
 * picked theme; without it the style sheet follows `prefers-color-scheme`.
 */
import { createSignal } from "solid-js"

export type Theme = "system" | "light" | "dark"
const KEY = "nisaba.theme"

function stored(): Theme {
  try {
    const value = localStorage.getItem(KEY)
    return value === "light" || value === "dark" ? value : "system"
  } catch {
    return "system"
  }
}

const [current, setCurrent] = createSignal<Theme>(stored())
export const theme = current

function apply(value: Theme): void {
  if (value === "system") delete document.documentElement.dataset.theme
  else document.documentElement.dataset.theme = value
}

export function setTheme(value: Theme): void {
  setCurrent(value)
  apply(value)
  try {
    if (value === "system") localStorage.removeItem(KEY)
    else localStorage.setItem(KEY, value)
  } catch {
    // The choice then lasts until the page closes.
  }
}

/** The theme on screen now. */
export function shownTheme(): "light" | "dark" {
  const value = current()
  return value === "system" ? (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light") : value
}

/** Switches between light and dark, starting from what is on screen. */
export function toggleTheme(): void {
  setTheme(shownTheme() === "dark" ? "light" : "dark")
}

apply(current())
