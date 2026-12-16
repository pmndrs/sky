import {
  Mesh,
  Scene,
  CubeCamera,
  CubeRenderTarget,
  PMREMGenerator,
  HalfFloatType,
  LinearFilter,
  LinearMipmapLinearFilter,
  Vector3,
  MathUtils,
  PerspectiveCamera,
  Texture,
  Material,
} from 'three/webgpu'

import { EARTH, mergeAtmosphereParams } from '../core/AtmosphereParams'
import { createAtmosphereUniforms, updateAtmosphereUniforms } from './AtmosphereUniforms'
import { LUT_RESOLUTIONS } from '../core/resolutions'
import { TransmittanceLUT } from './luts/TransmittanceLUT'
import { MultiScatterLUT } from './luts/MultiScatterLUT'
import { SkyViewLUT } from './luts/SkyViewLUT'
import { AerialPerspectiveLUT } from './luts/AerialPerspectiveLUT'
import { uniform } from 'three/tsl'
import { SKY_RENDER_ORDER, SkyAtmosphereMesh } from './SkyAtmosphereMesh'
import { SkyCelestialDisc } from './SkyCelestialDisc'
import { SkyPmrem } from './pmrem/SkyPmrem'
import { compileIntoTarget, serializeCompiles } from './compileAsync'
import { beginSkyDraw, createSkyDrawState, endSkyDraw } from './drawState'

import { applyGradeEvaluation, disposeGradeUniforms, uploadGrade } from './GradeUniforms'

import type { SkyGrade } from '../grade'
import type { SkyPmremOptions } from './pmrem/SkyPmrem'

import type { AtmosphereParams } from '../core/AtmosphereParams'
import type { LutResolutions } from '../core/resolutions'

// The caller's renderer state around a cube capture. Captures never nest.
const _drawState = /*@__PURE__*/ createSkyDrawState()

interface SkyAtmosphereBakerOptions {
  cubeSize?: number
  atmosphere?: any
  lutResolutions?: any
  enableAerialPerspective?: boolean
  apKmPerSlice?: number
  apResolution?: any
  mirrorBelowHorizon?: boolean
  /** IBL prefilter: our per-frame compute path or three's throttled generator. See `SkyPmremOptions`. */
  pmrem?: SkyPmremOptions
}

/**
 * Phase 1b baker.
 *
 * Owns the three-LUT Hillaire pipeline (Transmittance → MultiScatter → SkyView)
 * and a visible `SkyAtmosphereMesh` that samples the Sky-View LUT. The mesh is
 * rendered into a CubeRenderTarget by a CubeCamera, then PMREM-filtered for
 * `scene.environment`.
 *
 * Public API is stable from phase 1a:
 *  - constructor(renderer, { cubeSize = 256, atmosphere?, lutResolutions? })
 *  - setSun({ elevation, azimuth })        — degrees
 *  - setAtmosphereParams(partial)          — merges onto current params
 *  - markCubeDirty()                       — force next update() to re-bake
 *  - update()                              — caller-driven; re-runs only dirty stages
 *  - .texture                              — raw cube (for scene.background)
 *  - .environmentTexture                   — PMREM-filtered (for scene.environment)
 *  - .sky                                  — the SkyAtmosphereMesh (for GUI access)
 *  - dispose()
 *
 * Dirty-flag semantics:
 *   atmosDirty  → Transmittance + MultiScatter + SkyView + cube + PMREM
 *   sunDirty    → SkyView + cube + PMREM          (T and MS do not depend on sun)
 *   cubeDirty   → cube + PMREM                    (e.g. markCubeDirty after direct mutation)
 *   cameraDirty → SkyView                         (camera height / local sun zenith moved;
 *                                                  the AP LUT refreshes separately, every
 *                                                  frame, via updateAerialPerspective())
 *
 * Phase 2 additions:
 *   - `setCamera(camera)`: feeds the main camera's height into SkyView LUT and
 *     mesh, and matrices into the AP LUT.
 *   - `updateAerialPerspective()`: renders just the AP LUT (per-frame), since
 *     it depends on camera position/orientation that change every frame.
 *   - `aerialPerspectiveTexture`: 3D texture consumers (the haze post-process)
 *     read to apply atmospheric haze on opaque scene geometry.
 */
