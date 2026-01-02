// lib/viseme.ts
export const ARKIT_DIM = 15
export type VisemeFormat = 'arkit15'

export type VisemeClip = {
  // audio
  audioB64?: string
  audioMime?: string

  // visemes (server exact)
  frames: number[][]          // [n][15]
  times: number[]             // [n] seconds

  // server metadata (passed through)
  durationS: number
  durationMs?: number
  fps?: number
  frameMs?: number
  sampleRateHz?: number
  lipsyncMode?: string
  lipsyncStyle?: string

  format: VisemeFormat
}

function upperBound(arr: number[], x: number) {
  let lo = 0
  let hi = arr.length
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (arr[mid] <= x) lo = mid + 1
    else hi = mid
  }
  return lo
}

function lerp(a: number, b: number, t: number) {
  return a + (b - a) * t
}

function safeNum(x: any, fallback = 0) {
  const n = Number(x)
  return Number.isFinite(n) ? n : fallback
}

function formatToMime(fmt: string | undefined) {
  const f = String(fmt || '').toLowerCase()
  if (f === 'wav') return 'audio/wav'
  if (f === 'mp3') return 'audio/mpeg'
  if (f === 'opus') return 'audio/opus'
  if (f === 'aac') return 'audio/aac'
  if (f === 'flac') return 'audio/flac'
  if (f === 'pcm') return 'audio/L16'
  return 'audio/wav'
}

function b64ToBlobUrl(b64: string, mime: string) {
  const bin = atob(b64)
  const len = bin.length
  const bytes = new Uint8Array(len)
  for (let i = 0; i < len; i++) bytes[i] = bin.charCodeAt(i)
  const blob = new Blob([bytes], { type: mime })
  return URL.createObjectURL(blob)
}

/**
 * Server (tts_stt.py) produces:
 * - viseme: float[n][15]
 * - viseme_times: seconds[n]
 * - viseme_format: "arkit15"
 * - viseme_fps
 * - frame_ms
 * - duration_ms
 * - audio_format
 * - sample_rate_hz (optional)
 * - lipsync_mode
 * - lipsync_style
 *
 * This function intentionally does NOT apply gains/pows/smoothing/etc.
 * It passes through frames/times as-provided (with only NaN->0 guards).
 */
export function clipFromAudioResponse(msg: any): VisemeClip | null {
  const audioB64 = (msg?.audio as string) || ''
  const audioMime = formatToMime(msg?.audio_format)

  const rawFrames = Array.isArray(msg?.viseme) ? msg.viseme : []
  const rawTimes = Array.isArray(msg?.viseme_times) ? msg.viseme_times : []

  const fps = safeNum(msg?.viseme_fps, 0) || undefined
  const frameMs = safeNum(msg?.frame_ms, 0) || undefined
  const durationMs = safeNum(msg?.duration_ms, 0) || undefined
  const durationSFromMs = durationMs && durationMs > 0 ? durationMs / 1000 : 0

  const sampleRateHz = safeNum(msg?.sample_rate_hz, 0) || undefined
  const lipsyncMode = typeof msg?.lipsync_mode === 'string' ? msg.lipsync_mode : undefined
  const lipsyncStyle = typeof msg?.lipsync_style === 'string' ? msg.lipsync_style : undefined

  // allow audio-only
  if (!rawFrames.length) {
    return {
      audioB64,
      audioMime,
      frames: [],
      times: [],
      durationS: durationSFromMs,
      durationMs,
      fps,
      frameMs,
      sampleRateHz,
      lipsyncMode,
      lipsyncStyle,
      format: 'arkit15',
    }
  }

  const frames: number[][] = rawFrames
    .filter((f: any) => Array.isArray(f) && f.length >= ARKIT_DIM)
    .map((f: any) => {
      const out = new Array<number>(ARKIT_DIM)
      for (let i = 0; i < ARKIT_DIM; i++) out[i] = safeNum(f[i], 0)
      return out
    })

  // times: take as-is; if mismatch, rebuild from duration_ms (fallback only)
  let times = rawTimes.map((t: any) => safeNum(t, NaN)).filter((t: number) => Number.isFinite(t))

  if (times.length !== frames.length) {
    const durationS =
      durationSFromMs ||
      (fps ? Math.max(0, (frames.length - 1) / fps) : Math.max(0, (frames.length - 1) / 60))
    const step = durationS / Math.max(1, frames.length - 1)
    times = Array.from({ length: frames.length }, (_, i) => i * step)
  }

  const durationS = Math.max(0, safeNum(times[times.length - 1], 0))

  return {
    audioB64,
    audioMime,
    frames,
    times,
    durationS,
    durationMs,
    fps,
    frameMs,
    sampleRateHz,
    lipsyncMode,
    lipsyncStyle,
    format: 'arkit15',
  }
}

