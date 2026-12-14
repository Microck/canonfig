# Canonfig GUI design principles

Dark-only, dense admin UI painted in the Ender palette. Mechanical rules (tokens, raw colors, button restyling, Solar icons, toast position/punctuation, em dashes, SNAP easing, layout motion, chained type assertions, deleted primitives) are enforced by `npm run ui:lint`.

## Visual judgment rules

1. At most one `variant="primary"` (gold) button per view.
2. Green means up to date or done, never a button fill. Violet (`ring`, `dither-purple`) means focus or guidance, never machine state.
3. Pair every status colour with a text label.
4. Workspace pages do not build custom spinners or skeletons; `Body` handles loading and scrolling. Use `Toolbar` + `ToolbarTab` for view/filter tabs and `EmptyState` for empty lists.
5. Never show a CLI equivalent for an action the GUI can perform directly.
6. Hit targets: at least 40px for fine pointers and 44px for coarse pointers (`pointer-coarse:`).
7. Labels, buttons, and column headers use sentence case with no trailing period; descriptions, errors, and empty states use complete sentences with periods. Use `GLOSSARY` plain labels (`ui/src/shared/shared.tsx`).
