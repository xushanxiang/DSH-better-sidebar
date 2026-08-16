/**
 * The code/markdown file viewer: a CodeMirror 6 editor with line wrapping,
 * syntax highlighting (extension-keyed language), a dirty dot and Ctrl/Cmd+S
 * save, and a preview/edit toggle for markdown files. Registered as the
 * `code` (catch-all) and `markdown` built-in viewers; the editor tab host
 * fetches the content through the fsRead strategy and passes it in props,
 * so this component never fetches or dispatches — it only edits.
 *
 * The toolbar (mode toggle / dirty dot / save / status) renders as its own
 * row below the host's title bar, VSCode-style.
 */
import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import clsx from 'clsx'
import { EditorState, StateEffect, StateField, type Range } from '@codemirror/state'
import { EditorView as CodeMirrorView, keymap, lineNumbers, Decoration, type DecorationSet } from '@codemirror/view'
import { defaultKeymap, history, historyKeymap } from '@codemirror/commands'
import { IconCheckOutline16, MarkdownText } from '@deepseek-ai/dsh-client-ui-primitives'
import { api, htmlUrl } from './api.ts'
import { languageForPath } from './lang.ts'
import { collectFindMatches, type FindMatch } from './find-in-file.ts'
import { cmSurfaceTheme, CmThemeCompartment } from './cm-themes.ts'
import { isDarkScheme, subscribeColorScheme } from './theme.ts'
import { SandboxStatusBar } from './SandboxStatusBar.tsx'
import { appendToDraft } from './conversation-draft.ts'
import { buildSelectionInsert, linesOfSelection } from './selection-payload.ts'
import { t } from './locales.ts'
import type { FileViewerProps } from './service.ts'
import css from './sidebar.module.css'

/** Previewable files (rendered output vs source editing). */
type ViewMode = 'preview' | 'edit'

/** The floating "add to conversation" action: payload + viewport anchor. */
interface SelectionPopup {
  insert: string
  left: number
  top: number
}

/**
 * The sandbox tokens of the HTML preview iframe. NO allow-same-origin (the
 * preview must stay in an opaque origin — with the route's own origin it
 * could read session data) and NO allow-top-navigation (a previewed page
 * must not hijack the GUI). The user can disable the sandbox per-feature
 * in the side card settings (warned); the toggle below reflects it.
 */
export const HTML_IFRAME_SANDBOX = 'allow-scripts allow-popups allow-downloads allow-modals'


// ==== 文件内查找（find-in-file）：匹配逻辑见 find-in-file.ts，此处只做装饰与交互（无新增依赖） ====
interface FindState {
  query: string
  caseSensitive: boolean
  matches: FindMatch[]
  deco: DecorationSet
}

const findQueryEffect = StateEffect.define<{ query: string; caseSensitive: boolean }>()

function findBuildDeco(matches: FindMatch[], state: EditorState): DecorationSet {
  const sel = state.selection.main
  let cur = -1
  for (let i = 0; i < matches.length; i++) {
    if (sel.from >= matches[i].from && sel.to <= matches[i].to) { cur = i; break }
  }
  const builders: Range<Decoration>[] = []
  matches.forEach((m, i) => {
    builders.push(Decoration.mark({
      attributes: { style: i === cur ? 'background: rgba(250,173,20,.55);outline:1px solid rgba(250,173,20,.9)' : 'background: rgba(250,173,20,.28)' },
    }).range(m.from, m.to))
  })
  return Decoration.set(builders, true)
}

const findField = StateField.define<FindState>({
  create() { return { query: '', caseSensitive: false, matches: [], deco: Decoration.none } },
  update(v, tr) {
    let { query, caseSensitive } = v
    for (const e of tr.effects) {
      if (e.is(findQueryEffect)) { query = e.value.query; caseSensitive = !!e.value.caseSensitive }
    }
    if (tr.docChanged || query !== v.query || caseSensitive !== v.caseSensitive) {
      const matches = collectFindMatches(tr.state.doc.toString(), query, caseSensitive)
      return { query, caseSensitive, matches, deco: findBuildDeco(matches, tr.state) }
    }
    if (tr.selection) return { query, caseSensitive, matches: v.matches, deco: findBuildDeco(v.matches, tr.state) }
    return v
  },
  provide: (f) => CodeMirrorView.decorations.from(f, (v) => v.deco),
})