export class SkyAtmosphereBaker {
  renderer: any
  cubeSize: number
  lutResolutions: LutResolutions
  atmosphereParams: AtmosphereParams
  atmosphereUniforms: any
  transmittanceLUT: TransmittanceLUT
  multiScatterLUT: MultiScatterLUT
  skyViewLUT: SkyViewLUT
  aerialPerspectiveLUT: AerialPerspectiveLUT | null
  apKmPerSlice: number
  skyScene: Scene
  sky: SkyAtmosphereMesh
  /** Sun meshes belonging to caller-created live skies; resources are baker-owned. */
  _liveSunDiscs = new Set<SkyCelestialDisc>()
  _onLiveMeshChanged?: () => void
  cubeRenderTarget: CubeRenderTarget
  cubeCamera: CubeCamera
  _mirrorBelowHorizon: boolean
  private _pmremGenerator: PMREMGenerator | null = null
  /** The shader warm-up started at construction (see `compileAsync`). */
  private _compile: Promise<void> | null = null
  /** False while that warm-up runs: `update()` then defers its bake instead of compiling synchronously. */
  private _compiled = true
  private _deferredBake = false
  private _warnedDeferred = false
  private _disposed = false
  /** IBL prefilter (compute every change, or three's generator throttled); owns the persistent PMREM target. */
  pmrem: SkyPmrem
  sunDirty: boolean
  atmosDirty: boolean
  cubeDirty: boolean
  cameraDirty: boolean
  _sunVec: Vector3
  _skyViewSunZenith: number
  _sunListeners: Set<(sunVec: Vector3) => void>
  /**
   * Haze sky-mask tolerance below depth 1.0. 0: backgrounds and the live sky
   * mesh leave the cleared 1.0. Raise it only for a custom sky that writes a
   * far-plane depth of its own.
   */
  skyDepthEpsilon: any
  _sunColorListeners: Set<(sunColor: Vector3) => void>
  _bakeListeners: Set<() => void>
  /** Assigned sky grade (`setGrade`), its change subscription, and what the uniforms were last synced to. */
  _grade: SkyGrade | null = null
  _gradeUnsubscribe: (() => void) | null = null
  _gradeSyncedZenith = NaN
  _gradeSyncedRevision = -1
  _gradeListeners = new Set<(grade: SkyGrade | null) => void>()
  _camera: PerspectiveCamera | null
  _cameraPositionKm: Vector3
  _cameraUp: Vector3
  _cameraAltitudeM: number
  _lastSkyViewHeightKm: number
  _lastSkyViewZenith: number
  _lastCubeZenith: number
  _lastCubeHeightKm: number
  /** Scratch vectors so the per-frame `setCamera` path allocates nothing. */
  _scratchVec: Vector3
  _skyViewSunVec: Vector3
  _lastSunElevation: number
  _lastSunAzimuth: number

  constructor(
    renderer: any,
    {
      cubeSize = 256,
      atmosphere,
      lutResolutions,
      enableAerialPerspective = true,
      // AP coverage knobs — exposed at the baker level so callers can opt
      // into orbit-friendly long-range AP without reaching into the LUT.
      // Default 8 km/slice × 32 slices = 256 km, matching SebH's reference
      // for a ground-level demo. For planet-scale views (camera at 100 km+
      // altitude looking down at a globe) bump kmPerSlice to ~32 for
      // ~1024 km coverage at the cost of close-range slice resolution.
      // Whatever value lands here MUST match the `kmPerSlice` passed to
      // `createHazeOutputNode` so the LUT and the consumer agree.
      apKmPerSlice = 8.0,
      // Optional AP volume resolution override for diagnostics / high-cost
      // quality tests. Default stays inside AerialPerspectiveLUT (32³).
      apResolution = undefined,
      // When true, the cube bake folds the sky mesh's below-horizon view
      // rays to above-horizon before the LUT sample — the lower hemisphere
      // of `texture` and `environmentTexture` becomes a clean Y-mirror of
      // the upper hemisphere instead of the LUT's lit-ground-albedo
      // content. Useful when the consumer scene has reflective floors or
      // uses `GroundedSkybox` in reflective mode, so PBR IBL doesn't pick
      // up a coloured ground tint from below.
      //
      // Implementation: toggles the sky mesh's `mirrorBelowHorizon`
      // uniform on for the cube bake only (live mesh in main scene
      // continues to show real below-horizon LUT content). Zero extra
      // render passes — the cube bake itself is unchanged in cost.
      //
      // Off by default; callers must opt in.
      mirrorBelowHorizon = false,
      pmrem = {},
    }: SkyAtmosphereBakerOptions = {},
  ) {
    this.renderer = renderer
    this.cubeSize = cubeSize
    this.lutResolutions = { ...LUT_RESOLUTIONS, ...(lutResolutions || {}) }

    // --- atmosphere params + TSL uniform bundle ---
    this.atmosphereParams = mergeAtmosphereParams(EARTH, atmosphere)
    this.atmosphereUniforms = createAtmosphereUniforms(this.atmosphereParams)

    // --- LUT pipeline ---
    this.transmittanceLUT = new TransmittanceLUT(renderer, {
      resolution: this.lutResolutions.transmittance,
      atmosphereUniforms: this.atmosphereUniforms,
    })

    this.multiScatterLUT = new MultiScatterLUT(renderer, {
      resolution: this.lutResolutions.multiScatter,
      atmosphereUniforms: this.atmosphereUniforms,
      transmittanceLUT: this.transmittanceLUT,
    })

    this.skyViewLUT = new SkyViewLUT(renderer, {
      resolution: this.lutResolutions.skyView,
      atmosphereUniforms: this.atmosphereUniforms,
      transmittanceLUT: this.transmittanceLUT,
      multiScatterLUT: this.multiScatterLUT,
    })

    // --- aerial perspective LUT (phase 2; optional — caller may opt out) ---
    if (enableAerialPerspective) {
      this.aerialPerspectiveLUT = new AerialPerspectiveLUT(renderer, {
        resolution: apResolution,
        atmosphereUniforms: this.atmosphereUniforms,
        transmittanceLUT: this.transmittanceLUT,
        multiScatterLUT: this.multiScatterLUT,
        kmPerSlice: apKmPerSlice,
      })
      this.apKmPerSlice = apKmPerSlice
    } else {
      this.aerialPerspectiveLUT = null
      this.apKmPerSlice = apKmPerSlice
    }

    // --- sky scene + Hillaire mesh ---
    // Pass T+MS LUTs so the mesh's space-view raymarch fallback is wired.
    this.skyScene = new Scene()
    this.sky = new SkyAtmosphereMesh({
      atmosphereUniforms: this.atmosphereUniforms,
      skyViewLUT: this.skyViewLUT,
      transmittanceLUT: this.transmittanceLUT,
      multiScatterLUT: this.multiScatterLUT,
    })
    this.sky.scale.setScalar(450000)
    this.skyScene.add(this.sky)

    // Note: sunAngularRadius defaults to 0.004675 in both EARTH and SkyAtmosphereMesh,
    // so no need to apply it from atmosphereParams during construction. Explicit calls
    // to setAtmosphereParams will apply any changed value via setSunAngularRadius.

    // --- cube render target ---
    this.cubeRenderTarget = new CubeRenderTarget(cubeSize, {
      type: HalfFloatType,
      minFilter: LinearMipmapLinearFilter,
      magFilter: LinearFilter,
      generateMipmaps: true,
    })

    // --- cube camera ---
    // near/far chosen so the sky box (scaled 450000) is fully enclosed
    this.cubeCamera = new CubeCamera(1, 1_000_000, this.cubeRenderTarget)
    this.skyScene.add(this.cubeCamera)

    // --- mirror-below-horizon flag (toggled per bake in update()) ---
    this._mirrorBelowHorizon = mirrorBelowHorizon

    // --- PMREM ---
    // On WebGPU, SkyPmrem allocates the persistent target now and compiles its
    // compute pipelines in the background; three's generator is only created
    // for WebGL or a fallback. `environmentTexture` keeps one identity (see
    // update()).
    this.pmrem = new SkyPmrem(renderer, () => this.pmremGenerator, this.cubeRenderTarget.texture, pmrem)

    // --- dirty flags (all true on construction → first update() does a full bake) ---
    this.sunDirty = true
    this.atmosDirty = true
    this.cubeDirty = true
    this.cameraDirty = true

    // Y-up world-space sun vector; assigned on setSun().
    this._sunVec = new Vector3(0.0, 1.0, 0.0)

    // Observers fired at the end of setSun(). SkySun uses this to keep a
    // DirectionalLight in lockstep without per-frame polling.
    this._sunListeners = new Set()
    this.skyDepthEpsilon = uniform(0)
    this._sunColorListeners = new Set()
    this._bakeListeners = new Set()

    // Camera handle, set by setCamera(). Used to refresh per-frame uniforms
    // (viewHeight on SkyView/mesh; matrices on AP LUT).
    this._camera = null
    this._cameraPositionKm = new Vector3(0.0, this.atmosphereUniforms.bottomRadius.value + 0.001, 0.0)
    this._cameraUp = new Vector3(0.0, 1.0, 0.0)
    this._skyViewSunZenith = 1.0 // sunVec(+Y) · cameraUp(+Y) at construction
    this._cameraAltitudeM = 1.0

    // State at the last SkyView render / cube bake, recorded in update().
    // setCamera() compares against these to decide whether anything actually
    // changed — NaN guarantees the first comparison reads as "changed".
    this._lastSkyViewHeightKm = NaN
    this._lastSkyViewZenith = NaN
    this._lastCubeZenith = NaN
    this._lastCubeHeightKm = NaN
    this._scratchVec = new Vector3()
    this._skyViewSunVec = new Vector3()

    // Last (elevation, azimuth) applied via setSun(), for the structural
    // early-out below. NaN guarantees the first call always applies (NaN
    // never === NaN), matching the NaN-sentinel pattern used above for the
    // SkyView bake-state comparisons.
    this._lastSunElevation = NaN
    this._lastSunAzimuth = NaN

    // Compile every shader the first bake needs in the background, now: if
    // the caller never awaits compileAsync(), update() waits for this rather
    // than compiling them synchronously. Only with a renderer that can. On
    // three r187 the app's own `renderer.compileAsync` calls on this renderer
    // then wait for ours instead of overlapping them (issue #66).
    serializeCompiles(renderer)
    if (typeof renderer.compileAsync === 'function') this.compileAsync()
  }

