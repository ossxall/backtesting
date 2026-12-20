# UI Theme and Visual Design Reference

This document records the visual system used by the Backtest UI so related
frontends can reproduce its look and feel. Values below are taken from the
current UI source, principally `src/assets/main.css`,
`src/assets/typography.css`, `src/App.vue`, and
`../shared/theme/colors.json`.

For the detailed Fibonacci spacing scale and UI symmetry rules, see
[`fibo.md`](fibo.md).

## Brand character

- **Visual direction:** dark, restrained, data-dense, and technical. The UI
  should feel like a focused trading and analysis tool, not a marketing site.
- **Contrast:** near-black canvas, subtly elevated neutral surfaces, fine
  gray borders, cool-white text, and carefully rationed saturated accents.
- **Accent hierarchy:** electric blue for interaction and chart focus;
  warm orange for cautionary information; teal and red for market direction.
- **Logo/wordmark:** the UI does not render a standalone logo or wordmark.
  The document title is “Backtest”; “Openstrategy” is referenced in the
  source typography comment. Do not invent a logo when matching this UI.
- **Icons:** small, simple outline icons (Lucide in the current frontend),
  usually 14–16 px in dense controls and 24 px for setup-card icons.
- Avoid decorative gradients on controls, bright large color fields, heavy
  borders, and large shadows. The page background glow is intentionally subtle.

## Color palette

The shared palette is defined in `bin/shared/theme/colors.json`. Values with
alpha are intentionally translucent and should remain translucent.

| Token | Value | Intended use |
| --- | --- | --- |
| `background` | `#0a0a0a` | Main page and editor canvas |
| `backgroundGlow` | `rgb(150 158 168 / 0.07)` | Low-contrast ambient page glow |
| `surface` | `#121212` | Cards, chart surface, and neutral UI backgrounds |
| `featuredSurface` | `#1a1a1a` | More prominent/hovered surfaces and editor line highlight |
| `floating` | `rgb(26 26 26 / 0.97)` | Floating UI and chart secondary background |
| `border` | `rgb(230 232 235 / 0.08)` | Default separators and outlines |
| `borderStrong` | `rgb(230 232 235 / 0.13)` | Card and panel outlines |
| `borderResize` | `rgb(230 232 235 / 0.18)` | Resize affordances |
| `chartPaneBorder` | `rgb(230 232 235 / 0.09)` | Chart indicator-pane divider |
| `text` | `#e7e8ea` | Primary text and icons |
| `muted` | `#9b9ea3` | Secondary labels, helper text, and subdued icons |
| `fast` | `#2962ff` | Primary blue accent, focus/resize highlight, chart line |
| `slow` | `#ff9800` | Warm orange accent and caution/progress status |
| `up` | `#089981` | Positive values, bullish candles, and success |
| `down` | `#f23645` | Negative values, bearish candles, and errors |
| `shadow` | `rgb(0 0 0 / 0.82)` | Deep, diffuse card/panel shadows |
| `headerOverlay` | `rgb(10 10 10 / 0.82)` | Translucent application header |

### Button and overlay colors

| Token | Value |
| --- | --- |
| `buttonGlow` | `rgb(220 224 230 / 0.16)` |
| `buttonGlowWide` | `rgb(220 224 230 / 0.08)` |
| `buttonGlowHover` | `rgb(220 224 230 / 0.24)` |
| `buttonGlowHoverWide` | `rgb(220 224 230 / 0.12)` |
| `buttonGlass` | `rgb(230 232 235 / 0.04)` |
| `buttonGlassBorder` | `rgb(230 232 235 / 0.13)` |
| `buttonGlassInset` | `rgb(230 232 235 / 0.04)` |
| `buttonGlassHover` | `rgb(230 232 235 / 0.08)` |
| `buttonGlassBorderHover` | `rgb(230 232 235 / 0.23)` |
| `buttonGlassInsetHover` | `rgb(230 232 235 / 0.08)` |
| `buttonGlassGlowHover` | `rgb(220 224 230 / 0.07)` |

The chart library's embedded panels use the separate `openChartsUi` palette:
black overlay `rgb(0 0 0 / 0.64)`, panel border
`rgba(230, 232, 235, 0.12)`, header/footer borders
`rgba(230, 232, 235, 0.08)`, field border `rgba(230, 232, 235, 0.1)`,
button border `rgba(230, 232, 235, 0.16)`, and button background
`rgba(230, 232, 235, 0.04)`.