export function TextEditor(props: FileViewerProps) {
  const { ctx, scope, path, viewerId, content, truncated } = props
  const [mode, setMode] = useState<ViewMode>('preview')
  /** The editor's current text (null while clean); preview renders this. */
  const [draft, setDraft] = useState<string | null>(null)
  const [dirty, setDirty] = useState(false)
  const [saveState, setSaveState] = useState<'idle' | 'saving' | 'saved' | 'failed'>('idle')
  const hostRef = useRef<HTMLDivElement>(null)
  const viewRef = useRef<CodeMirrorView | null>(null)
  const savingRef = useRef(false)
  /** The theme compartment of the current view (reconfigured on scheme flip). */
  const themeCompRef = useRef<CmThemeCompartment | null>(null)
  /** The app's resolved color scheme; the editor re-themes in place on flips. */
  const [dark, setDark] = useState(() => isDarkScheme())
  /** The floating "add to conversation" popup (viewport-anchored; null = hidden). */
  const [popup, setPopup] = useState<SelectionPopup | null>(null)
  /** Live mirror of the popup state for click-time reads (no re-render race). */
  const popupRef = useRef<SelectionPopup | null>(null)
  /** The markdown preview container (selection-containment + line lookup). */
  const mdRef = useRef<HTMLDivElement>(null)
  /** 文件内查找状态与处理 */
  const [findOpen, setFindOpen] = useState(false)
  const [findQuery, setFindQuery] = useState('')
  const [findCase, setFindCase] = useState(false)
  const [findInfo, setFindInfo] = useState({ index: -1, total: 0 })
  const findInputRef = useRef<HTMLInputElement | null>(null)
  const findOpenRef = useRef(false)
  const findQueryRef = useRef('')
  const findCaseRef = useRef(false)

  const openFind = (): void => {
    setFindOpen(true)
    findOpenRef.current = true
    requestAnimationFrame(() => {
      findInputRef.current?.focus()
      findInputRef.current?.select()
    })
  }
  const closeFind = (): void => {
    setFindOpen(false)
    findOpenRef.current = false
    const view = viewRef.current
    if (view !== null) view.dispatch({ effects: findQueryEffect.of({ query: '', caseSensitive: false }) })
  }
  const onFindQueryInput = (value: string): void => {
    findQueryRef.current = value
    setFindQuery(value)
    const view = viewRef.current
    if (view !== null) view.dispatch({ effects: findQueryEffect.of({ query: value, caseSensitive: findCaseRef.current }) })
  }
  const toggleFindCase = (): void => {
    const next = !findCaseRef.current
    findCaseRef.current = next
    setFindCase(next)
    const view = viewRef.current
    if (view !== null) view.dispatch({ effects: findQueryEffect.of({ query: findQueryRef.current, caseSensitive: next }) })
  }
  const findGo = (dir: number): void => {
    const view = viewRef.current
    if (view === null) return
    const f = view.state.field(findField)
    if (f.matches.length === 0) return
    const sel = view.state.selection.main
    let cur = -1
    for (let i = 0; i < f.matches.length; i++) {
      if (sel.from >= f.matches[i].from && sel.to <= f.matches[i].to) { cur = i; break }
    }
    const next = cur === -1 ? (dir > 0 ? 0 : f.matches.length - 1) : (cur + dir + f.matches.length) % f.matches.length
    const m = f.matches[next]
    view.dispatch({
      selection: { anchor: m.from, head: m.to },
      effects: CodeMirrorView.scrollIntoView(m.from, { y: 'center' }),
    })
    view.focus()
  }
  const onFindKeyDown = (e: { key: string; shiftKey: boolean; preventDefault: () => void }): void => {
    if (e.key === 'Enter') { e.preventDefault(); findGo(e.shiftKey ? -1 : 1) }
    else if (e.key === 'Escape') { e.preventDefault(); closeFind() }
  }


  const hidePopup = (): void => {
    popupRef.current = null
    setPopup(null)
  }

  /** Anchor the popup above the selection center; clamp inside the viewport. */
  const showPopup = (insert: string, left: number, top: number): void => {
    const next: SelectionPopup = {
      insert,
      left: Math.min(Math.max(left, 80), window.innerWidth - 80),
      top,
    }
    popupRef.current = next
    setPopup(next)
  }

  /** The popup button's click: insert the stored payload into the draft. */
  const commitPopup = (): void => {
    const current = popupRef.current
    if (current === null) return
    appendToDraft(ctx, scope.sessionId, current.insert)
    hidePopup()
  }

  useEffect(() => subscribeColorScheme(() => { setDark(isDarkScheme()) }), [])

  // A new file (tab switch) starts clean: fresh preview mode, no draft.
  useEffect(() => {
    setMode('preview')
    setDraft(null)
    setDirty(false)
    setSaveState('idle')
    hidePopup()
  }, [content])

  // Create the CodeMirror editor once the content is loaded. The view owns
  // the document; React only tracks dirty/draft state through the update
  // listener. For markdown the view stays mounted while previewing (hidden),
  // so unsaved edits survive the preview/edit toggle. The theme + syntax
  // colors live in a compartment so a scheme flip reconfigures only that
  // part — the document, undo history and scroll position survive.
  useEffect(() => {
    if (content === undefined) return
    const host = hostRef.current
    if (host === null) return
    const language = languageForPath(path)
    const themeComp = new CmThemeCompartment()
    themeCompRef.current = themeComp
    const state = EditorState.create({
      doc: content,
      extensions: [
        CodeMirrorView.lineWrapping,
        lineNumbers(),
        history(),
        EditorState.tabSize.of(2),
        CodeMirrorView.contentAttributes.of({ spellcheck: 'false' }),
        cmSurfaceTheme,
        themeComp.of(dark),
        findField,
        ...(language !== null ? [language] : []),
        CodeMirrorView.updateListener.of((update) => {
          if (update.docChanged) {
            setDraft(update.state.doc.toString())
            setDirty(true)
          }
        }),
        CodeMirrorView.updateListener.of((update) => {
          if (!findOpenRef.current) return
          if (!(update.docChanged || update.selectionSet || update.effects.some((e) => e.is(findQueryEffect)))) return
          const f = update.state.field(findField)
          const sel = update.state.selection.main
          let cur = -1
          for (let i = 0; i < f.matches.length; i++) {
            if (sel.from >= f.matches[i].from && sel.to <= f.matches[i].to) { cur = i; break }
          }
          setFindInfo({ index: cur, total: f.matches.length })
        }),

        keymap.of([
          {
            key: 'Mod-s',
            preventDefault: true,
            run: () => { save(); return true },
          },
          {
            key: 'Mod-f',
            preventDefault: true,
            run: () => { openFind(); return true },
          },

          ...defaultKeymap,
          ...historyKeymap,
        ]),
        // Selection popup (the code and markdown editors): a non-empty
        // selection anchors the floating "add to conversation" button above
        // its head. Scrolling (geometry/viewport change) or losing focus
        // hides it; typing collapses the selection and hides it too.
        ...(viewerId === 'code' || viewerId === 'markdown' ? [
          CodeMirrorView.updateListener.of((update) => {
            if (update.geometryChanged || update.viewportChanged) {
              hidePopup()
              return
            }
            if (!update.view.hasFocus) {
              hidePopup()
              return
            }
            if (!(update.selectionSet || update.docChanged || update.focusChanged)) return
            const sel = update.state.selection.main
            if (sel.empty) {
              hidePopup()
              return
            }
            const text = update.state.sliceDoc(sel.from, sel.to)
            if (text.trim() === '') {
              hidePopup()
              return
            }
            // Page coordinates (the document root may scroll); the popup is
            // position:fixed, so convert to viewport coordinates.
            const rect = update.view.coordsAtPos(sel.head)
            if (rect === null) {
              hidePopup()
              return
            }
            const doc = update.state.doc
            showPopup(
              buildSelectionInsert(path, scope.cwd, {
                start: doc.lineAt(sel.from).number,
                end: doc.lineAt(sel.to).number,
              }, text),
              rect.left - window.scrollX + (rect.right - rect.left) / 2,
              rect.top - window.scrollY,
            )
          }),
        ] : []),
      ],
    })
    const view = new CodeMirrorView({ state, parent: host })
    viewRef.current = view
    return () => {
      view.destroy()
      viewRef.current = null
      themeCompRef.current = null
    }
    // The keymap's save() reads live refs; scope/path are stable for a
    // tab's lifetime, and the dark flip is handled by the reconfigure
    // effect below (recreating the view here would drop the draft).
  }, [content, path])

  // Scheme flip: re-theme in place (the compartment holds only the
  // scheme-dependent extensions; everything else is untouched).
  useEffect(() => {
    const view = viewRef.current
    const themeComp = themeCompRef.current
    if (view === null || themeComp === null) return
    view.dispatch({ effects: themeComp.reconfigure(dark) })
  }, [dark])

  // The editor may have been display:none while previewing; re-measure when
  // it becomes visible again (CodeMirror sizes itself on reveal). A mode
  // flip also invalidates any anchored selection popup.
  useEffect(() => {
    hidePopup()
    if (mode === 'edit') viewRef.current?.requestMeasure()
  }, [mode])

  const save = (): void => {
    const view = viewRef.current
    if (view === null || savingRef.current) return
    savingRef.current = true
    setSaveState('saving')
    api.fsWrite(scope, path, view.state.doc.toString()).then(() => {
      savingRef.current = false
      setDraft(null)
      setDirty(false)
      setSaveState('saved')
    }).catch(() => {
      savingRef.current = false
      setSaveState('failed')
    })
  }

  const markdown = viewerId === 'markdown'
  const html = viewerId === 'html'

  /**
   * Selection popup for the markdown preview: a mouse-up inside the preview
   * container anchors the floating "add to conversation" button above the
   * selection. Line numbers come from a best-effort reverse-search of the
   * selected text in the source ({@link linesOfSelection} — an ambiguous or
   * missing hit omits them). The button's own mousedown preventDefaults so
   * the selection survives until the click commits.
   */
  const handlePreviewMouseUp = (): void => {
    const sel = window.getSelection()
    if (sel === null || sel.isCollapsed || sel.anchorNode === null || sel.focusNode === null) {
      hidePopup()
      return
    }
    const host = mdRef.current
    if (host === null || !host.contains(sel.anchorNode) || !host.contains(sel.focusNode)) {
      hidePopup()
      return
    }
    const text = sel.toString()
    if (text.trim() === '') {
      hidePopup()
      return
    }
    const rect = sel.getRangeAt(0).getBoundingClientRect()
    const lines = linesOfSelection(draft ?? content ?? '', text)
    showPopup(
      buildSelectionInsert(path, scope.cwd, lines ?? undefined, text),
      rect.left + rect.width / 2,
      rect.top,
    )
  }
  const editable = content !== undefined
  const saveLabel = saveState === 'saving' ? t('loading') : saveState === 'saved' ? t('saved') : saveState === 'failed' ? t('saveFailed') : ''
  // Per-feature sandbox escape hatch: the global side card setting (warned)
  // plus a per-surface temporary unlock. The unlock state starts at the
  // "default unsafe" pref so a preview can open straight into the red
  // unsandboxed state (still restorable from the status row). With the
  // sandbox OFF the preview iframe drops its sandbox attribute entirely —
  // the previewed page then runs on the GUI's own origin with full session
  // access.
  const [localUnlock, setLocalUnlock] = useState(() => props.store?.getPrefs().htmlViewerDefaultUnsafe === true)
  const htmlNoSandbox = props.store?.getPrefs().htmlViewerNoSandbox === true || localUnlock

  return (
    <>
      <div className={css.editorHeader}>
        {(markdown || html) && (
          <div className={css.editorModeToggle}>
            <button
              type="button"
              className={clsx(css.editorModeButton, mode === 'preview' && css.editorModeActive)}
              onClick={() => { setMode('preview') }}
            >
              {t('preview')}
            </button>
            <button
              type="button"
              className={clsx(css.editorModeButton, mode === 'edit' && css.editorModeActive)}
              onClick={() => { setMode('edit') }}
            >
              {t('edit')}
            </button>
          </div>
        )}
        {dirty && <span className={css.dirtyDot} title={t('unsaved')} />}
        {editable && (
          <button
            type="button"
            className={css.iconButton}
            aria-label={t('save')}
            title={`${t('save')} (Ctrl/Cmd+S)`}
            onClick={save}
          >
            <IconCheckOutline16 />
          </button>
        )}
        {saveLabel !== '' && <span className={clsx(css.editorStatus, saveState === 'failed' && css.editorStatusError)}>{saveLabel}</span>}
      </div>

      {findOpen && editable && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '6px 12px', borderBottom: '1px solid rgba(128,128,128,.35)', background: 'rgba(128,128,128,.08)' }}>
          <input
            ref={findInputRef}
            type="text"
            value={findQuery}
            placeholder="查找…"
            style={{ flex: 1, minWidth: 0, padding: '4px 8px', borderRadius: 4, border: '1px solid rgba(128,128,128,.5)', background: 'transparent', color: 'inherit', outline: 'none', fontSize: 13 }}
            onChange={(e) => onFindQueryInput(e.target.value)}
            onKeyDown={onFindKeyDown}
          />
          <span style={{ fontSize: 12, opacity: 0.75, fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap', minWidth: 44, textAlign: 'center' }}>
            {findInfo.index >= 0 ? findInfo.index + 1 : 0}/{findInfo.total}
          </span>
          <button type="button" title="区分大小写" onClick={toggleFindCase} style={{ background: findCase ? 'rgba(250,173,20,.4)' : 'transparent', border: '1px solid rgba(128,128,128,.5)', borderRadius: 4, color: 'inherit', padding: '2px 8px', cursor: 'pointer', fontSize: 12 }}>Aa</button>
          <button type="button" title="上一个 (Shift+Enter)" onClick={() => findGo(-1)} style={{ background: 'transparent', border: '1px solid rgba(128,128,128,.5)', borderRadius: 4, color: 'inherit', padding: '2px 8px', cursor: 'pointer' }}>↑</button>
          <button type="button" title="下一个 (Enter)" onClick={() => findGo(1)} style={{ background: 'transparent', border: '1px solid rgba(128,128,128,.5)', borderRadius: 4, color: 'inherit', padding: '2px 8px', cursor: 'pointer' }}>↓</button>
          <button type="button" title="关闭 (Esc)" onClick={closeFind} style={{ background: 'transparent', border: '1px solid rgba(128,128,128,.5)', borderRadius: 4, color: 'inherit', padding: '2px 8px', cursor: 'pointer' }}>✕</button>
        </div>
      )}

      {editable && (
        <>
          {truncated === true && mode === 'edit' && <div className={css.editorBanner}>{t('truncation')}</div>}
          <div
            className={clsx(css.editorCm, (markdown || html) && mode === 'preview' && css.editorCmHidden)}
            ref={hostRef}
          />
        </>
      )}
      {markdown && mode === 'preview' && (
        <div
          className={css.editorMd}
          ref={mdRef}
          onMouseUp={handlePreviewMouseUp}
          onScroll={hidePopup}
        >
          {/* The fence copy-button labels must come from this plugin's own
              dictionary: the DSH MarkdownText/CodeBlock are cordis-free and
              fall back to hardcoded Chinese otherwise (same pattern as the
              chat's AssistantMarkdown). Render-time t() keeps them following
              the active locale on live switches. */}
          <MarkdownText
            text={draft ?? content ?? ''}
            codeLabels={{ copyLabel: t('copy'), copiedLabel: t('copied') }}
          />
        </div>
      )}
      {html && mode === 'preview' && (
        <>
          <SandboxStatusBar
            sandboxed={!htmlNoSandbox}
            local={localUnlock}
            dangerCopy={t('htmlNoSandboxWarning')}
            onUnlock={() => { setLocalUnlock(true) }}
            onRestore={() => { setLocalUnlock(false) }}
          />
          {/* Route-src (never srcdoc — a srcdoc frame inherits the parent
              origin when unsandboxed; the route URL keeps the frame
              cross-origin by construction). The preview shows the SAVED
              file; the draft is only visible in edit mode. */}
          <iframe
            className={css.editorHtml}
            src={htmlUrl(scope, path)}
            sandbox={htmlNoSandbox ? undefined : HTML_IFRAME_SANDBOX}
            referrerPolicy="no-referrer"
            allow=""
            title={path}
          />
        </>
      )}
      {popup !== null && createPortal(
        <button
          type="button"
          className={css.selectionPopup}
          style={{ left: popup.left, top: popup.top }}
          // Keep the selection (and CodeMirror focus) alive until the click
          // commits — without this the popup unmounts before click lands.
          onMouseDown={(event) => { event.preventDefault() }}
          onClick={commitPopup}
        >
          {t('addToConversation')}
        </button>,
        document.body,
      )}
    </>
  )
}
