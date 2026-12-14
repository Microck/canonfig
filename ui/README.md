# Canonfig UI

Browser frontend for `canonfig ui` and the public `/demo/` site. Production enters through `src/live-app.tsx` (`LiveWorkspaceProvider`); the demo enters through `src/App.tsx` (`SimulatedWorkspaceProvider`). Both share the screens under `src/workspace/`.

```bash
npm ci --prefix ui
npm run ui:dev
npm run ui:typecheck
npm run ui:lint
TSX_TSCONFIG_PATH=ui/tsconfig.app.json node --import tsx --test 'ui/src/**/*.test.ts' 'ui/src/**/*.test.tsx'
```