### Semantic mapping

- Positive / success: `up` (`#089981`)
- Negative / error: `down` (`#f23645`)
- Information / primary interaction: `fast` (`#2962ff`)
- Warning / secondary emphasis: `slow` (`#ff9800`)
- Neutral primary text: `text`; supporting text: `muted`

In the UI, these are exposed as `--theme-*` variables by
`applyUiColors()` and aliased to `--color-*` in `main.css`. Preserve this
semantic mapping when implementing the theme in another stack.

## Chart colors

The chart uses the UI palette for its background, text, grid, and positive and
negative candles. Derived colors use CSS `color-mix` with transparent:

- Bullish/bearish fills: `up`/`down` at 15%.
- Area line fill: `fast` at 28%; Bollinger fill: `fast` at 5%.
- Crosshair and volume: `muted` at 25%.
- Bullish/bearish volume: `up`/`down` at 30%.
- Main line, accent, crosshair point, and Bollinger line: `fast`.
- Moving average: `slow`.

Indicator series cycle through:
`#2962ff`, `#e91e63`, `#ff6d00`, `#4caf50`, `#ab47bc`, `#00bcd4`,
`#ffeb3b`, `#089981`.

The editor uses its own palette:

| Editor token | Value |
| --- | --- |
| Background | `#0a0a0a` |
| Foreground | `#e7e8ea` |
| Line number | `#85898f` |
| Active line number | `#e7e8ea` |
| Cursor | `#2962ff` |
| Selection | `#2962ff70` |
| Inactive selection | `#2962ff38` |
| Current-line highlight | `#1a1a1a` |
| Indent guide | `#e6e8eb12` |
| Active indent guide | `#e6e8eb24` |

## Typography

### Typeface

- **UI family:** Inter, using the locally bundled variable font
  (`InterVariable.woff2` and its italic companion).
- **Fallbacks:** `system-ui`, `-apple-system`, `BlinkMacSystemFont`, `sans-serif`.
- **Available weights:** variable 100–900; interface headings commonly use 600.
- **Rendering:** antialiased (`-webkit-font-smoothing: antialiased` and
  `-moz-osx-font-smoothing: grayscale`).
- **Code:** `JetBrains Mono, Consolas, monospace`; Monaco editor is 13 px.

The root font size is the browser default (normally 16 px). The type scale is
based on a 1.05 rem body size and a 1.25 modular ratio. Approximate pixel
equivalents assume a 16 px root size.

| Role | CSS size | Approx. px | Line height | Weight | Tracking |
| --- | --- | --- | --- | --- | --- |
| Hero | `clamp(2.5635rem, 1.7965rem + 3.2724vw, 4.0054rem)` | 41–64 px | 1.04 | 600 | `-0.045em` |
| Section | `clamp(2.0508rem, 1.7781rem + 1.1636vw, 2.5635rem)` | 33–41 px | 1.1 | 600 | `-0.035em` |
| Title | `1.6406rem` | 26.25 px | 1.2 | 600 | `-0.025em` |
| Subtitle | `1.3125rem` | 21 px | 1.3 | 600 | `-0.015em` |
| Body | `1.05rem` | 16.8 px | 1.6 | Inherited | Normal |
| Small | `0.84rem` | 13.44 px | 1.5 | Inherited | Normal |

The fluid type scale interpolates over viewport widths of approximately
375–1080 px. Additional compact data labels used in the application header
and replay controls are 0.52–0.72 rem (about 8.3–11.5 px); use these only for
dense metadata, not general content.

The Fibonacci spacing scale does not change font sizes. Editor content uses
JetBrains Mono/Consolas at 13 px in Monaco; proposal code and diff previews use
12 px.

Common typographic treatments:

- Eyebrows and metadata labels are muted, uppercase, and letter-spaced
  (`0.08em` to `0.14em`).
- Prices, metrics, percentages, and progress values use tabular numerals.
- Main headings are compact, semibold, and negatively tracked.
- Body copy is muted in secondary/help contexts; use primary text for values
  and important labels.

## Spacing, borders, and elevation

