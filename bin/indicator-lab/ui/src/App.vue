<script setup lang="ts">
import EditorWorkspace from './components/EditorWorkspace.vue'
</script>

<template>
  <UApp>
    <main class="app-shell">
      <EditorWorkspace />
    </main>
  </UApp>
</template>

<style>
* {
  box-sizing: border-box;
}

html,
body,
#app {
  width: 100%;
  min-width: 320px;
  min-height: 100%;
  margin: 0;
}

body {
  min-height: 100vh;
  background: var(--app-background);
  color: var(--text-primary);
  font-family:
    Inter, ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
}

.app-shell {
  display: grid;
  min-height: 100dvh;
  place-items: stretch;
  padding: 0;
  background: var(--app-background);
}
</style>
