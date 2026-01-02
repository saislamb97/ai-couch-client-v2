import React from 'react'
import type { ToolConstructable } from '@editorjs/editorjs'
import EditorJS from '@editorjs/editorjs'
import type { OutputData } from '@editorjs/editorjs'
import Header from '@editorjs/header'
import List from '@editorjs/list'
import Paragraph from '@editorjs/paragraph'
import { get, post } from '../lib/http'
import { getThreadId } from '../lib/session'

type DeckSlide = {
  id: string
  note?: string
  content: OutputData
}

type DeckSlides = {
  slides: DeckSlide[]
}

/**
 * This is the shape coming from backend tools / WS / API now:
 *
 *   slide_deck = {
 *     title: string
 *     summary: string
 *     slides: {
 *       slides: Array<{ id, note?, content: EditorJS OutputData }>
 *     }
 *   }
 */
type SlidesPayload = {
  title?: string
  summary?: string
  slides?: DeckSlides | any
  // Allow extra fields without caring:
  [key: string]: any
}

type Props = {
  className?: string
  /** Live WS chunk: full slide_deck payload from server (title, summary, slides) */
  incoming?: SlidesPayload | null
  /** Show “Streaming…” badge */
  streaming?: boolean
}

/* ---------------- utilities ---------------- */
function stableHash(obj: any): string {
  const norm = JSON.stringify(obj, (_k, v) => {
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      return Object.keys(v)
        .sort()
        .reduce((acc: any, k) => {
          acc[k] = v[k]
          return acc
        }, {})
    }
    return v
  })
  let h = 5381
  for (let i = 0; i < norm.length; i++) h = ((h << 5) + h) ^ norm.charCodeAt(i)
  return (h >>> 0).toString(36)
}

const nowFmt = () => new Date().toLocaleTimeString()

/** Returns true if the EditorJS data has any meaningful user content */
function slidesHasContent(data?: OutputData | null): boolean {
  if (!data || !Array.isArray((data as any).blocks)) return false
  const blocks = (data as any).blocks as Array<any>
  if (!blocks.length) return false

  for (const b of blocks) {
    if (!b || typeof b !== 'object') continue
    const t = String(b.type || '').toLowerCase()
    const d = (b.data ?? {}) as any

    if (t === 'header') {
      const text = String(d.text ?? '').trim()
      if (text) return true
    } else if (t === 'paragraph') {
      const text = String(d.text ?? '').replace(/<[^>]*>/g, '').trim()
      if (text) return true
    } else if (t === 'list') {
      const items = Array.isArray(d.items) ? d.items : []
      if (items.some((x: any) => String(x ?? '').trim().length > 0)) return true
    } else {
      // Any other block type with some data counts as content
      if (
        Object.values(d).some((v) =>
          typeof v === 'string' ? v.trim().length > 0 : !!v
        )
      ) {
        return true
      }
    }
  }
  return false
}

// Alias name that the rest of the component uses
const editorHasContent = slidesHasContent

/** Normalize whatever backend sends into a DeckSlides */
function normalizeToDeck(slides: any, fallbackContent: OutputData): DeckSlides {
  // Preferred format (backend slide_deck.slides): { slides: [...] }
  if (
    slides &&
    typeof slides === 'object' &&
    Array.isArray((slides as any).slides) &&
    (slides as any).slides.length > 0
  ) {
    return slides as DeckSlides
  }

  // Fallback: treat as a single EditorJS document
  const asOutput: OutputData =
    slides && (slides as OutputData).blocks
      ? (slides as OutputData)
      : fallbackContent

  return {
    slides: [
      {
        id: 'slide_1',
        note: '',
        content: asOutput,
      },
    ],
  }
}

/** Human-ish label for slide strip */
function slideLabel(slide: DeckSlide, index: number): string {
  const blocks = (slide.content as any)?.blocks || []
  const headerBlock = blocks.find((b: any) => b && b.type === 'header')
  const titleText = headerBlock?.data?.text?.toString().trim()
  if (titleText) return titleText
  return `Slide ${index + 1}`
}

const EMPTY_OUTPUT: OutputData = {
  time: Date.now(),
  version: '2.28.0',
  blocks: [],
}