The global spacing tokens in `src/assets/main.css` use a Fibonacci sequence
multiplied by 2 px. The duplicate initial value is omitted:

| Token | Value |
| --- | ---: |
| `--space-0` | `0px` |
| `--space-1` | `2px` |
| `--space-2` | `4px` |
| `--space-3` | `6px` |
| `--space-4` | `10px` |
| `--space-5` | `16px` |
| `--space-6` | `26px` |
| `--space-7` | `42px` |
| `--space-8` | `68px` |
| `--space-9` | `110px` |

Use the CSS variables for component styles and the `fib`-prefixed Tailwind
utilities (for example `gap-fib-4`, `p-fib-5`) where utility classes are more
appropriate. The aliases do not change Tailwind's existing spacing utilities
or Nuxt UI's defaults. Apply the scale explicitly to Nuxt UI component slots
or documented classes when needed.

Prefer logical properties such as `padding-inline` and `margin-inline-start`.
Balance opposite insets and alignments unless the component has a functional
reason to be asymmetric. Keep justified exceptions local: chart-library
alignment, resize affordances, edge-to-edge tabs, list indentation, and fluid
outer padding are not forced onto the scale. Welcome-screen outer padding uses
`clamp(24px, 6vw, 72px)` by default and `26px 16px` at 560 px and below.

### Radii

- Pills and standard Nuxt UI buttons/links: `9999px`.
- Welcome/setup/loading/finish cards: `24px`.
- Chart card: `12px`.
- Settings rows: `10px`.
- Small report/error panels: `8px`.
- Chart resize button: `20 × 20px` with a `5px` radius. The editor resize edge
  is a `6px` hit target with a `2px` visible accent line on hover/focus.
- Most separators are 1 px solid using the appropriate border token.

### Shadows and glass

- Setup/loading cards: `0 40px 90px -50px var(--theme-shadow)`.
- Chart cards: `0 40px 120px -50px var(--theme-shadow)`.
- Finish card: `0 40px 120px -40px var(--theme-shadow)`.
- Primary/inverted buttons: restrained neutral glow (`0 0 22px` plus a wider
  `0 0 70px` layer); hover grows to 30/90 px.
- Default/neutral buttons: translucent glass background, 16 px backdrop blur,
  and a faint inset border/highlight. On hover, increase inset highlight and
  add a restrained glow.

Use the `theme-shadow` token rather than a hard-coded black shadow where
possible. Avoid strong elevation on every surface; most panels are separated
by background tone and a faint border.

## Layout and component patterns

### Application shell

- Full-viewport, overflow-hidden desktop application (`100vh` with
  `100dvh` fallback).
- Main grid rows at normal viewport heights: 44 px header, flexible chart
  workspace, and 42 px replay-control bar. Short viewports on wider layouts
  use an empty 2 px top row plus 40 px header and replay rows. At widths of
  560 px and below, the shell also has an empty 2 px top row; this is not a
  progress strip.
- Header: horizontally aligned, 16 px horizontal padding, bottom hairline,
  near-black translucent background, and 20 px backdrop blur.
- Workspace background: base `background` plus three low-opacity radial glows:
  a broad top-centered glow (70% × 90%), a bottom-right glow (52% × 58% at
  62% tint), and a left-side glow (40% × 48% at 42% tint).
- Keep content compact and functional, with consistent separators rather
  than heavy container outlines.

### Welcome/setup screen

- Center content in the viewport with responsive outer padding.
- Content maximum width: 1080 px; intro copy maximum width: 46 characters.
- Vertical content gap: 16 px. Setup card grid gap: 16 px; cards begin 10 px
  below the intro/error area.
- Setup cards use a 24 px radius, strong border, surface background, and
  diffuse shadow. Card interiors use a 16 px rhythm.
- Desktop setup layout is two equal columns, with the aggregator card spanning
  both columns. At 560 px and below, use one column and stack the footer.
- Small all-caps eyebrow; large semibold hero; muted body copy; blue 24 px
  card icons.

### Header and controls

- Header stats use tiny uppercase muted labels and semibold small values.
- Market price and all numeric metadata use tabular numerals. Positive values
  are teal; negative values are red.
- Group progress in a bordered pill; its circular progress indicator is 30 px
  with a 34 px SVG ring.
