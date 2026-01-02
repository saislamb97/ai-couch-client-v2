// components/AvatarCanvas.tsx
import * as React from 'react'
import * as THREE from 'three'
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js'
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js'

type AvatarCanvasProps = {
  glbUrl: string
  getVisemeFrame: () => ArrayLike<number> | null
  className?: string
  height?: number | string
  zoom?: number
}

/** ARKit-15 order MUST match server (tts_stt.py) */
const ARKIT = [
  'jawOpen',
  'mouthFunnel',
  'mouthClose',
  'mouthPucker',
  'mouthSmileLeft',
  'mouthSmileRight',
  'mouthLeft',
  'mouthRight',
  'mouthFrownLeft',
  'mouthFrownRight',
  'mouthDimpleLeft',
  'mouthDimpleRight',
  'mouthStretchLeft',
  'mouthStretchRight',
  'tongueOut',
] as const

const DIM = 15 as const

// RPM / common ARKit naming variants
const ARKIT_ALIASES: readonly (readonly string[])[] = [
  ['jawOpen', 'jaw_open', 'jaw', 'jawopen'], // 0
  ['mouthFunnel', 'mouth_funnel', 'mouthfunnel'], // 1
  ['mouthClose', 'mouth_close', 'mouthClosed', 'mouthclosed'], // 2
  ['mouthPucker', 'mouth_pucker', 'mouthPurse', 'mouthpurse'], // 3
  ['mouthSmileLeft', 'mouthSmile_L', 'mouthSmileL', 'mouth_smile_l'], // 4
  ['mouthSmileRight', 'mouthSmile_R', 'mouthSmileR', 'mouth_smile_r'], // 5
  ['mouthLeft', 'mouth_left'], // 6
  ['mouthRight', 'mouth_right'], // 7
  ['mouthFrownLeft', 'mouthFrown_L', 'mouthFrownL', 'mouth_frown_l'], // 8
  ['mouthFrownRight', 'mouthFrown_R', 'mouthFrownR', 'mouth_frown_r'], // 9
  ['mouthDimpleLeft', 'mouthDimple_L', 'mouthDimpleL', 'mouth_dimple_l'], // 10
  ['mouthDimpleRight', 'mouthDimple_R', 'mouthDimpleR', 'mouth_dimple_r'], // 11
  ['mouthStretchLeft', 'mouthStretch_L', 'mouthStretchL', 'mouth_stretch_l'], // 12
  ['mouthStretchRight', 'mouthStretch_R', 'mouthStretchR', 'mouth_stretch_r'], // 13
  ['tongueOut', 'tongue_out', 'tongue'], // 14
]

const normKey = (s: string) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '')
const clamp01 = (x: number) => (Number.isFinite(x) ? THREE.MathUtils.clamp(x, 0, 1) : 0)

function isFrameLike(v: any): v is ArrayLike<number> {
  return !!v && typeof v === 'object' && typeof (v as any).length === 'number'
}

function pickBestMorphIndex(dictNorm: Record<string, number>, want: string): number | null {
  const w = normKey(want)
  if (!w) return null
  if (dictNorm[w] != null) return dictNorm[w]

  const keys = Object.keys(dictNorm)
  if (!keys.length) return null

  let bestIdx: number | null = null
  let bestScore = -1

  // suffix match best for "Wolf3D_Head.jawOpen"
  for (const k of keys) {
    if (k.endsWith(w)) {
      const score = 1000 - (k.length - w.length)
      if (score > bestScore) {
        bestScore = score
        bestIdx = dictNorm[k]
      }
    }
  }
  if (bestIdx != null) return bestIdx

  // contains match last
  for (const k of keys) {
    if (k.includes(w)) {
      const score = 100 - (k.length - w.length)
      if (score > bestScore) {
        bestScore = score
        bestIdx = dictNorm[k]
      }
    }
  }
  return bestIdx
}

function pickBestMorphIndexMulti(dictNorm: Record<string, number>, wants: readonly string[]): number | null {
  for (const w of wants) {
    const idx = pickBestMorphIndex(dictNorm, w)
    if (idx != null) return idx
  }
  return null
}

