# Spec: Fibonacci Spacing Scale and UI Symmetry

**Status:** Implemented; pending visual review in a browser  
**Scope:** Spacing and alignment system for `bin/ui`.

## 1. Context

Before this spec was applied, the UI documented measurements but had no global
spacing scale. Values such as 3, 8, 9, 12, 14, 16, 18, 24, and 28 px coexisted,
along with chart- and editor-specific exceptions.

This spec defines how **spacing between elements and insets** are standardized
with a Fibonacci-derived scale, and clarifies what symmetry means for each
component family. The sequence is not applied to every dimension: bar heights,
chart sizes, typography, radii, breakpoints, and interactive hit areas have
their own functional requirements.

## 2. Goals

- Give components a recognizable, reusable spacing rhythm.
- Balance left/right and top/bottom margins and insets where the component's
  function does not require asymmetry.
- Preserve the density and visual hierarchy of a backtesting tool.
- Ensure responsive layouts can reduce or rearrange content without
  misaligning controls or breaking alignment.
- Keep the palette, typography, trading semantics, and functional behavior
  unchanged.

## 3. Fibonacci spacing scale

Use the Fibonacci sequence multiplied by a 2 px base unit:

`2 × (1, 1, 2, 3, 5, 8, 13, 21, 34, 55)`

Omit the duplicate initial value. The implemented tokens are:

| Token | Value | Suggested use |
| --- | ---: | --- |
| `--space-0` | `0px` | No spacing |
| `--space-1` | `2px` | Very small optical adjustments |
| `--space-2` | `4px` | Icon-to-label, minimum spacing |
| `--space-3` | `6px` | Related compact elements |
| `--space-4` | `10px` | Controls and dense content |
| `--space-5` | `16px` | Standard padding and spacing |
| `--space-6` | `26px` | Section and surface spacing |
| `--space-7` | `42px` | Wide spacing |
| `--space-8` | `68px` | Composition spacing |
| `--space-9` | `110px` | Exceptional composition spacing only |

Define the values as global CSS custom properties, for example in
`src/assets/main.css`. Do not silently redefine Tailwind's existing tokens:
the custom `--space-*` properties are the shared source for global CSS and
Vue's scoped styles.

### Tailwind CSS and Nuxt UI integration

- Keep `--space-*` as the source of truth and expose uniquely named aliases in
  Tailwind 4's spacing namespace, for example
  `--spacing-fib-1: var(--space-1)` inside `@theme inline`. This enables
  utilities such as `p-fib-1` and `gap-fib-4` without changing the meaning of
  existing utilities (`p-1`, `gap-4`, etc.).
- CSS styles—including Vue `<style scoped>` blocks—can consume
  `var(--space-*)` directly.
- The scale does not automatically change the internal padding or gaps of
  Nuxt UI components. To apply tokens to a component, use its props, slots, or
  documented classes where available; avoid fragile global overrides of
  internal classes.
- Follow the Vue + Vite setup and installed `@nuxt/ui` version; do not assume
  APIs that are exclusive to a Nuxt application.

### Choosing a token

Choose a token based on function and density, not by mechanically rounding the
current value. For example, a control's spacing should not automatically grow
from 12 to 16 px if that harms density. Before changing a measurement, compare
the on-screen composition and check alignment with neighboring components.

The scale does not include 8, 12, 14, 18, or 24 px. Do not create global tokens
for every inherited value. If an off-scale value is needed for readability,
chart integration, an interactive hit area, or optical alignment, keep it as a
local exception and briefly comment on the reason. Exceptions must not become
a second scale.

## 4. Symmetry rules

1. **Balanced insets:** use the same inline padding on both sides and the same
   block padding above and below, unless there is an explicit visual or
   functional reason not to. Prefer logical properties such as
   `padding-inline`.
2. **Control groups:** use consistent gaps within each group; vertically center
   icons and labels, and balance spacing around equivalent controls.
3. **Cards and panels:** center max-width containers with automatic margins and
   keep their borders and insets balanced. Do not enforce symmetrical height
   when content needs to grow vertically.
4. **Layouts:** when options have equal hierarchy, use equivalent columns or
   areas. Do not equalize columns with semantically different content purely
   for aesthetic reasons.
5. **Overlays and modals:** center relative to the intended viewport or
   container; preserve a safe minimum margin on all four sides when moving or
   resizing.
6. **Responsive behavior:** use the same side inset on both sides. When
   switching to one column, preserve alignment and logical order; do not shrink
   essential controls to simulate symmetry.
7. **Intentional asymmetry:** action icons, close controls, tabs, resize handles,
   and chart-anchored elements may break symmetry. Document the reason rather
   than compensating with arbitrary spacing.

## 5. Reviewed surfaces

Tokens were applied across these surfaces without changing their behavior:

| Surface | Current references | Criteria |
| --- | --- | --- |
| Shell, header, and replay controls | 44 px header, 16 px horizontal padding, 10 px group gaps | Preserve heights and responsive behavior; normalize gaps and insets only where density is unaffected. |
| Welcome and setup | Fluid padding `clamp(24px, 6vw, 72px)` (26 × 16 px at 560 px and below), 16 px gaps, 24 px card radius | Preserve centering and fluid padding; distinguish internal spacing from layout dimensions. |
| Chart and indicator panes | Legend inset of 8/12 px, 1/10 px header padding, custom minimum heights | Treat as a precision-sensitive area: do not change heights, axes, or offsets if readability or library alignment is affected. |
| Editor and explorer | Resizable widths and compact rows | Preserve ratios, limits, and handles; balance control padding and internal spacing. |
| Reports, settings, and popovers | 10/16 px grids and 10/16 px padding | Apply tokens to rows, cards, and floating surfaces while keeping insets balanced. |
| Breakpoints | 720, 560, and 380 px; height adaptation at 560 px | Preserve breakpoints and check that symmetry remains when labels are hidden or controls wrap. |

This table summarizes the review; it does not require replacing every inherited
measurement. `THEME.md` records current measurements and retained exceptions.

## 6. Out of scope

- Fibonacci levels for financial indicators or chart drawings.
- Component rewrites, interaction changes, or data changes.
- Typography scale, palette, radii, shadows, or animations.
- Heights and widths determined by content, external libraries, user resizing,
  or accessibility constraints.
- Replacing Nuxt UI components with custom controls. If a control must change,
  follow `AGENTS.md` and first verify whether Nuxt UI provides a suitable
  component.

## 7. Implementation completed

- Defined `--space-*` and `--spacing-fib-*` aliases for Tailwind 4 in
  `src/assets/main.css`.
- Applied tokens to the shell, setup, chart, editor/explorer, reports, popovers,
  and previews; balanced horizontal padding on symmetrical surfaces and used
  logical properties for directional alignment.
- Preserved chart and editor dimensions, breakpoints, and optical or functional
  insets that should not be replaced by the scale.
- Updated `THEME.md` and validated the build and types with `npm run build`.
- Pending: visual browser review at 380, 560, and 720 px, desktop, and viewport
  heights of 560 px or less.

## 8. Acceptance criteria

- Global tokens follow the declared scale exactly and do not duplicate
  inherited values as generic tokens.
- Tailwind utilities with the `fib` prefix generate the expected measurements
  without overriding existing spacing utilities.
- Symmetrical components have equivalent insets and alignment on both sides;
  remaining asymmetries have a functional or visual reason.
- No overflow, missing controls, or behavior changes in the chart, editor,
  replay, or reports.
- Visually verify at 380, 560, and 720 px, desktop, and viewport heights of
  560 px or less.
- `npm run build` completes successfully.
