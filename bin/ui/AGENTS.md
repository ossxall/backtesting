# Agent Instructions

- Use Nuxt UI components from the installed `@nuxt/ui` package for UI elements whenever a suitable component exists; avoid building equivalent controls from scratch.
- Consult the [Nuxt UI components documentation](https://ui.nuxt.com/docs/components) to verify component names, props, slots, events, and usage before implementing or changing components.
- Follow the installed Nuxt UI version and this project's Vue + Vite setup. Do not assume Nuxt-specific APIs or examples work unchanged.
- Use custom markup and styles only when no suitable Nuxt UI component is available, and keep them consistent with the existing UI.
- Use the typography tokens defined in `src/assets/typography.css` when building or changing UI. Prefer the existing font-size, line-height, weight, and letter-spacing tokens over hard-coded typography values.