  get texture(): Texture {
    return this.cubeRenderTarget.texture
  }

  get environmentTexture(): Texture | null {
    return this.pmrem.texture
  }

  /**
   * three's `PMREMGenerator`, created on first use. On WebGPU the IBL comes
   * from `SkyPmrem`'s compute path and this is never created; it serves the
   * WebGL backend, `pmrem: { generator: 'three' }` and fallbacks.
   */
  get pmremGenerator(): PMREMGenerator {
    if (!this._pmremGenerator) this._pmremGenerator = new PMREMGenerator(this.renderer)
    return this._pmremGenerator
  }

  /** The persistent PMREM render target (kept for callers that read it directly). */
  get _pmremTarget(): any {
    return this.pmrem.target
  }

  /**
   * Finish any throttled or in-flight IBL refresh right now, so
   * `environmentTexture` matches the current cube. For screenshots, tests,
   * or a hard cut where one slow frame is fine.
   */
  flushPmrem(): void {
    this.pmrem.flush()
  }

  /** 3D Aerial Perspective LUT texture (phase 2). `null` if AP was disabled. */
  get aerialPerspectiveTexture(): any {
    return this.aerialPerspectiveLUT ? this.aerialPerspectiveLUT.texture : null
  }

  get cameraPositionKm(): Vector3 {
    return this._cameraPositionKm
  }

  get cameraAltitudeM(): number {
    return this._cameraAltitudeM
  }

  get cameraUp(): Vector3 {
    return this._cameraUp
  }

