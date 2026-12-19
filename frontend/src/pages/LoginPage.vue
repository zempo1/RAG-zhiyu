<template>
  <LoginLanding />
</template>

<script setup lang="ts">
import { nextTick, onMounted, watch } from "vue";
import { useRoute } from "vue-router";
import LoginLanding from "../features/landing/LoginLanding.vue";

const route = useRoute();

async function revealHash() {
  if (!route.hash) return;
  await nextTick();
  const id = decodeURIComponent(route.hash.slice(1));
  document.getElementById(id)?.scrollIntoView();
}

onMounted(revealHash);
watch(() => route.hash, revealHash);
</script>
