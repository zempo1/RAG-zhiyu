import { readonly, ref } from "vue";

export type Theme = "light" | "dark";
const storageKey = "islet.theme";
let preference: Theme | undefined;
try {
  const saved = localStorage.getItem(storageKey);
  if (saved === "light" || saved === "dark") preference = saved;
} catch {
  // The theme remains usable when storage is unavailable.
}
const current = ref<Theme>(preference ?? "light");
export const theme = readonly(current);

function apply(mode: Theme) {
  const root = document.documentElement;
  root.dataset.theme = mode;
  root.classList.toggle("dark", mode === "dark");
  // 内联样式优先于任何第三方样式表，避免阅读器引入的 pdf_viewer.css
  // （:root { color-scheme: light dark }）让页面跟随系统深色。
  root.style.colorScheme = mode;
  current.value = mode;
}

export function applyThemePreference() {
  apply(preference ?? "light");
}

export function setTheme(mode: Theme) {
  preference = mode;
  apply(mode);
  try {
    localStorage.setItem(storageKey, mode);
  } catch {
    // Keep the current in-memory preference for the session.
  }
}