- Standard buttons and links are pill-shaped. Default neutral buttons use the
  glass treatment; primary/inverted actions use restrained glow.
- Header groups use a 10 px gap by default; the header keeps balanced 16 px
  horizontal padding on desktop and 10 px on narrow screens.
- Interaction transitions last 200 ms with ease for transform, shadow,
  background, border, and text color. Honor reduced-motion preference.
- Keyboard focus: 2 px solid primary text outline, offset by 4 px.

### Charts

- Chart cards are flex columns, full height, minimum height 220 px, 12 px
  radius, and diffuse shadow.
- Header padding is 1 px vertically and 10 px horizontally; chart body has
  zero padding.
- Main chart pane minimum height: 180 px (flex basis 220 px).
- Preview chart pane minimum height: 280 px (flex basis 320 px).
- Indicator panes: 180 px basis, 108 px minimum height, separated by a
  1 px chart-pane border.
- Chart rendering inherits the UI's computed font family and size. Axis,
  legend, and embedded-control dimensions are owned by the chart library;
  preserve its defaults unless explicitly configured there.
- Scrollbar is thin; the WebKit scrollbar is 10 px wide with a subtle
  translucent thumb and fully rounded ends.

### Editor and file explorer

- The editor opens as a right-side, full-height panel. Its initial width is 38%
  of the viewport, rounded to the nearest pixel; resizing clamps it between
  `min(520px, viewport width)` and the viewport width. The panel has a 12 px
  radius.
- The current editor has Agent and Code tabs, not a split code/file-explorer
  layout. Its tab bar is at least 38 px high; tab triggers are 37 px high with
  16 px horizontal padding. The code view uses Monaco at 13 px.
- A standalone `FileExplorer.vue` component exists but is not mounted in the
  current editor layout. Its toolbar row is 32 px high; its search field is up
  to 230 px or 42% of the available width.
- The editor resize edge has a 6 px hit target; its 2 px blue accent appears
  on hover or keyboard focus. Floating editor presets are 360 × 640 px and
  450 × 800 px, scaled down to fit the viewport with at least an 8 px edge
  margin.

### Reports, settings, and floating content

- Report content uses a 16 px grid gap. Metric cards/columns adapt using
  `minmax(150px, 1fr)` and a 10 px gap.
- Report section headings use the title type role. Context, disclaimers, and
  table text use the small role.
- Position summary has 10 px padding, 1 px border, 8 px radius, and can wrap.
- Settings rows use 10 px padding, 10 px radius, 16 px horizontal layout gap,
  and surface background.
- Compact popovers use 16 px padding and 10–16 px internal gaps; floating
  surfaces should use the near-opaque `floating` color.
- Errors use the `down` color and a 35%-opacity border; warnings use `slow`.

## Responsive behavior

- **At 720 px and below:** hide header volume bars and their separator, and
  action text labels; shrink the progress pill; cap aggregator trigger text at
  90 px.
- **At 560 px and below:** setup cards become one column; welcome padding is
  `26px 16px`; header side padding is 10 px; app header stays 44 px and replay
  bar grows to 64 px, with an empty 2 px top row. Header group gaps are 10 px;
  hide action and aggregator text labels, compact replay controls, and allow
  them to wrap.
- Header groups share a 10 px gap by default so vertical dividers have matching
  spacing.
- **At 380 px and below:** hide the header information separator.
- **At viewport heights of 560 px and below:** on layouts wider than 560 px,
  the shell uses a 2 px top row plus 40 px header and replay rows. At widths of
  560 px and below, the width-specific layout takes precedence, retaining a
  44 px header and 64 px replay bar.
- Preserve the desktop data hierarchy on small screens; remove secondary
  labels before hiding core controls or values.

## Reuse notes

1. Define the shared color values as design tokens and reference semantic
   aliases in components; do not scatter literal colors through the UI.
2. Load the bundled Inter variable fonts where licensing and distribution
   permit; the font license is at
   `src/assets/fonts/Inter/LICENSE.txt`.
3. Use a dark color scheme and retain the high contrast between the near-black
   canvas, charcoal surfaces, and light primary text.
4. Recreate layouts with the measurements in this guide, but favor equivalent
   native components in the destination frontend rather than copying the
   original framework's implementation.
5. Keep the trading meaning of teal/red and the blue/orange accent roles
   consistent across related products.