  /**
   * Phase 2: bind the main scene camera. Updates viewHeight on the
   * Sky-View LUT and mesh (so altitude is reflected in the sky), and
   * matrices on the AP LUT (so haze depth volume is camera-aligned).
   *
   * Should be called every frame the camera moves. Sets `cameraDirty` so
   * the next `update()` refreshes Sky-View. The AP LUT is updated by the
   * separate `updateAerialPerspective()` since it needs to fire every frame
   * regardless of any flags.
   */
  setCamera(camera: PerspectiveCamera, { planetCenter = null }: { planetCenter?: Vector3 | null } = {}): void {
    this._camera = camera
    camera.updateMatrixWorld()

    const bottomR = this.atmosphereUniforms.bottomRadius.value
    const bottomRadiusM = bottomR * 1000.0
    let viewHeightKm: number

    if (planetCenter) {
      const cameraFromCenterM = this._scratchVec.copy(camera.position).sub(planetCenter)
      const cameraRadiusM = cameraFromCenterM.length()
      viewHeightKm = cameraRadiusM * 0.001
      this._cameraAltitudeM = cameraRadiusM - bottomRadiusM
      this._cameraUp.copy(cameraFromCenterM).normalize()
      this._cameraPositionKm.copy(cameraFromCenterM).multiplyScalar(0.001)
    } else {
      // Backwards-compatible flat-ground convention: y = altitude in metres.
      viewHeightKm = bottomR + camera.position.y * 0.001
      this._cameraAltitudeM = camera.position.y
      this._cameraUp.set(0.0, 1.0, 0.0)
      this._cameraPositionKm.set(0.0, viewHeightKm, 0.0)
    }

    this.skyViewLUT.viewHeight = viewHeightKm
    this.sky.viewHeight.value = viewHeightKm
    this.sky.upVector.value.copy(this._cameraUp)

    // The SkyView LUT's baked-in sun zenith is defined against the camera's
    // LOCAL up. In planet mode, moving around the sphere tilts local up, so
    // the effective sun elevation changes (the sun "sets" as you fly around
    // the planet) — re-derive it every camera update. Also refresh the cube
    // bake when the frame drifts meaningfully: background + IBL are baked
    // from the same LUT and would otherwise keep the stale sun frame.
    //
    // Both comparisons run against the state at the LAST render (recorded in
    // update()), not the previous frame. Frame-to-frame deltas can each stay
    // under threshold while slowly accumulating unbounded drift — a slow
    // planet orbit would otherwise never re-bake the cube.
    this._syncSkyViewSunFrame()
    if (!(Math.abs(this._skyViewSunZenith - this._lastCubeZenith) <= 1e-3)) {
      this.cubeDirty = true
    }

    // Altitude also changes what the cube holds (the SkyView LUT is baked at
    // one viewHeight). Re-bake once the camera has moved far enough for the
    // sky to visibly differ: 100 m, or 2% of altitude once that is larger,
    // so a walking camera never re-bakes and a climbing one does so in steps.
    const cubeHeightTolKm = Math.max(0.1, 0.02 * Math.abs(this._cameraAltitudeM) * 0.001)
    if (!(Math.abs(viewHeightKm - this._lastCubeHeightKm) <= cubeHeightTolKm)) {
      this.cubeDirty = true
    }

    if (this.aerialPerspectiveLUT) {
      this.aerialPerspectiveLUT.setCamera(camera, { planetCenter })
    }

    // Only mark the SkyView LUT stale when an input it actually reads has
    // changed. `Sky.update(camera)` calls setCamera unconditionally every
    // frame; before this guard that re-rendered the SkyView LUT per frame
    // even with a fully static camera and sun.
    // 1 m absolute, or 0.5% of altitude once that is larger — the old 1 mm
    // threshold re-rendered the LUT every frame for any camera with vertical
    // jitter, and nothing on screen changes over a metre.
    const heightTolKm = Math.max(1e-3, 0.005 * Math.abs(this._cameraAltitudeM) * 0.001)
    const heightChanged = !(Math.abs(viewHeightKm - this._lastSkyViewHeightKm) <= heightTolKm)
    const zenithChanged = !(Math.abs(this._skyViewSunZenith - this._lastSkyViewZenith) <= 1e-6)
    if (heightChanged || zenithChanged) {
      this.cameraDirty = true
    }
  }

  /**
   * Push the sun direction into the SkyView LUT's Z-up local frame, using the
   * sun's zenith cosine *relative to the camera's local up* — not the flat
   * world +Y. The LUT's horizon-packed parameterization is only valid when its
   * baked sun zenith matches the sun-vs-local-up angle the mesh computes its
   * sample scalars against (`SkyAtmosphereMesh` uses `upVector`, which
   * `setCamera` keeps radial in planet mode).
   *
   * Flat mode: cameraUp = +Y, so `sunVec · up = sin(elevation)` — identical to
   * the historical behaviour.
   */
  _syncSkyViewSunFrame(): void {
    const sinEff = MathUtils.clamp(this._sunVec.dot(this._cameraUp), -1.0, 1.0)
    const cosEff = Math.sqrt(Math.max(0.0, 1.0 - sinEff * sinEff))
    this._skyViewSunZenith = sinEff
    // The setter copies into the uniform, so a reused scratch vector is safe.
    this.skyViewLUT.sunDirection = this._skyViewSunVec.set(cosEff, 0.0, sinEff)
  }