export default function SlidesPane({
  className = '',
  incoming,
  streaming = false,
}: Props) {
  const holderId = React.useMemo(
    () =>
      `slides-${(crypto as any)?.randomUUID?.() ??
        Math.random().toString(36).slice(2)}`,
    []
  )

  const [title, setTitle] = React.useState('')
  const [summary, setSummary] = React.useState('')
  const [saving, setSaving] = React.useState(false)
  const [applying, setApplying] = React.useState(false)
  const [savedAt, setSavedAt] = React.useState<string | null>(null)
  const silenceAutosaveRef = React.useRef(false) // used to mute onChange during AI/init/switch renders

  const [activeIndex, setActiveIndex] = React.useState(0)

  // user activity (avoid clobbering caret while typing)
  const lastEditTsRef = React.useRef<number>(0)
  const markEdited = () => {
    lastEditTsRef.current = Date.now()
  }
  const userActive = () => Date.now() - lastEditTsRef.current < 900 // ms

  // queued AI updates (when user is active)
  const [queuedAI, setQueuedAI] = React.useState<SlidesPayload | null>(null)

  const ej = React.useRef<EditorJS | null>(null)

  // This is the content of the *currently editable slide*
  const [ejData, setEjData] = React.useState<OutputData>(() => ({
    ...EMPTY_OUTPUT,
    time: Date.now(),
  }))

  // Full deck lives in a ref; we only edit the active slide's content in the UI
  const deckRef = React.useRef<DeckSlides>(
    normalizeToDeck(null, {
      ...EMPTY_OUTPUT,
      time: Date.now(),
    })
  )

  const readyRef = React.useRef(false) // becomes true after initial fetch/attempt completes
  const lastSavedHashRef = React.useRef<string>('')

  // ------------- init -------------
  React.useEffect(() => {
    let mounted = true

    ej.current = new EditorJS({
      holder: holderId,
      autofocus: true,
      data: ejData,
      minHeight: 0,
      tools: {
        header: {
          class: Header as unknown as ToolConstructable,
          inlineToolbar: true,
          config: { levels: [1, 2, 3], defaultLevel: 1 },
        },
        list: {
          class: List as unknown as ToolConstructable,
          inlineToolbar: true,
        },
        paragraph: {
          class: Paragraph as unknown as ToolConstructable,
          inlineToolbar: true,
        },
      },
      onChange: async () => {
        if (!mounted || !ej.current) return
        if (silenceAutosaveRef.current) return
        try {
          const data = await ej.current.save()
          setEjData(data)
          markEdited()
        } catch {
          // ignore
        }
      },
    })

    ;(async () => {
      const thread_id = getThreadId()
      if (!thread_id) {
        readyRef.current = true
        return
      }
      try {
        // New endpoint: slide deck is per-session
        const qs = new URLSearchParams({ thread_id }).toString()
        const res = await get<any>(`/api/slide-decks/?${qs}`)

        const pickLatest = (r: any): SlidesPayload | null => {
          if (!r) return null
          if (Array.isArray(r?.results)) return (r.results[0] as SlidesPayload) || null
          if (Array.isArray(r)) return (r[0] as SlidesPayload) || null
          if (r?.slides) return r as SlidesPayload
          return null
        }

        const latest = pickLatest(res)
        if (mounted && latest?.slides) {
          setTitle(latest.title || '')
          setSummary(latest.summary || '')

          const deck = normalizeToDeck(latest.slides, ejData)
          deckRef.current = deck
          const firstContent = deck.slides[0]?.content ?? ejData

          silenceAutosaveRef.current = true
          try {
            await ej.current?.isReady
            await ej.current?.render(firstContent)
            setEjData(firstContent)
            setActiveIndex(0)
          } finally {
            setTimeout(() => {
              silenceAutosaveRef.current = false
            }, 0)
          }

          const hash = stableHash({
            title: latest.title || '',
            summary: latest.summary || '',
            slides: deck,
          })
          lastSavedHashRef.current = hash
          setSavedAt(nowFmt())
        }
      } finally {
        readyRef.current = true
      }
    })()

    return () => {
      mounted = false
      try {
        ej.current?.destroy()
      } catch {}
      ej.current = null
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [holderId])

  // ------------- incoming WS updates -------------
  React.useEffect(() => {
    if (!incoming) return

    // incoming is the slide_deck payload: { title, summary, slides }
    const nextDeck = normalizeToDeck(incoming.slides ?? deckRef.current, ejData)

    const next: SlidesPayload = {
      title: String(incoming.title ?? title ?? ''),
      summary: String(incoming.summary ?? summary ?? ''),
      slides: nextDeck,
    }

    // If user is actively editing, queue instead of applying
    if (userActive()) {
      setQueuedAI(next)
      return
    }

    // Apply immediately
    setApplying(true)
    silenceAutosaveRef.current = true
    ;(async () => {
      try {
        setTitle(next.title || '')
        setSummary(next.summary || '')

        const deck = normalizeToDeck(next.slides, ejData)
        deckRef.current = deck

        const safeIndex =
          deck.slides.length === 0
            ? 0
            : Math.min(activeIndex, deck.slides.length - 1)
        const content = deck.slides[safeIndex]?.content ?? ejData

        await ej.current?.isReady
        await ej.current?.render(content)
        setEjData(content)
        setActiveIndex(safeIndex)
      } finally {
        setApplying(false)
        setTimeout(() => {
          silenceAutosaveRef.current = false
        }, 0)
      }
    })()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [incoming])

  // ------------- apply / discard queued AI -------------
  const applyQueued = React.useCallback(async () => {
    const q = queuedAI
    if (!q) return
    setQueuedAI(null)
    setApplying(true)
    silenceAutosaveRef.current = true
    try {
      setTitle(q.title || '')
      setSummary(q.summary || '')

      const deck = normalizeToDeck(q.slides, ejData)
      deckRef.current = deck

      const safeIndex =
        deck.slides.length === 0
          ? 0
          : Math.min(activeIndex, deck.slides.length - 1)
      const content = deck.slides[safeIndex]?.content ?? ejData

      await ej.current?.isReady
      await ej.current?.render(content)
      setEjData(content)
      setActiveIndex(safeIndex)
    } finally {
      setApplying(false)
      setTimeout(() => {
        silenceAutosaveRef.current = false
      }, 0)
    }
  }, [queuedAI, ejData, activeIndex])

  const discardQueued = React.useCallback(() => {
    setQueuedAI(null)
  }, [])

  // ------------- switch active slide -------------
  const selectSlide = React.useCallback(
    async (index: number) => {
      if (index === activeIndex) return
      if (!ej.current) {
        setActiveIndex(index)
        return
      }

      silenceAutosaveRef.current = true
      try {
        // Save current slide content into deckRef
        let currentData = ejData
        try {
          currentData = await ej.current.save()
        } catch {
          // fall back to state
        }
        setEjData(currentData)

        const existingDeck = deckRef.current
        if (existingDeck && Array.isArray(existingDeck.slides)) {
          const updatedSlides = existingDeck.slides.map((s, i) =>
            i === activeIndex
              ? {
                  ...s,
                  content: currentData,
                }
              : s
          )
          deckRef.current = { ...existingDeck, slides: updatedSlides }
        }

        const deck = deckRef.current
        const safeIndex =
          deck && deck.slides.length > 0
            ? Math.max(0, Math.min(index, deck.slides.length - 1))
            : 0
        const nextContent =
          deck && deck.slides[safeIndex]
            ? deck.slides[safeIndex].content
            : { ...EMPTY_OUTPUT, time: Date.now() }

        await ej.current.isReady
        await ej.current.render(nextContent)
        setEjData(nextContent)
        setActiveIndex(safeIndex)
        markEdited()
      } finally {
        setTimeout(() => {
          silenceAutosaveRef.current = false
        }, 0)
      }
    },
    [activeIndex, ejData]
  )

  // ------------- manual save (explicit, no autosave) -------------
  const doSave = React.useCallback(async () => {
    if (!readyRef.current) return
    const thread_id = getThreadId()
    if (!thread_id) return
    if (!ej.current) return

    // Get latest content from editor for active slide
    let latestData = ejData
    try {
      latestData = await ej.current.save()
    } catch {
      // fallback to state
    }
    setEjData(latestData)

    // Skip saving if effectively empty
    const noTitle = !title.trim()
    const noSummary = !summary.trim()
    const noBlocks = !editorHasContent(latestData)
    if (noTitle && noSummary && noBlocks) return

    // Build deck to send:
    // - Start from current deckRef (keeps all slides)
    // - Replace active slide's content with latestData
    let currentDeck = deckRef.current
    if (
      !currentDeck ||
      typeof currentDeck !== 'object' ||
      !Array.isArray(currentDeck.slides) ||
      currentDeck.slides.length === 0
    ) {
      currentDeck = normalizeToDeck(null, latestData)
    }

    const updatedDeck: DeckSlides = {
      ...currentDeck,
      slides: currentDeck.slides.map((s, idx) =>
        idx === activeIndex
          ? {
              ...s,
              content: latestData,
            }
          : s
      ),
    }

    const payload = {
      thread_id,
      title: title || '',
      summary: summary || '',
      // Backend SlideDeckWriteSerializer expects deck JSON here:
      //   slides = { slides: [...] }
      slides: updatedDeck,
      updated_by: 'ui',
    }

    const hash = stableHash(payload)
    if (hash === lastSavedHashRef.current) return // no-op change

    setSaving(true)
    try {
      await post('/api/slide-decks/', payload)
      deckRef.current = updatedDeck
      lastSavedHashRef.current = hash
      setSavedAt(nowFmt())
    } catch {
      // optional: toast
    } finally {
      setSaving(false)
    }
  }, [title, summary, ejData, activeIndex])

  const Sep = () => <span className="text-slate-300">•</span>

  const deck = deckRef.current
  const slideCount = deck?.slides?.length ?? 0

  return (
    <div className={`flex h-full min-h-0 flex-col gap-2 ${className}`}>
      {/* Compact single-line header */}
      <div className="flex items-center gap-2 text-xs whitespace-nowrap overflow-hidden min-h-[28px]">
        {streaming && (
          <span className="inline-flex items-center gap-1 rounded-full bg-blue-100 text-blue-800 px-2 py-[2px]">
            <span className="relative inline-flex h-2 w-2">
              <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-blue-400 opacity-75" />
              <span className="relative inline-flex rounded-full h-2 w-2 bg-blue-600" />
            </span>
            Streaming…
          </span>
        )}
        {applying && (
          <>
            <Sep />
            <span className="inline-flex items-center gap-1 rounded-full bg-emerald-100 text-emerald-800 px-2 py-[2px]">
              <span className="h-2 w-2 rounded-full bg-emerald-600 animate-pulse" />
              Updating…
            </span>
          </>
        )}
        {!!queuedAI && (
          <>
            <Sep />
            <span className="inline-flex items-center gap-1 rounded-full bg-violet-100 text-violet-800 px-2 py-[2px]">
              <span className="h-2 w-2 rounded-full bg-violet-600 animate-pulse" />
              AI update ready
              <button
                onClick={applyQueued}
                className="ml-1 rounded bg-violet-600 text-white px-1.5 py-[1px] hover:bg-violet-700"
              >
                Apply
              </button>
              <button
                onClick={discardQueued}
                className="rounded border border-violet-300 px-1.5 py-[1px] hover:bg-violet-50"
              >
                Discard
              </button>
            </span>
          </>
        )}
        <Sep />
        <span className="inline-flex items-center rounded-full bg-slate-100 px-2 py-[2px] text-[11px] text-slate-600 ring-1 ring-slate-200">
          {slideCount} slide{slideCount === 1 ? '' : 's'}
        </span>
        <Sep />
        {saving ? (
          <span className="inline-flex items-center gap-1 text-slate-600">
            <span className="h-2 w-2 rounded-full bg-slate-400 animate-pulse" />
            Saving…
          </span>
        ) : (
          <span className="text-slate-400 truncate">
            Saved{savedAt ? ` @ ${savedAt}` : ''}
          </span>
        )}
        <Sep />
        <button
          onClick={() => void doSave()}
          className="ml-auto inline-flex items-center rounded bg-slate-900 px-3 py-[3px] text-[11px] font-medium text-white hover:bg-slate-800 disabled:opacity-50"
          disabled={saving}
        >
          Save
        </button>
      </div>

      {/* Title/summary */}
      <div className="grid grid-cols-1 gap-2">
        <input
          className="rounded border border-slate-300 bg-white text-slate-900 placeholder-slate-400 p-2 text-base font-semibold"
          placeholder="Slide title"
          value={title}
          onChange={(e) => {
            setTitle(e.target.value)
            markEdited()
          }}
        />
        <textarea
          className="rounded border border-slate-300 bg-white text-slate-900 placeholder-slate-400 p-2 text-sm"
          placeholder="Short description"
          rows={3}
          value={summary}
          onChange={(e) => {
            setSummary(e.target.value)
            markEdited()
          }}
        />
      </div>

      {/* Slide strip (presentation-style) */}
      <div className="flex items-center gap-2 overflow-x-auto pb-1">
        {deck?.slides?.map((s, idx) => (
          <button
            key={s.id || idx}
            onClick={() => void selectSlide(idx)}
            className={[
              'flex-shrink-0 px-3 py-1 rounded-full border text-xs',
              idx === activeIndex
                ? 'bg-slate-900 text-white border-slate-900'
                : 'bg-white text-slate-700 border-slate-300 hover:bg-slate-50',
            ].join(' ')}
          >
            <span className="font-semibold mr-1">{idx + 1}.</span>
            <span className="truncate max-w-[140px] align-middle">
              {slideLabel(s, idx)}
            </span>
          </button>
        ))}
        {!deck?.slides?.length && (
          <span className="text-[11px] text-slate-400">No slides yet</span>
        )}
      </div>

      {/* Editor area fills & scrolls */}
      <div className="flex-1 min-h-0 rounded border border-slate-200 bg-slate-50">
        <div className="h-full min-h-0 overflow-auto">
          <div id={holderId} className="min-h-[320px] p-3 text-slate-900" />
        </div>
      </div>

      <div className="text-[11px] text-slate-500">
        No autosave. Click <span className="font-semibold">Save</span> to
        persist the whole deck. Live changes from the assistant still stream in
        and update slides in real time.
      </div>
    </div>
  )
}
