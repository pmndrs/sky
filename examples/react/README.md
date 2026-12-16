# @pmndrs/sky — React (R3F) example

Minimal react-three-fiber + WebGPU demo of `<Sky>` from `@pmndrs/sky/react`.

```bash
pnpm --filter @pmndrs/sky-example-react dev
```

## Status: builds and renders on r3f 10.0.0-beta.1 and three 0.187 ✅

Verified 2026-12-16 (Chrome, WebGPU/D3D12, Windows): `vite build` succeeds,
the page renders the sky with an IBL-lit sphere, and the console is clean,
also under React StrictMode (two skies compile on one renderer).

`Canvas` is imported from `@react-three/fiber`, the same entry `<Sky>` uses.
From 10.0.0-beta.1 that root entry is the WebGPU one (the `/webgpu` entry of
earlier 10.x builds is gone, issue #66); it creates and initialises the
`WebGPURenderer` itself, so the example passes no `gl`/`renderer` prop.
**`@pmndrs/sky/react` therefore requires `@react-three/fiber >= 10.0.0-beta.1`.**

Add `?haze` to the URL to render through `<AutoHaze>` as well.