  /**
   * Set sun direction from (elevation, azimuth) in degrees. Convention matches
   * the legacy example:
   *   phi   = 90 - elevation   (polar angle from +Y)
   *   theta = azimuth
   *
   * The resulting Y-up world vector goes to the sky mesh. The SkyView LUT lives
   * in a Z-up local frame; we feed it a vector whose z-component equals the
   * sun's zenith cosine (= sin(elevation) = world.y) so its internal
   * `dot(up=(0,0,1), sunDir)` lands on the correct value. The LUT does not use
   * sun azimuth internally — azimuth is consumed by the mesh at sample time via
   * `lightViewCosAngle`.
   */
  setSun({ elevation, azimuth }: { elevation: number; azimuth: number }): void {
    // Structural early-out: an object-valued `sunDirection` prop re-created
    // every render (React) — or any caller re-applying the same value every
    // frame — would otherwise re-mark sunDirty/cubeDirty and force a
    // SkyView + cube + PMREM re-bake for no actual change. `_lastSun*`
    // starts at NaN so the first call always applies. Listeners are
    // intentionally skipped on this path — nothing they'd observe changed.
    //
    // This does NOT starve `setCamera()`'s per-frame frame-drift resync:
    // `setCamera()` recomputes `_skyViewSunZenith` itself via
    // `_syncSkyViewSunFrame()` on every call (reading `_sunVec` /
    // `_cameraUp` directly), independent of whether `setSun()` ran this
    // frame — see that method's dirtying logic below.
    if (elevation === this._lastSunElevation && azimuth === this._lastSunAzimuth) return
    this._lastSunElevation = elevation
    this._lastSunAzimuth = azimuth

    const phi = MathUtils.degToRad(90 - elevation)
    const theta = MathUtils.degToRad(azimuth)

    this._sunVec.setFromSphericalCoords(1, phi, theta)

    // Y-up world sun → mesh uniform (same Vector3 instance is safe; uniform
    // tracks the internal reference).
    this.sky.sunDirection.value.copy(this._sunVec)

    // Z-up sun for SkyView LUT — derived from the sun vector *relative to the
    // camera's local up* (see _syncSkyViewSunFrame). In flat mode cameraUp is
    // +Y and this reduces to z = sin(elevation), the historical behaviour.
    this._syncSkyViewSunFrame()

    // AP LUT consumes the Y-up world sun directly (matches the integrator's
    // frame-invariant scalar-only consumption).
    if (this.aerialPerspectiveLUT) {
      this.aerialPerspectiveLUT.setSunDirection(this._sunVec)
    }

    this.sunDirty = true
    this.cubeDirty = true

    for (const fn of this._sunListeners) fn(this._sunVec)
  }

  /**
   * Subscribe to sun-direction changes. The listener fires after every
   * `setSun()` call with the current Y-up world-space sun vector (passed by
   * reference — clone in your callback if you need to keep a copy).
   *
   * @param {(sunVec: Vector3) => void} fn
   * @returns {() => void} unsubscribe function
   */
  addSunListener(fn: (sunVec: Vector3) => void): () => void {
    this._sunListeners.add(fn)
    return () => this._sunListeners.delete(fn)
  }

  removeSunListener(fn: (sunVec: Vector3) => void): void {
    this._sunListeners.delete(fn)
  }

  setAtmosphereParams(partial: any): void {
    const prevSunAngularRadius = this.atmosphereParams.sunAngularRadius
    const next = mergeAtmosphereParams(this.atmosphereParams, partial)

    // Structural early-out: an object-valued `atmosphere` prop re-created
    // every render (React) would otherwise re-mark atmosDirty every time,
    // forcing a full Transmittance + MultiScatter + SkyView + cube + PMREM
    // rebake for no actual change. Compare only the keys the caller
    // provided against the *current* merged params — numbers by `===`,
    // Vector3 by `.equals()` (a fresh clone from `mergeAtmosphereParams`
    // never `===` the old instance even when the values match). An empty
    // `partial` compares as unchanged (vacuously — no keys differ).
    if (partial) {
      let changed = false
      for (const key of Object.keys(partial)) {
        const cur = (this.atmosphereParams as unknown as Record<string, unknown>)[key]
        const nxt = (next as unknown as Record<string, unknown>)[key]
        const differs = cur instanceof Vector3 ? !(nxt instanceof Vector3 && cur.equals(nxt)) : cur !== nxt
        if (differs) {
          changed = true
          break
        }
      }
      if (!changed) return
    }

    this.atmosphereParams = next
    updateAtmosphereUniforms(this.atmosphereUniforms, this.atmosphereParams)

    // Propagate sunAngularRadius to the disc only when it actually changes.
    // `Sky.setPreset` passes a full param set that always carries the Earth
    // default, and re-applying it would clobber a disc size the caller set
    // through `Sky.setSunDisc({ angularDiameter })`.
    if (partial && typeof partial.sunAngularRadius === 'number' && partial.sunAngularRadius !== prevSunAngularRadius) {
      this.sky.setSunAngularRadius(partial.sunAngularRadius)
    }

    this.atmosDirty = true
    this.cubeDirty = true
  }

  /**
   * Assign (or clear) a sky grade — the authored per-time-of-day table in
   * `src/grade.ts`. Bakes it into the sky mesh's tables (CPU, sub-millisecond)
   * and subscribes to its changes, so editing the grade re-bakes the tables
   * and the cube. It lives in uniforms and tables on the sky mesh, so it
   * never touches the atmosphere LUTs: editing costs what moving the sun does.
   */
  setGrade(grade: SkyGrade | null): void {
    if (grade === this._grade) return
    this._gradeUnsubscribe?.()
    this._gradeUnsubscribe = null
    this._grade = grade
    const u = this.sky.gradeUniforms
    u.fillScale.value = 1
    uploadGrade(u, grade)
    if (grade) {
      this._gradeUnsubscribe = grade.onChange(() => {
        uploadGrade(u, grade)
        this._gradeSyncedRevision = -1
        this.cubeDirty = true
        for (const fn of this._gradeListeners) fn(grade)
      })
    } else {
      applyGradeEvaluation(u, { index: 0, fraction: 0, w: 0, matrix: [1, 0, 0, 0, 1, 0, 0, 0, 1], ambient: null })
    }
    this._gradeSyncedRevision = -1
    this._syncGrade()
    this.cubeDirty = true
    for (const fn of this._gradeListeners) fn(grade)
  }