/* ---------------- face framing ---------------- */
const HEAD_NAMES = ['HeadTop_End', 'HeadTop', 'Head', 'J_Bip_C_Head', 'mixamorigHead', 'CC_Base_Head', 'HED', 'head'].map((s) =>
  s.toLowerCase()
)
const NECK_NAMES = ['Neck', 'J_Bip_C_Neck', 'mixamorigNeck', 'CC_Base_Neck', 'neck'].map((s) => s.toLowerCase())

// jaw-bone fallback (if no morphs)
const JAW_NAMES = ['Jaw', 'jaw', 'J_Bip_C_Jaw', 'mixamorigJaw', 'CC_Base_Jaw', 'jaw_end', 'Jaw_End'].map((s) => s.toLowerCase())

function findNode(root: THREE.Object3D, namesLower: string[]): THREE.Object3D | null {
  let hit: THREE.Object3D | null = null
  root.traverse((o) => {
    if (hit) return
    const n = (o.name || '').toLowerCase()
    if (namesLower.some((c) => n === c || n.endsWith(c))) hit = o
  })
  return hit
}

function frameFaceStrict(avatarRoot: THREE.Object3D, camera: THREE.PerspectiveCamera, controls: OrbitControls, zoom: number) {
  avatarRoot.updateMatrixWorld(true)
  camera.updateMatrixWorld(true)

  const bboxAll = new THREE.Box3().setFromObject(avatarRoot)
  const H = Math.max(0.01, bboxAll.max.y - bboxAll.min.y)

  const head = findNode(avatarRoot, HEAD_NAMES)
  const neck = findNode(avatarRoot, NECK_NAMES)

  const headPos = new THREE.Vector3()
  const neckPos = new THREE.Vector3()
  const centerXZ = new THREE.Vector3((bboxAll.min.x + bboxAll.max.x) / 2, 0, (bboxAll.min.z + bboxAll.max.z) / 2)

  let target = new THREE.Vector3(centerXZ.x, bboxAll.max.y - H * 0.06, centerXZ.z)
  let span = Math.min(0.28, H * 0.24)

  if (head) head.getWorldPosition(headPos)
  if (neck) neck.getWorldPosition(neckPos)

  if (head) {
    if (neck) span = Math.max(0.12, Math.min(0.35, (headPos.y - neckPos.y) * 1.6))
    target.set(headPos.x, headPos.y - span * 0.18, headPos.z)
  } else {
    const top = bboxAll.max.y
    const shoulder = bboxAll.min.y + H * 0.7
    span = Math.max(0.12, Math.min(0.35, (top - shoulder) * 1.4))
    target.set(centerXZ.x, top - span * 0.55, centerXZ.z)
  }

  span = span / Math.max(zoom, 0.001)
  const dist = (span * 0.5) / Math.tan(THREE.MathUtils.degToRad(camera.fov * 0.5))

  controls.target.copy(target)
  camera.position.set(target.x, target.y, target.z + Math.max(0.28, dist))
  camera.updateProjectionMatrix()
  controls.minDistance = Math.max(0.2, dist * 0.4)
  controls.maxDistance = Math.max(0.8, dist * 2.5)
  controls.update()
}

type TargetMaps = {
  influences: number[]
  map: Int16Array
  controlled: number[]
  hasJawOpen: boolean
}

function buildMap(dictNorm: Record<string, number>) {
  const mapIdx = new Int16Array(DIM).fill(-1)
  const controlled: number[] = []

  for (let i = 0; i < DIM; i++) {
    const wants = ARKIT_ALIASES[i] || [ARKIT[i]]
    const idx = pickBestMorphIndexMulti(dictNorm, wants)
    if (idx != null) {
      mapIdx[i] = idx
      controlled.push(idx)
    }
  }

  return { mapIdx, controlled, hasJawOpen: mapIdx[0] >= 0 }
}

