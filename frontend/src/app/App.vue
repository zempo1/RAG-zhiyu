<template>
  <div v-if="authState.status === 'checking'" class="auth-boot-state" role="status">
    <div class="auth-boot-brand" aria-hidden="true">屿</div>
    <p>正在恢复登录状态…</p>
  </div>
  <RouterView v-else />
</template>

<script setup lang="ts">
import { onMounted, ref, watch } from "vue";
import { RouterView, useRoute, useRouter } from "vue-router";
import { authState, ensureAuthInitialized } from "../utils/auth-session";
import { safePostLoginTarget } from "../router";
import { applyThemePreference } from "../composables/useTheme";

const route = useRoute();
const router = useRouter();
const routerReady = ref(false);
applyThemePreference();

async function syncRouteWithAuth(status: string) {
  if (!routerReady.value) return;
  const current = router.currentRoute.value;
  if (status === "authenticated" && (current.name === "login" || current.name === "root")) {
    const target = safePostLoginTarget(current.query.redirect);
    await router.replace(target ?? { name: "workspace" });
  } else if (status === "anonymous" && current.meta.requiresAuth) {
    await router.replace({ name: "login", query: { redirect: current.fullPath } });
  }
}

watch(
  () => authState.value.status,
  (status) => {
    void syncRouteWithAuth(status);
  },
);

onMounted(async () => {
  try {
    await ensureAuthInitialized();
  } catch {
    /* Startup failure falls through to the normal login page. */
  }
  await router.isReady().catch(() => undefined);
  routerReady.value = true;
  await syncRouteWithAuth(authState.value.status);
});
</script>

<style lang="scss" src="./App.scss"></style>