  get grade(): SkyGrade | null {
    return this._grade
  }

  /**
   * Subscribe to grade changes: fires when a grade is assigned or cleared and
   * after every edit to the assigned one. `SkyAmbient` uses it.
   *
   * @returns unsubscribe function
   */
  addGradeListener(fn: (grade: SkyGrade | null) => void): () => void {
    this._gradeListeners.add(fn)
    return () => this._gradeListeners.delete(fn)
  }

  /**
   * Point the grade uniforms at the sun's place between keyframes. Keyed on
   * the sun's elevation against the camera's local up (the same angle the
   * Sky-View LUT is built for), so a grade follows the sun around a planet.
   */
  _syncGrade(): void {
    const grade = this._grade
    if (!grade) return
    const zenith = this._skyViewSunZenith
    if (zenith === this._gradeSyncedZenith && grade.revision === this._gradeSyncedRevision) return
    this._gradeSyncedZenith = zenith
    this._gradeSyncedRevision = grade.revision
    const elevationDeg = MathUtils.radToDeg(Math.asin(MathUtils.clamp(zenith, -1, 1)))
    applyGradeEvaluation(this.sky.gradeUniforms, grade.evaluate(elevationDeg))
  }

  /**
   * Per-channel sky tint (Unreal `SkyLuminanceFactor`). Uniform on the sky
   * mesh, so only cube + PMREM re-bake. Haze shares the same uniform via
   * `applyHaze`, so AP inscatter is graded identically.
   */
  setSkyLuminanceFactor(factor: Vector3 | { x: number; y: number; z: number } | number[]): void {
    const v = this.sky.skyLuminanceFactor.value as Vector3
    if (factor instanceof Vector3) v.copy(factor)
    else if (Array.isArray(factor)) v.fromArray(factor)
    else v.set(factor.x, factor.y, factor.z)
    this.cubeDirty = true
  }

  /**
   * Colour of the sun as a light source (linear RGB). Uniform on the sky
   * mesh — tints the sky before the grade and the sun disc — so only cube +
   * PMREM re-bake. Haze shares the uniform via `applyHaze`; `SkySun` follows
   * through `addSunColorListener`.
   */
  setSunColor(color: Vector3 | { x: number; y: number; z: number } | number[]): void {
    const v = this.sky.sunColor.value as Vector3
    if (color instanceof Vector3) v.copy(color)
    else if (Array.isArray(color)) v.fromArray(color)
    else v.set(color.x, color.y, color.z)
    this.cubeDirty = true

    for (const fn of this._sunColorListeners) fn(v)
  }

  /**
   * Subscribe to sun-colour changes. The listener receives the current
   * colour by reference — clone it if you need to keep a copy.
   *
   * @returns unsubscribe function
   */
  addSunColorListener(fn: (sunColor: Vector3) => void): () => void {
    this._sunColorListeners.add(fn)
    return () => this._sunColorListeners.delete(fn)
  }

  /**
   * Mark the cube bake as stale. Useful when something mutated sky uniforms
   * directly without going through setSun/setAtmosphereParams.
   */
  markCubeDirty(): void {
    this.cubeDirty = true
  }

  /**
   * Toggle the below-horizon Y-mirror on the cube bake. When `true`, the
   * next bake fills the cube's lower hemisphere with a clean Y-mirror of
   * the sky instead of the LUT's lit-ground-albedo content; the live sky
   * mesh in the main scene is unaffected. Forces a cube re-bake.
   */
  setMirrorBelowHorizon(flag: boolean): void {
    this._mirrorBelowHorizon = !!flag
    this.cubeDirty = true
  }

  /**
   * Mode B factory — return a sky mesh that the caller can add to their main
   * scene as a far-plane background. Shares the underlying material and
   * uniforms with the baker's internal `this.sky`, so `setSun` / `setCamera`
   * propagate automatically to both meshes.
   *
   * Use this when you want a *live* sky (per-frame `setCamera`-driven Sky-View
   * sample, sun-disc visible) instead of using `baker.texture` as a static
   * `scene.background`. The cube bake still runs on sun-dirty for IBL — the
   * filtered `baker.environmentTexture` remains the recommended
   * `scene.environment`.
   *
   * Sun disc is enabled by default as a child mesh, outside the cube bake.
   * Its geometry/material are owned by the baker and released on disposal.
   *
   * @param {object} [opts]
   * @param {number} [opts.scale=450000] uniform scale of the sky box.
   * @param {boolean} [opts.showSunDisc=true] flip the disc on for all meshes
   *   sharing this material; the cube bake still hides it.
   * @returns {THREE.Mesh}
   */
  createSkyMesh({ scale = 450000, showSunDisc = true }: { scale?: number; showSunDisc?: boolean } = {}): Mesh {
    // Shared material → shared uniform nodes → setSun / setCamera updates
    // hit both meshes. Re-using the same geometry is also fine.
    const mesh = new Mesh(this.sky.geometry, this.sky.material)
    mesh.scale.setScalar(scale)
    mesh.frustumCulled = false
    // Draw after opaque geometry, so the depth test rejects every sky pixel
    // it hides before shading (see `SkyAtmosphereMesh`). Transparent objects
    // are a later list in three and still draw over the sky.
    mesh.renderOrder = SKY_RENDER_ORDER

    // A live sky also gets a screen-resolution sun mesh. High-level Sky and
    // SkySun coordinate these with their background/light discs on attachment.
    const disc = new SkyCelestialDisc(this, 'sun')
    mesh.add(disc)
    this._liveSunDiscs.add(disc)
    this.sky.sunDiscOnSky.value = 0
    mesh.addEventListener('added', () => this._onLiveMeshChanged?.())
    mesh.addEventListener('removed', () => this._onLiveMeshChanged?.())

    if (showSunDisc) this.sky.showSunDisc.value = 1.0

    return mesh
  }

