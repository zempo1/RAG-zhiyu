import { createRouter, createWebHistory, type RouteRecordRaw } from "vue-router";
import { authState, ensureAuthInitialized } from "../utils/auth-session";

declare module "vue-router" {
  interface RouteMeta {
    requiresAuth?: boolean;
    guestOnly?: boolean;
  }
}

const EmptyPage = { render: () => null };

/** Only same-origin workspace paths are accepted as post-login destinations. */
export function safePostLoginTarget(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  if (
    value === "/workspace" ||
    value.startsWith("/workspace?") ||
    value.startsWith("/workspace#")
  )
    return value;
  return undefined;
}

const routes: RouteRecordRaw[] = [
  { path: "/", name: "root", component: EmptyPage },
  {
    path: "/login",
    name: "login",
    component: () => import("../pages/LoginPage.vue"),
    meta: { guestOnly: true },
  },
  {
    path: "/workspace",
    name: "workspace",
    component: () => import("../pages/WorkspacePage.vue"),
    meta: { requiresAuth: true },
  },
  { path: "/:pathMatch(.*)*", redirect: "/" },
];

const router = createRouter({
  history: createWebHistory(import.meta.env.BASE_URL),
  routes,
  scrollBehavior(to, _from, savedPosition) {
    if (savedPosition) return savedPosition;
    if (to.hash) return false;
    return { top: 0 };
  },
});

router.beforeEach(async (to) => {
  const status = authState.value.status;
  if (status === "checking") {
    if (to.meta.requiresAuth) {
      try {
        await ensureAuthInitialized();
      } catch {
        /* Fall through to the normal login page. */
      }
      if (authState.value.status === "authenticated") return true;
      return { name: "login", query: { redirect: to.fullPath } };
    }
    void ensureAuthInitialized().catch(() => undefined);
    if (to.name === "root") return { name: "login", hash: to.hash };
    return true;
  }
  const authenticated = status === "authenticated";
  if (to.name === "root")
    return authenticated ? { name: "workspace" } : { name: "login", hash: to.hash };
  if (to.meta.requiresAuth && !authenticated)
    return { name: "login", query: { redirect: to.fullPath } };
  if (to.meta.guestOnly && authenticated)
    return safePostLoginTarget(to.query.redirect) ?? { name: "workspace" };
  return true;
});

export default router;