export default function AvatarCanvas({ glbUrl, getVisemeFrame, className = '', height = 180, zoom = 2 }: AvatarCanvasProps) {
  const hostRef = React.useRef<HTMLDivElement>(null)

  const targetsRef = React.useRef<TargetMaps[]>([])
  const curFrameRef = React.useRef<Float32Array>(new Float32Array(DIM))

  // jaw bone fallback
  const jawRef = React.useRef<THREE.Object3D | null>(null)
  const jawBaseRot = React.useRef<THREE.Euler | null>(null)
  const anyJawMorphRef = React.useRef<boolean>(false)

  React.useEffect(() => {
    const el = hostRef.current
    if (!el || !glbUrl) return

    const scene = new THREE.Scene()
    scene.background = new THREE.Color(0xf8fafc)

    const w = el.clientWidth
    const h = Math.max(1, el.clientHeight)

    const camera = new THREE.PerspectiveCamera(26, w / h, 0.1, 100)
    camera.position.set(0, 1.55, 1.0)

    const renderer = new THREE.WebGLRenderer({ antialias: true })
    renderer.outputColorSpace = THREE.SRGBColorSpace
    renderer.toneMapping = THREE.ACESFilmicToneMapping
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2))
    renderer.setSize(w, h)

    el.innerHTML = ''
    el.appendChild(renderer.domElement)

    scene.add(new THREE.HemisphereLight(0xffffff, 0x8899aa, 0.35))
    const key = new THREE.DirectionalLight(0xffffff, 1.0)
    key.position.set(1, 1.8, 2.2)
    scene.add(key)
    const fill = new THREE.DirectionalLight(0xffffff, 0.7)
    fill.position.set(-1.6, 1.4, 0.6)
    scene.add(fill)
    const rim = new THREE.DirectionalLight(0xffffff, 0.45)
    rim.position.set(0.6, 1.7, -2.2)
    scene.add(rim)

    const controls = new OrbitControls(camera, renderer.domElement)
    controls.enablePan = false
    controls.enableDamping = true
    controls.minDistance = 0.32
    controls.maxDistance = 2.5
    controls.target.set(0, 1.55, 0)

    const ro = new ResizeObserver(() => {
      const w2 = el.clientWidth
      const h2 = Math.max(1, el.clientHeight)
      camera.aspect = w2 / h2
      camera.updateProjectionMatrix()
      renderer.setSize(w2, h2)
    })
    ro.observe(el)

    const loader = new GLTFLoader().setCrossOrigin('anonymous')

    loader.load(
      glbUrl,
      (gltf) => {
        const root = gltf.scene || gltf.scenes?.[0]
        if (!root) return
        scene.add(root)
        scene.updateMatrixWorld(true)
        root.updateMatrixWorld(true)

        targetsRef.current = []
        anyJawMorphRef.current = false

        // jaw bone fallback
        jawRef.current = findNode(root, JAW_NAMES)
        jawBaseRot.current = jawRef.current ? jawRef.current.rotation.clone() : null

        let meshesMapped = 0

        root.traverse((obj: any) => {
          if (!(obj?.isMesh && obj.morphTargetDictionary && obj.morphTargetInfluences)) return

          const dict: Record<string, number> = obj.morphTargetDictionary
          const dictNorm: Record<string, number> = {}
          for (const [k, v] of Object.entries(dict)) {
            const nk = normKey(k)
            if (nk && dictNorm[nk] == null) dictNorm[nk] = v
          }

          const m = buildMap(dictNorm)
          if (m.controlled.length) {
            targetsRef.current.push({
              influences: obj.morphTargetInfluences as number[],
              map: m.mapIdx,
              controlled: m.controlled,
              hasJawOpen: m.hasJawOpen,
            })
            anyJawMorphRef.current = anyJawMorphRef.current || m.hasJawOpen
            meshesMapped++
          }
        })

        if (!targetsRef.current.length) {
          console.warn('[AvatarCanvas] ⚠️ No ARKit mouth morph targets found. Will try jaw-bone fallback.')
          if (!jawRef.current) console.warn('[AvatarCanvas] ⚠️ No jaw bone found either. GLB likely has no mouth rig.')
        } else {
          console.log(`[AvatarCanvas] ✅ Mapped ARKit mouth morphs on ${meshesMapped} mesh(es).`)
        }

        try {
          frameFaceStrict(root, camera, controls, zoom)
          requestAnimationFrame(() => frameFaceStrict(root, camera, controls, zoom))
        } catch (e) {
          console.warn('[AvatarCanvas] framing error', e)
        }
      },
      undefined,
      (err) => {
        console.error('[AvatarCanvas] GLB load error:', err instanceof Error ? err.message : String(err))
      }
    )

    let raf = 0
    const loop = () => {
      raf = requestAnimationFrame(loop)
      controls.update()

      const f = getVisemeFrame()

      // Copy server frame exactly (no gain, no pow, no smoothing).
      if (isFrameLike(f) && f.length >= DIM) {
        for (let i = 0; i < DIM; i++) {
          const v = Number((f as any)[i])
          curFrameRef.current[i] = Number.isFinite(v) ? v : 0
        }
      } else {
        curFrameRef.current.fill(0)
      }

      const cur = curFrameRef.current

      // Apply to morph targets (1:1). We keep clamp01 ONLY as a safety guard for GLTF influences.
      if (targetsRef.current.length) {
        for (const t of targetsRef.current) {
          // clear only controlled morphs
          for (let k = 0; k < t.controlled.length; k++) t.influences[t.controlled[k]] = 0

          for (let i = 0; i < DIM; i++) {
            const idx = t.map[i]
            if (idx >= 0) {
              t.influences[idx] = clamp01(cur[i] ?? 0)
            }
          }
        }
      }

      // Jaw-bone fallback ONLY if there is no jawOpen morph anywhere.
      const jaw = jawRef.current
      const base = jawBaseRot.current
      if (jaw && base && !anyJawMorphRef.current) {
        const jawOpen = clamp01(cur[0] ?? 0)
        const strength = 0.85
        const targetX = base.x - jawOpen * 0.60 * strength
        jaw.rotation.x = THREE.MathUtils.lerp(jaw.rotation.x, targetX, 0.22)
        jaw.rotation.y = THREE.MathUtils.lerp(jaw.rotation.y, base.y, 0.10)
        jaw.rotation.z = THREE.MathUtils.lerp(jaw.rotation.z, base.z, 0.10)
      }

      renderer.render(scene, camera)
    }

    raf = requestAnimationFrame(loop)

    return () => {
      cancelAnimationFrame(raf)
      ro.disconnect()
      try {
        scene.traverse((obj: any) => {
          if (obj.isMesh) {
            obj.geometry?.dispose?.()
            if (obj.material) {
              const mats = Array.isArray(obj.material) ? obj.material : [obj.material]
              for (const m of mats) {
                m.map?.dispose?.()
                m.lightMap?.dispose?.()
                m.aoMap?.dispose?.()
                m.emissiveMap?.dispose?.()
                m.bumpMap?.dispose?.()
                m.normalMap?.dispose?.()
                m.roughnessMap?.dispose?.()
                m.metalnessMap?.dispose?.()
                m.envMap?.dispose?.()
                m.dispose?.()
              }
            }
          }
        })
        renderer.dispose()
      } catch {}

      targetsRef.current = []
      curFrameRef.current.fill(0)
      jawRef.current = null
      jawBaseRot.current = null
      anyJawMorphRef.current = false
    }
  }, [glbUrl, getVisemeFrame, zoom])

  const h = typeof height === 'number' ? `${height}px` : height || '320px'

  return (
    <div
      ref={hostRef}
      style={{ height: h }}
      className={`w-full rounded-lg border border-slate-200 bg-slate-100 overflow-hidden ${className || ''}`}
    />
  )
}