  /**
   * Compile the pipelines of the first bake without blocking: the three LUT
   * passes, the cube capture of the sky, the aerial-perspective compute pass
   * and the IBL prefilter. Started by the constructor; this returns that same
   * promise. `update()` defers its bakes until it settles (with one console
   * warning), so await it before the render loop to bake on the first frame.
   *
   * Why: Chrome compiles WebGPU shaders in its GPU process. A pipeline three
   * first meets during a draw is created synchronously and stalls that
   * process until the compile finishes, right as the first frame is being
   * prepared; on Windows (WGSL → HLSL → DXC/FXC) that is hundreds of ms per
   * shader. These are off-scene draws, so `renderer.compileAsync(scene,
   * camera)` never reaches them. On WebGPU nothing in the sky's bake then
   * compiles synchronously.
   */
  compileAsync(): Promise<void> {
    if (!this._compile) {
      this._compiled = false
      const settle = () => {
        this._compiled = true
        // A bake skipped while compiling runs now, so a scene that called
        // update() only once still gets its sky.
        if (this._deferredBake && !this._disposed) {
          this._deferredBake = false
          this.update()
        }
      }
      // A failed compile only means the bake compiles what is left itself.
      this._compile = this._compileAll().then(settle, (err) => {
        console.warn('@pmndrs/sky: compiling the sky’s shaders failed; they compile on first use instead.', err)
        settle()
      })
    }
    return this._compile
  }

  private async _compileAll(): Promise<void> {
    const renderer = this.renderer
    // Every compile below reads the renderer state synchronously, which only
    // holds once the backend exists (otherwise three awaits `init()` first).
    if (typeof renderer.init === 'function') await renderer.init()
    // The render compiles queue themselves and run one at a time: three r187
    // breaks when two `compileAsync` calls overlap on one renderer (issue #66).
    // Each sets up its own target, and runs with no MRT, when its turn comes.
    const pending: Promise<void>[] = [
      this.transmittanceLUT.compileAsync(),
      this.multiScatterLUT.compileAsync(),
      this.skyViewLUT.compileAsync(),
      // One pipeline serves all six faces; the bake-only uniforms don't
      // change the shader.
      compileIntoTarget(renderer, this.skyScene, this.cubeCamera.children[0], this.cubeRenderTarget),
    ]
    // Compute compiles keep no state on the renderer between awaits, so they
    // run alongside.
    if (this.aerialPerspectiveLUT) pending.push(this.aerialPerspectiveLUT.compileAsync())
    // SkyPmrem's compute pipelines, started at construction.
    pending.push(this.pmrem.ready)
    await Promise.all(pending)
  }

  /**
   * Caller-driven. Does nothing unless something is dirty. Re-runs only the
   * stages of the pipeline whose inputs changed.
   *
   * Safe to call with an MRT active (`renderer.setMRT(mrt({ output, normal }))`):
   * every internal draw — the LUT passes, the cube capture and three's PMREM
   * generator — runs with the MRT cleared, and the caller's MRT, render
   * target, cube face and mip level are restored afterwards, also when a draw
   * throws. A bake that throws leaves the baker dirty, so the next call
   * retries it.
   */
  update(): void {
    if (!this._compiled) {
      // The shader warm-up is still running. Baking now would compile every
      // pipeline it is compiling synchronously; bake when it settles instead.
      this._deferredBake = true
      if (!this._warnedDeferred) {
        this._warnedDeferred = true
        console.warn(
          '@pmndrs/sky: update() ran before the sky’s shaders finished compiling, so the sky appears a few frames ' +
            'late instead of compiling them synchronously. Await sky.compileAsync() before your render loop to ' +
            'have it on the first frame.',
        )
      }
      return
    }
    // Cheap (a comparison unless the sun moved or the grade changed), and the
    // live sky mesh reads these uniforms too, so it runs before the early-out.
    this._syncGrade()

    const skyDirty = this.atmosDirty || this.sunDirty || this.cameraDirty
    if (!this.cubeDirty && !skyDirty) {
      // Nothing changed this frame — but a throttled or sliced IBL refresh
      // may still be pending or in flight.
      this.pmrem.tick()
      return
    }

    // 1. LUTs
    if (this.atmosDirty) {
      this.transmittanceLUT.render()
      this.multiScatterLUT.render()
      this.skyViewLUT.render()
    } else if (this.sunDirty || this.cameraDirty) {
      // T and MS are sun-/camera-independent; only SkyView needs a refresh.
      this.skyViewLUT.render()
    }

    if (skyDirty) {
      // Record what the SkyView LUT was rendered with, so setCamera() can
      // skip re-marking it dirty until an input meaningfully changes.
      this._lastSkyViewHeightKm = this.sky.viewHeight.value
      this._lastSkyViewZenith = this._skyViewSunZenith
    }

    // 2. Cube bake — sun disc OFF to keep PMREM clean (see PLAN.md risk #3).
    // Skip the cube re-bake if only camera moved without other state change
    // (the IBL doesn't care about main-camera position).
    const skyContentChanged = this.atmosDirty || this.sunDirty || this.cubeDirty
    if (skyContentChanged) {
      // Throws leave every dirty flag set (they are cleared at the end), so
      // the next update() retries the whole bake.
      this._captureCube()

      // 3. PMREM. On WebGPU, SkyPmrem re-filters it in one compute pass
      // (~1 ms) on every change, into a target it allocated up front. On
      // WebGL, three's generator runs throttled and time-sliced
      // (PmremScheduler). Either way there is one persistent target, so
      // `environmentTexture` never changes identity — a new texture object
      // every tick invalidates the TSL pipeline cache for every material that
      // references the environment node (see Changelog 0.1.3).
      this.pmrem.markDirty()

      // The cube now holds this sun frame + altitude; drift is measured from here.
      this._lastCubeZenith = this._skyViewSunZenith
      this._lastCubeHeightKm = this.sky.viewHeight.value
    }

    this.pmrem.tick()

    this.sunDirty = false
    this.atmosDirty = false
    this.cubeDirty = false
    this.cameraDirty = false

    if (skyContentChanged) for (const fn of this._bakeListeners) fn()
  }

