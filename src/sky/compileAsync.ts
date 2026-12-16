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
 *   other and the second one to finish throws. Compiles on a renderer
 *   therefore run one at a time, through one queue per renderer that every
 *   sky on it shares (React StrictMode and apps with two skies put two bakers
 *   on one renderer). Each queued step sets up its own quad, material and
 *   target only when its turn comes. The sky starts compiling when it is
 *   created, so an app's own `renderer.compileAsync(scene, camera)` would
 *   overlap with it too: `serializeCompiles` makes the app's calls on that
 *   renderer wait their turn in the same queue.
 * - After each object it compiles, r187 puts back the render target and MRT
 *   that were current when `compileAsync` was *called*, which for us is the
 *   LUT's target with no MRT. That happens on a later tick, after we restored
 *   the caller's state, so the app's next frames would draw into the LUT.
 *   `guardCallerTarget` undoes that each time.
 */
const _quad = /*@__PURE__*/ new QuadMesh(null as any) // material is assigned per compile
let _state: any

/** The compile queue of one renderer. */
interface Lane {
  /** Settles once every compile queued so far has settled. */
  tail: Promise<void>
  /** Compiles queued or running. */
  busy: number
  /** The renderer's own `compileAsync`, which the queued steps call. */
  compile: (...args: any[]) => Promise<void>
  /** Whether the app's calls to `renderer.compileAsync` go through the queue. */
  wrapped: boolean
}

const _lanes = new WeakMap<object, Lane>()

function laneOf(renderer: any): Lane {
  let lane = _lanes.get(renderer)
  if (!lane) {
    lane = { tail: Promise.resolve(), busy: 0, compile: renderer.compileAsync, wrapped: false }
    _lanes.set(renderer, lane)
  }
  return lane
}

/**
 * Run `start` after every compile queued on this renderer before it has
 * settled, and settle with it; with nothing queued it starts at once.
 * `start` sets up and restores the renderer state synchronously, so it must
 * not be called before its turn.
 */
function enqueue(renderer: any, start: () => Promise<void>): Promise<void> {
  const lane = laneOf(renderer)
  const run = lane.busy === 0 ? startNow(start) : lane.tail.then(start)
  lane.busy++
  // A failed compile must not stop the ones queued after it.
  const release = () => {
    lane.busy--
  }
  lane.tail = run.then(release, release)
  return run
}

function startNow(start: () => Promise<void>): Promise<void> {
  try {
    return Promise.resolve(start())
  } catch (err) {
    return Promise.reject(err)
  }
}

/**
 * Make every `renderer.compileAsync` call on this renderer, the app's
 * included, wait for the compiles queued before it (three r187, issue #66).
 * Without it, an app that calls `renderer.compileAsync(scene, camera)` while
 * the sky warms up its shaders (the sky starts when it is created) has two
 * compiles in flight, and r187 throws or draws into the wrong target.
 *
 * Installed once per renderer, and only on one that keeps compile state
 * between awaits (`_finishPreCompile`, r187 and later). A call made while the
 * queue is empty starts at once, exactly as before. A call that has to wait
 * gets the render target, cube face, mip level and MRT that were current when
 * it was made, since three reads them when the compile starts.
 */
export function serializeCompiles(renderer: any): void {
  if (typeof renderer?.compileAsync !== 'function' || typeof renderer._finishPreCompile !== 'function') return
  const lane = laneOf(renderer)
  if (lane.wrapped) return
  lane.wrapped = true
  const compile = lane.compile
  renderer.compileAsync = function (this: any, ...args: any[]): Promise<void> {
    if (lane.busy === 0) return enqueue(renderer, () => compile.apply(this, args))
    const caller = {
      target: renderer.getRenderTarget(),
      face: renderer.getActiveCubeFace(),
      mip: renderer.getActiveMipmapLevel(),
      mrt: renderer.getMRT(),
    }
    return enqueue(renderer, () => {
      const now = {
        target: renderer.getRenderTarget(),
        face: renderer.getActiveCubeFace(),
        mip: renderer.getActiveMipmapLevel(),
        mrt: renderer.getMRT(),
      }
      try {
        renderer.setRenderTarget(caller.target, caller.face, caller.mip)
        renderer.setMRT(caller.mrt)
        return compile.apply(this, args)
      } finally {
        renderer.setRenderTarget(now.target, now.face, now.mip)
        renderer.setMRT(now.mrt)
      }
    })
  }
}

/**
 * Compile `material` as a full-screen pass into `target`, once the sky's
 * earlier compiles are done.
 */
export function compileQuadAsync(renderer: any, material: Material, target: RenderTarget): Promise<void> {
  return enqueue(renderer, () =>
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
  return enqueue(renderer, () =>
    guardCallerTarget(renderer, target, () => startCompile(renderer, object, camera, target)),
  )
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
    // The renderer's own method: the queued one would wait for this very step.
    return laneOf(renderer).compile.call(renderer, object, camera)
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