type RPMEmbedProps = {
  src: string
  onExported: (glbUrl: string) => void
  onReady?: () => void
  className?: string
}

export function RPMEmbed({ src, onExported, onReady, className }: RPMEmbedProps) {
  const frameRef = React.useRef<HTMLIFrameElement | null>(null)

  React.useEffect(() => {
    function onMessage(event: MessageEvent) {
      let data: any
      try {
        data = typeof event.data === 'string' ? JSON.parse(event.data) : event.data
      } catch {
        return
      }
      if (!data || data.source !== 'readyplayerme') return

      if (data.eventName === 'v1.frame.ready') {
        frameRef.current?.contentWindow?.postMessage(
          JSON.stringify({ target: 'readyplayerme', type: 'subscribe', eventName: 'v1.**' }),
          '*'
        )
        onReady?.()
      }
      if (data.eventName === 'v1.avatar.exported' && data.data?.url) {
        onExported(String(data.data.url))
      }
    }

    window.addEventListener('message', onMessage)
    return () => window.removeEventListener('message', onMessage)
  }, [onExported, onReady])

  return (
    <iframe
      ref={frameRef}
      className={className || 'w-full h-[70vh] rounded-xl border border-gray-200'}
      allow="camera *; microphone *; clipboard-write"
      src={src}
      title="Ready Player Me"
    />
  )
}