  /**
   * Subscribe to cube re-bakes. The listener fires at the end of every
   * `update()` that re-baked the cube, i.e. after any change to what the sky
   * shows: sun, atmosphere, exposure (`luminanceScale`), sun colour, grade, or
   * a camera move large enough to change the baked sky (100 m, or 2 % of the
   * altitude). A physical `SkySun` uses it to follow the exposure, the
   * atmosphere and the camera's altitude without per-frame work.
   *
   * @returns unsubscribe function
   */
  addBakeListener(fn: () => void): () => void {
    this._bakeListeners.add(fn)
    return () => this._bakeListeners.delete(fn)
  }

  /**
   * Render the six cube faces with the bake-only display state. Isolated from
   * the caller's renderer state (see `drawState.ts`): the MRT is cleared for
   * the capture, and the MRT, render target, cube face and mip level are
   * restored afterwards, together with the sky uniforms the bake overrides
   * and the state `CubeCamera.update` itself only restores on success.
   */
  private _captureCube(): void {
    const renderer = this.renderer
    const sky = this.sky
    const cubeTexture = this.cubeRenderTarget.texture
    const xr = renderer.xr
    const prevXr = xr ? xr.enabled : false
    const prevGenerateMipmaps = cubeTexture.generateMipmaps
    const prevShowSunDisc = sky.showSunDisc.value
    const prevShowMoonDisc = sky.showMoonDisc.value
    const prevMirror = sky.mirrorBelowHorizon.value

    // Sun and moon discs off to keep PMREM clean (see PLAN.md risk #3).
    sky.showSunDisc.value = 0
    sky.showMoonDisc.value = 0
    // Resolved stars are never part of this bake — at cube resolution they
    // smear into multi-pixel blobs. `SkyStars` draws them as sprites in the
    // main scene; only the low-frequency Milky Way glow is baked.
    // Opt-in: fold below-horizon view rays to above-horizon so the
    // cube's lower hemisphere bakes a clean Y-mirror of the sky
    // instead of the LUT's lit-ground-albedo colour.
    sky.mirrorBelowHorizon.value = this._mirrorBelowHorizon ? 1.0 : 0.0

    beginSkyDraw(renderer, _drawState)
    try {
      this.cubeCamera.update(renderer, this.skyScene)
    } finally {
      endSkyDraw(renderer, _drawState)
      if (xr) xr.enabled = prevXr
      cubeTexture.generateMipmaps = prevGenerateMipmaps
      sky.showSunDisc.value = prevShowSunDisc
      sky.showMoonDisc.value = prevShowMoonDisc
      sky.mirrorBelowHorizon.value = prevMirror
    }
  }

  /**
   * Run the per-frame Aerial Perspective LUT compute pass. Caller invokes
   * each frame after `setCamera()` has been called. Cheap (~1ms on mid GPU).
   *
   * Separated from `update()` because AP must refresh per frame regardless
   * of dirty flags, while `update()` is dirty-driven. A compute dispatch, so
   * the caller's MRT and render target play no part in it.
   */
  async updateAerialPerspective(): Promise<void> {
    // Nothing to sample yet while the shaders compile (see update()).
    if (!this.aerialPerspectiveLUT || !this._compiled) return
    await this.aerialPerspectiveLUT.render()
  }

  dispose(): void {
    this._disposed = true
    this._onLiveMeshChanged = undefined
    for (const disc of this._liveSunDiscs) disc.dispose()
    this._liveSunDiscs.clear()
    this.transmittanceLUT.dispose()
    this.multiScatterLUT.dispose()
    this.skyViewLUT.dispose()
    if (this.aerialPerspectiveLUT) this.aerialPerspectiveLUT.dispose()

    this.cubeRenderTarget.dispose()
    this.pmrem.dispose()
    this._pmremGenerator?.dispose()

    if (this.sky.material) (this.sky.material as Material).dispose()
    if (this.sky.geometry) this.sky.geometry.dispose()
    // The Milky Way placeholder is a GPU-uploaded DataTexture owned by the mesh.
    this.sky._milkyWayPlaceholder.dispose()
    this._gradeUnsubscribe?.()
    this._gradeUnsubscribe = null
    this._grade = null
    disposeGradeUniforms(this.sky.gradeUniforms)

    this.skyScene.remove(this.sky)
    this.skyScene.remove(this.cubeCamera)

    // Drop SkySun / SkyMoon / SkyHelper closures so a disposed baker does not
    // keep them (and whatever they capture) alive.
    this._sunListeners.clear()
    this._sunColorListeners.clear()
    this._bakeListeners.clear()
    this._gradeListeners.clear()
  }
}
