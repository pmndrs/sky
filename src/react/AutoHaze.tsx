import { useLayoutEffect, useRef } from 'react'
import { setRenderOverride, useStore, useThree } from '@react-three/fiber'
import { pass } from 'three/tsl'
import { RenderPipeline } from 'three/webgpu'

import { ditherOutput } from '../dither'
import { useSky } from './SkyContext'

export interface AutoHazeProps {
  /**
   * `'haze'` (default): aerial perspective, `sky.applyHaze`. `'fog'`: the
   * sky-coloured height fog, `sky.applyFog` — no per-frame LUT, so `<Sky>`
   * skips `updateAerialPerspective()`. Read when the pipeline is built, like
   * the other props.
   */
  mode?: 'haze' | 'fog'
  /**
   * Dither the 8-bit output (default `true`): `ditherOutput` tone-maps and
   * encodes the result, then adds ±1 level of noise, which removes the
   * contour bands in dusk, night and stylized gradients. The pipeline's own
   * output transform is turned off while it is on. `false` restores three's
   * plain output. Read when the pipeline is built, like the other props.
   */
  dither?: boolean
  [key: string]: any
}

/**
 * Aerial-perspective haze post-process for `<Sky>`. Renders nothing; builds a
 * `RenderPipeline` over `pass(scene, camera)`, sets its `outputNode` to
 * `sky.applyHaze(scenePass)`, and has R3F render that pipeline in place of
 * `renderer.render(scene, camera)` (`setRenderOverride`).
 *
 * Lives in its own sub-export (`@pmndrs/sky/react/auto-haze`) so the plain
 * `<Sky>` from `@pmndrs/sky/react` doesn't pull the pipeline into bundles
 * that don't need it.
 *
 * It owns the root's render: don't combine it with another render override
 * or your own pipeline. To compose haze with your own passes, skip
 * `<AutoHaze />` and call `sky.applyHaze` from your own pipeline (use
 * `useSky()` to grab the instance).
 *
 * Props are forwarded to `sky.applyHaze` as the options bag (e.g.
 * `policy`, `strength`, `altitudeBlend`, `raymarchFallback`, `apRefineSteps`,
 * `shadows`); `scenePass` is supplied. With
 * `mode="fog"` they go to `sky.applyFog` instead (`density`,
 * `heightFalloff`, `baseHeight`, `maxOpacity`, `nightBlur`). `dither` (default
 * on) dithers the final 8-bit output; see {@link AutoHazeProps.dither}.
 *
 * Props are read when the pipeline is built: on mount, and again when the
 * renderer, scene or camera changes. The `sky` instance is stable across
 * renders and owns the haze uniforms, so `sky.setHaze*` setters still take
 * effect without a rebuild.
 *
 * Needs `@react-three/fiber` ≥ 10.0.0-beta.1, which drops `useRenderPipeline`
 * from its core (issue #66).
 */
export function AutoHaze({ mode = 'haze', dither = true, ...options }: AutoHazeProps = {}) {
  const sky = useSky()
  const store = useStore()
  const renderer = useThree((s: any) => s.renderer)
  const scene = useThree((s: any) => s.scene)
  const camera = useThree((s: any) => s.camera)
  // Read when the pipeline is built, not tracked (see above).
  const props = useRef({ mode, dither, options })
  props.current = { mode, dither, options }

  useLayoutEffect(() => {
    if (!sky || !renderer || !scene || !camera) return
    const { mode, dither, options } = props.current
    const renderPipeline = new RenderPipeline(renderer)
    const scenePass = pass(scene, camera)
    const color = scenePass.getTextureNode()
    const opts = { ...options, scenePass }
    const node = mode === 'fog' ? sky.applyFog(color, opts) : sky.applyHaze(color, opts)
    renderPipeline.outputColorTransform = !dither
    renderPipeline.outputNode = dither ? ditherOutput(node) : node

    const render = () => renderPipeline.render()
    setRenderOverride(store, render)
    return () => {
      // Only clear the override if it is still ours.
      if ((store.getState() as any).internal.renderOverride === render) setRenderOverride(store, null)
      scenePass.dispose()
      renderPipeline.dispose()
    }
  }, [sky, store, renderer, scene, camera])

  return null
}

export default AutoHaze
