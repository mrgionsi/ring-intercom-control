import { useCallback, useEffect, useRef, useState } from 'react';
import type { ClipboardEvent, MouseEvent as ReactMouseEvent, ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { API_BASE, apiFetch, apiUpload } from '../api';
import { Icon } from './Icon';
import {
  normalizeLinkUrl,
  sanitizeGuestInstructions,
  toStoredInstructions
} from '../utils/guestInstructions';

export const EDITOR_LANGUAGES = ['en', 'it', 'es', 'de', 'default'] as const;
type EditorLanguage = (typeof EDITOR_LANGUAGES)[number];
type Languages = Record<EditorLanguage, string | null>;

const EDITOR_IMAGE_BASE = `${API_BASE}/api/guest-instructions/images`;
const ACCEPTED_IMAGES = 'image/png,image/jpeg,image/gif,image/webp';

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

function emptyLanguages(): Languages {
  return { en: null, it: null, es: null, de: null, default: null };
}

/**
 * Rich-text editor for the check-in instructions shown on the guest page,
 * one text per language. Content is sanitized on load, on paste and on save.
 */
export default function GuestInstructionsEditor() {
  const { t } = useTranslation();
  const [languages, setLanguages] = useState<Languages>(emptyLanguages);
  const [lang, setLang] = useState<EditorLanguage>('en');
  const [dirty, setDirty] = useState(false);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  // While saving or uploading, the document must not change underneath:
  // language switching, Discard and Delete wait until it is done.
  const busy = saving || uploading;
  const langRef = useRef<EditorLanguage>('en');
  const editorRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const savedRangeRef = useRef<Range | null>(null);
  const messageTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const showMessage = (text: string) => {
    setMessage(text);
    if (messageTimeoutRef.current) clearTimeout(messageTimeoutRef.current);
    messageTimeoutRef.current = setTimeout(() => setMessage(null), 3000);
  };

  useEffect(
    () => () => {
      if (messageTimeoutRef.current) clearTimeout(messageTimeoutRef.current);
    },
    []
  );

  const loadIntoEditor = useCallback((html: string | null) => {
    if (!editorRef.current) return;
    editorRef.current.innerHTML = html ? sanitizeGuestInstructions(html, EDITOR_IMAGE_BASE) : '';
    setDirty(false);
  }, []);

  useEffect(() => {
    apiFetch<{ languages: Languages }>('/api/guest-instructions')
      .then((data) => setLanguages({ ...emptyLanguages(), ...data.languages }))
      .catch((err: Error) => setError(err.message || t('guest_instructions.load_failed')))
      .finally(() => setLoading(false));
  }, []);

  useEffect(() => {
    langRef.current = lang;
    if (!loading) loadIntoEditor(languages[lang]);
  }, [lang, loading]);

  const saveSelection = () => {
    const selection = window.getSelection();
    if (!selection || selection.rangeCount === 0 || !editorRef.current) return;
    const range = selection.getRangeAt(0);
    if (editorRef.current.contains(range.commonAncestorContainer)) {
      savedRangeRef.current = range.cloneRange();
    }
  };

  // Track the caret so toolbar actions (link, image) insert where the host
  // was typing, even after a prompt or file picker took the focus.
  useEffect(() => {
    const onSelectionChange = () => saveSelection();
    document.addEventListener('selectionchange', onSelectionChange);
    return () => document.removeEventListener('selectionchange', onSelectionChange);
  }, []);

  const restoreSelection = () => {
    const editor = editorRef.current;
    if (!editor) return;
    editor.focus();
    const range = savedRangeRef.current;
    const selection = window.getSelection();
    if (range && selection) {
      selection.removeAllRanges();
      selection.addRange(range);
    }
  };

  const exec = (command: string, value?: string) => {
    restoreSelection();
    document.execCommand('styleWithCSS', false, 'false');
    document.execCommand('defaultParagraphSeparator', false, 'p');
    document.execCommand(command, false, value);
    saveSelection();
    setDirty(true);
  };

  // Keep the text selection when clicking toolbar buttons.
  const keepSelection = (event: ReactMouseEvent) => {
    event.preventDefault();
    saveSelection();
  };

  const handleLink = () => {
    saveSelection();
    const selectedText = window.getSelection()?.toString() ?? '';
    const input = window.prompt(t('guest_instructions.link_prompt'), 'https://');
    if (input === null) return;
    const url = normalizeLinkUrl(input);
    if (!url) {
      setError(t('guest_instructions.link_invalid'));
      return;
    }
    setError(null);
    if (selectedText.trim()) {
      exec('createLink', url);
    } else {
      const label = url.replace(/^(https?:\/\/|mailto:|tel:)/i, '');
      const safe = sanitizeGuestInstructions(
        `<a href="${escapeHtml(url)}">${escapeHtml(label)}</a>`,
        EDITOR_IMAGE_BASE
      );
      exec('insertHTML', safe);
    }
  };

  const handleImageFile = async (file: File | undefined) => {
    if (!file) return;
    const uploadLang = lang;
    setError(null);
    setUploading(true);
    try {
      const { name } = await apiUpload<{ name: string }>('/api/guest-instructions/images', file);
      // Never drop the image into a different language's text.
      if (langRef.current !== uploadLang) return;
      const alt = window.prompt(t('guest_instructions.image_alt_prompt'), '') ?? '';
      exec(
        'insertHTML',
        `<img src="${escapeHtml(`${EDITOR_IMAGE_BASE}/${name}`)}" alt="${escapeHtml(alt)}"><p><br></p>`
      );
    } catch (err: any) {
      setError(err?.message || t('guest_instructions.upload_failed'));
    } finally {
      setUploading(false);
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  };

  const handlePaste = (event: ClipboardEvent<HTMLDivElement>) => {
    event.preventDefault();
    const html = event.clipboardData.getData('text/html');
    const text = event.clipboardData.getData('text/plain');
    if (html) {
      exec('insertHTML', sanitizeGuestInstructions(html, EDITOR_IMAGE_BASE));
    } else {
      exec('insertText', text);
    }
  };

  const persist = async (html: string, successMessage: string) => {
    const saveLang = lang;
    setSaving(true);
    setError(null);
    try {
      await apiFetch(`/api/guest-instructions/${saveLang}`, {
        method: 'PUT',
        body: JSON.stringify({ html })
      });
      setLanguages((prev) => ({ ...prev, [saveLang]: html || null }));
      if (langRef.current === saveLang) loadIntoEditor(html || null);
      showMessage(successMessage);
    } catch (err: any) {
      setError(err?.message || t('guest_instructions.save_failed'));
    } finally {
      setSaving(false);
    }
  };

  const handleSave = () => {
    if (busy) return;
    const html = toStoredInstructions(editorRef.current?.innerHTML ?? '', EDITOR_IMAGE_BASE);
    void persist(html, t('guest_instructions.saved'));
  };

  const handleClear = () => {
    if (busy) return;
    if (!window.confirm(t('guest_instructions.clear_confirm'))) return;
    void persist('', t('guest_instructions.cleared'));
  };

  const switchLanguage = (next: EditorLanguage) => {
    if (next === lang || busy) return;
    if (dirty && !window.confirm(t('guest_instructions.unsaved_confirm'))) return;
    setLang(next);
  };

  const languageLabel = (code: EditorLanguage) =>
    code === 'default' ? t('guest_instructions.lang_default') : code.toUpperCase();

  const toolButton = (label: string, onClick: () => void, content: ReactNode) => (
    <button
      type="button"
      className="btn ghost btn-sm editor-tool"
      title={label}
      aria-label={label}
      onMouseDown={keepSelection}
      onClick={onClick}
      disabled={loading || busy}
    >
      {content}
    </button>
  );

  return (
    <section className="card guest-instructions-editor">
      <h2 className="section-title">
        <Icon name="edit" />
        {t('guest_instructions.title')}
      </h2>
      <p className="muted">{t('guest_instructions.hint')}</p>

      <div className="editor-langs" role="tablist" aria-label={t('app.language')}>
        {EDITOR_LANGUAGES.map((code) => (
          <button
            key={code}
            type="button"
            role="tab"
            aria-selected={code === lang}
            className={`editor-lang ${code === lang ? 'active' : ''}`}
            onClick={() => switchLanguage(code)}
            disabled={busy && code !== lang}
          >
            {languageLabel(code)}
            {languages[code] ? (
              <span className="editor-lang-dot" title={t('guest_instructions.has_content')} />
            ) : null}
          </button>
        ))}
      </div>
      {lang === 'default' ? (
        <p className="muted editor-note">{t('guest_instructions.default_note')}</p>
      ) : null}

      <div className="editor-toolbar" role="toolbar" aria-label={t('guest_instructions.toolbar')}>
        {toolButton(t('guest_instructions.heading'), () => exec('formatBlock', '<h2>'), <strong>H2</strong>)}
        {toolButton(t('guest_instructions.subheading'), () => exec('formatBlock', '<h3>'), <strong>H3</strong>)}
        {toolButton(t('guest_instructions.paragraph'), () => exec('formatBlock', '<p>'), <span>¶</span>)}
        <span className="editor-sep" aria-hidden />
        {toolButton(t('guest_instructions.bold'), () => exec('bold'), <strong>B</strong>)}
        {toolButton(t('guest_instructions.italic'), () => exec('italic'), <em>I</em>)}
        <span className="editor-sep" aria-hidden />
        {toolButton(t('guest_instructions.bullets'), () => exec('insertUnorderedList'), <span>• ≡</span>)}
        {toolButton(t('guest_instructions.numbers'), () => exec('insertOrderedList'), <span>1. ≡</span>)}
        <span className="editor-sep" aria-hidden />
        {toolButton(t('guest_instructions.link'), handleLink, <span>🔗</span>)}
        {toolButton(t('guest_instructions.unlink'), () => exec('unlink'), <span className="editor-unlink">🔗</span>)}
        {toolButton(
          t('guest_instructions.image'),
          () => {
            saveSelection();
            fileInputRef.current?.click();
          },
          <span>{uploading ? '…' : '🖼'}</span>
        )}
        <span className="editor-sep" aria-hidden />
        {toolButton(t('guest_instructions.undo'), () => exec('undo'), <span>↶</span>)}
        {toolButton(t('guest_instructions.redo'), () => exec('redo'), <span>↷</span>)}
        <input
          ref={fileInputRef}
          type="file"
          accept={ACCEPTED_IMAGES}
          hidden
          onChange={(e) => void handleImageFile(e.target.files?.[0])}
        />
      </div>

      <div
        ref={editorRef}
        className="guest-instructions editor-area"
        contentEditable={!loading && !saving}
        suppressContentEditableWarning
        role="textbox"
        aria-multiline="true"
        aria-label={t('guest_instructions.title')}
        data-placeholder={loading ? t('app.loading') : t('guest_instructions.placeholder')}
        onFocus={() => document.execCommand('defaultParagraphSeparator', false, 'p')}
        onInput={() => setDirty(true)}
        onKeyUp={saveSelection}
        onMouseUp={saveSelection}
        onBlur={saveSelection}
        onPaste={handlePaste}
      />

      <div className="actions editor-actions">
        <button
          type="button"
          className="btn nav-link"
          onClick={handleSave}
          disabled={loading || busy || !dirty}
        >
          <Icon name="save" />
          {saving ? t('guest_instructions.saving') : t('guest_instructions.save')}
        </button>
        <button
          type="button"
          className="btn ghost nav-link"
          onClick={() => loadIntoEditor(languages[lang])}
          disabled={loading || busy || !dirty}
        >
          <Icon name="cancel" />
          {t('guest_instructions.discard')}
        </button>
        <button
          type="button"
          className="btn danger nav-link"
          onClick={handleClear}
          disabled={loading || busy || !languages[lang]}
        >
          <Icon name="trash" />
          {t('guest_instructions.clear')}
        </button>
      </div>
      {message ? <div className="success">{message}</div> : null}
      {error ? <div className="error">{error}</div> : null}
    </section>
  );
}