export type AudioVisemePlayer = {
  push: (clip: VisemeClip) => void
  getFrame: () => ArrayLike<number> | null
  stop: () => void
  setMuted: (m: boolean) => void
  unlock: () => void
}

export function createAudioVisemePlayer(): AudioVisemePlayer {
  let muted = false
  const queue: VisemeClip[] = []

  let active: {
    clip: VisemeClip
    audioEl: HTMLAudioElement | null
    url: string | null
    wallStartMs: number
  } | null = null

  const cur = new Float32Array(ARKIT_DIM)
  ;(cur as any).__viseme_format = 'arkit15' as const
  ;(cur as any).__t_s = 0

  function cleanupActive() {
    if (active?.audioEl) {
      try {
        active.audioEl.pause()
      } catch {}
      try {
        active.audioEl.onended = null
      } catch {}
      try {
        active.audioEl.onplay = null
      } catch {}
      try {
        active.audioEl.src = ''
      } catch {}
    }
    if (active?.url) {
      try {
        URL.revokeObjectURL(active.url)
      } catch {}
    }
  }

  function resyncWallToAudio(audioEl: HTMLAudioElement) {
    if (!active) return
    const t = Number.isFinite(audioEl.currentTime) ? audioEl.currentTime : 0
    active.wallStartMs = performance.now() - t * 1000
  }

  function startNext() {
    if (active || !queue.length) return

    const clip = queue.shift()!
    active = {
      clip,
      audioEl: null,
      url: null,
      wallStartMs: performance.now(),
    }

    if (!clip.audioB64) return
    if (muted) return

    const url = b64ToBlobUrl(clip.audioB64, clip.audioMime || 'audio/wav')
    const audioEl = new Audio(url)
    audioEl.preload = 'auto'

    audioEl.onended = () => {
      cleanupActive()
      active = null
      startNext()
    }

    audioEl.onplay = () => resyncWallToAudio(audioEl)

    active.audioEl = audioEl
    active.url = url

    audioEl.play().catch(() => {
      // autoplay blocked -> visemes still animate by wall clock
    })
  }

  function stop() {
    queue.length = 0
    cleanupActive()
    active = null
    cur.fill(0)
    ;(cur as any).__t_s = 0
  }

  function setMutedFn(m: boolean) {
    muted = !!m
    if (active?.audioEl) {
      if (muted) {
        resyncWallToAudio(active.audioEl)
        try {
          active.audioEl.pause()
        } catch {}
      } else {
        active.audioEl.play().catch(() => {})
      }
    } else {
      if (!muted) startNext()
    }
  }

  function unlock() {
    if (!muted && active?.audioEl) {
      active.audioEl.play().catch(() => {})
    } else if (!muted) {
      startNext()
    }
  }

  function push(clip: VisemeClip) {
    queue.push(clip)
    startNext()
  }

  function getFrame(): ArrayLike<number> | null {
    if (!active) {
      startNext()
      ;(cur as any).__viseme_format = 'arkit15'
      ;(cur as any).__t_s = 0
      return cur
    }

    const { clip, audioEl } = active
    const frames = clip.frames
    const times = clip.times
    ;(cur as any).__viseme_format = 'arkit15'

    if (!frames.length || !times.length) {
      cur.fill(0)
      ;(cur as any).__t_s = 0
      return cur
    }

    const end_s = safeNum(times[times.length - 1], 0)

    let t_s = 0
    const audioPlaying = !!audioEl && !audioEl.paused && !audioEl.ended && Number.isFinite(audioEl.currentTime)
    if (audioPlaying) t_s = audioEl!.currentTime
    else t_s = Math.max(0, (performance.now() - active.wallStartMs) / 1000)

    ;(cur as any).__t_s = t_s

    if (end_s > 0 && t_s >= end_s + 0.03) {
      cleanupActive()
      active = null
      startNext()
      cur.fill(0)
      ;(cur as any).__t_s = 0
      return cur
    }

    const j = upperBound(times, t_s)

    if (j <= 0) {
      const f0 = frames[0]
      for (let k = 0; k < ARKIT_DIM; k++) cur[k] = safeNum(f0[k], 0)
      return cur
    }

    if (j >= times.length) {
      const fn = frames[frames.length - 1]
      for (let k = 0; k < ARKIT_DIM; k++) cur[k] = safeNum(fn[k], 0)
      return cur
    }

    const i0 = j - 1
    const i1 = j
    const t0 = safeNum(times[i0], 0)
    const t1 = safeNum(times[i1], t0 + 1e-6)
    const u = Math.max(0, Math.min(1, (t_s - t0) / Math.max(1e-6, t1 - t0)))

    const f0 = frames[i0]
    const f1 = frames[i1]
    for (let k = 0; k < ARKIT_DIM; k++) cur[k] = lerp(safeNum(f0[k], 0), safeNum(f1[k], 0), u)

    return cur
  }

  return { push, getFrame, stop, setMuted: setMutedFn, unlock }
}
