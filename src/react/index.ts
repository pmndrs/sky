// Public API for `@pmndrs/sky/react`.
//
// Peer-deps:
//   `react` ≥ 18
//   `@react-three/fiber` ≥ 10.0.0-beta.1 (its root entry is the WebGPU one;
//   the `/webgpu` entry earlier 10.x builds had is gone, issue #66)
//
// Haze lives in the separate `@pmndrs/sky/react/auto-haze` entry (`<AutoHaze />`),
// which drives its own `RenderPipeline` through R3F's `setRenderOverride`. Both peers
// are declared optional in package.json so the vanilla entry (`@pmndrs/sky`)
// stays importable without React or r3f installed.
export { Sky } from './Sky'
export type { SkyProps } from './Sky'
export { SkyContext, useSky } from './SkyContext'
export type { SkyContextValue } from './SkyContext'
