import { QuadMesh, RendererUtils } from 'three/webgpu'

import type { Material, RenderTarget } from 'three/webgpu'

/**
 * Asynchronous pipeline warm-up for the sky's internal draws.
 *
 * Chrome compiles WebGPU shaders in its GPU process (on Windows: WGSL → HLSL →
 * DXC, or FXC on old drivers). A pipeline three first meets inside `render()`
 * is created synchronously, which blocks that process until the compile is
 * done; an asynchronous one compiles on worker threads. The sky's LUT passes
 * and cube capture are off-scene draws, so an app's own
 * `renderer.compileAsync(scene, camera)` never reaches them (issue #49).
 *
 * three caches pipelines by shader and render state, not by object, so
 * compiling a material on this quad against the same render target is enough
 * for the LUT's own quad to hit the cache later.
 *
 * Two things changed in three r187 that this file works around (issue #66):
 *
 * - `compileAsync` keeps its progress on the renderer (`_precompilationState`)
 *   across awaits, so two calls in flight at once on one renderer clobber each
 *   other and the second one to finish throws. The sky's compiles therefore
 *   run one at a time, through one queue shared by every sky (React StrictMode
 *   and apps with two skies put two bakers on one renderer). Each queued step
 *   sets up its own quad, material and target only when its turn comes.
 * - After each object it compiles, r187 puts back the render target and MRT
 *   that were current when `compileAsync` was *called*, which for us is the
 *   LUT's target with no MRT. That happens on a later tick, after we restored
 *   the caller's state, so the app's next frames would draw into the LUT.
 *   `guardCallerTarget` undoes that each time.
 */
const _quad = /*@__PURE__*/ new QuadMesh(null as any) // material is assigned per compile
let _state: any

/** The last compile queued by any sky; the next one starts when it settles. */
let _queue: Promise<void> = Promise.resolve()

/**
 * Run `start` after every compile queued before it has settled, and settle
 * with it. `start` sets up and restores the renderer state synchronously, so
 * it must not be called before its turn.
 */
function enqueue(start: () => Promise<void>): Promise<void> {
  const run = _queue.then(start)
  // A failed compile must not stop the ones queued after it.
  _queue = run.catch(() => {})
  return run
}

/**
 * Compile `material` as a full-screen pass into `target`, once the sky's
 * earlier compiles are done.
 */
export function compileQuadAsync(renderer: any, material: Material, target: RenderTarget): Promise<void> {
  return enqueue(() =>
    guardCallerTarget(renderer, target, () => {
      _state = RendererUtils.resetRendererState(renderer, _state)
      try {
        _quad.material = material
        // Through QuadMesh.render() itself: from r186 it swaps in its own
        // full-screen-triangle vertex shader for the draw, so compiling the quad
        // directly would key (and compile) a different shader than the draw uses.
        let pending: Promise<void> = Promise.resolve()
        _quad.render({
          render: (object: any, camera: any) => {
            pending = startCompile(renderer, object, camera, target)
          },
        } as any)
        return pending
      } finally {
        RendererUtils.restoreRendererState(renderer, _state)
      }
    }),
  )
}

/**
 * `renderer.compileAsync(object, camera)` into `target` with no MRT, keyed the
 * way `render()` will key it, once the sky's earlier compiles are done.
 */
export function compileIntoTarget(renderer: any, object: any, camera: any, target: RenderTarget): Promise<void> {
  return enqueue(() => guardCallerTarget(renderer, target, () => startCompile(renderer, object, camera, target)))
}

/**
 * Call `renderer.compileAsync` with `target` current and no MRT, and put the
 * caller's target, MRT, depth and stencil back before returning: three reads
 * all of them synchronously.
 *
 * three r185–r186 build the compile's render context from `renderer.depth` /
 * `renderer.stencil`, where `render()` uses the target's own `depthBuffer` /
 * `stencilBuffer`; for a target without depth (every LUT) the two pipeline
 * keys differ, and the draw compiles the same shaders again, synchronously.
 */
function startCompile(renderer: any, object: any, camera: any, target: RenderTarget): Promise<void> {
  const depth = renderer.depth
  const stencil = renderer.stencil
  const prevTarget = renderer.getRenderTarget()
  const prevFace = renderer.getActiveCubeFace()
  const prevMip = renderer.getActiveMipmapLevel()
  const prevMrt = renderer.getMRT()
  try {
    renderer.depth = target.depthBuffer
    renderer.stencil = target.stencilBuffer
    renderer.setMRT(null)
    renderer.setRenderTarget(target)
    return renderer.compileAsync(object, camera)
  } finally {
    renderer.depth = depth
    renderer.stencil = stencil
    renderer.setRenderTarget(prevTarget, prevFace, prevMip)
    renderer.setMRT(prevMrt)
  }
}

/**
 * Run the compile that `start` begins, and while it runs, keep three r187
 * from leaving `target` current between ticks (see the top of this file).
 *
 * r187 restores its call-time state in `_finishPreCompile`, after every object
 * it compiles and every time before it yields to the main thread. For the
 * length of the compile we wrap that method on this renderer: whenever it
 * leaves our target current, the caller's target, cube face, mip level and MRT
 * go back. The caller's state is read when this step starts, which is between
 * frames. A renderer without the method (r186) needs none of this.
 */
async function guardCallerTarget(renderer: any, target: RenderTarget, start: () => Promise<void>): Promise<void> {
  const caller = {
    target: renderer.getRenderTarget(),
    face: renderer.getActiveCubeFace(),
    mip: renderer.getActiveMipmapLevel(),
    mrt: renderer.getMRT(),
  }
  const restoreCaller = () => {
    if (renderer.getRenderTarget() !== target) return
    renderer.setRenderTarget(caller.target, caller.face, caller.mip)
    renderer.setMRT(caller.mrt)
  }

  const finish = renderer._finishPreCompile
  const hadOwn = Object.prototype.hasOwnProperty.call(renderer, '_finishPreCompile')
  const guarded =
    typeof finish === 'function'
      ? function (this: any, ...args: any[]) {
          const result = finish.apply(this, args)
          restoreCaller()
          return result
        }
      : null
  if (guarded) renderer._finishPreCompile = guarded

  try {
    await start()
  } finally {
    if (guarded && renderer._finishPreCompile === guarded) {
      if (hadOwn) renderer._finishPreCompile = finish
      else delete renderer._finishPreCompile
    }
    restoreCaller()
  }
}
