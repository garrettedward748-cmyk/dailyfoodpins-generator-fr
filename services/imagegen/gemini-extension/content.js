// Gemini Chat content script: drives the gemini.google.com chat page for one job at a time.
//
// The background worker hands a job over a port; this answers on the same port. Errors start with
// a code (NOT_SIGNED_IN, WRONG_ACCOUNT, NO_PROMPT_BOX, HIDDEN, TIMEOUT) so the agent and the
// platform can tell "sign in again" from "try again" without reading prose.
(() => {
  if (window.__geminiChat) return;

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
  const fail = (code, message) => { throw new Error(`${code}: ${message}`); };

  // No first words this long after Send, Stop still shown: Gemini is stuck.
  const STUCK_MS = 75_000;

  async function waitFor(fn, timeoutMs, onTimeout, every = 250) {
    const end = Date.now() + timeoutMs;
    for (;;) {
      const v = fn();
      if (v) return v;
      if (Date.now() > end) return onTimeout();
      await sleep(every);
    }
  }

  // The prompt box. Gemini's Quill box first; Gemini has started showing signed-in accounts a
  // new composer ("Type @ for connections, skills and more"), so any visible text box in the
  // input area after it, then any visible one that says it is for the prompt.
  const visible = (el) => { const r = el.getBoundingClientRect(); return r.width > 80 && r.height > 8; };
  const PROMPT_LABEL = /prompt|gemini|ask|message|type @|chat/i;
  const boxes = () => $$('[contenteditable="true"], [contenteditable="plaintext-only"], textarea')
    .filter((el) => !el.classList.contains('ql-clipboard') && !el.closest('nav, side-navigation, bard-sidenav, [role="dialog"]') && visible(el));
  const editor = () => $('rich-textarea .ql-editor[contenteditable="true"]') || $('div.ql-editor[role="textbox"]')
    || boxes().find((el) => el.closest('input-area-v2, input-container, [class*="input-area"], [class*="text-input"], [class*="composer"]'))
    || boxes().find((el) => el.getAttribute('role') === 'textbox' || PROMPT_LABEL.test(`${labelOf(el)} ${el.getAttribute('placeholder') || ''} ${el.getAttribute('data-placeholder') || ''}`));
  // What the page held when no prompt box was found: read off the error, Gemini's next shape is fixed from it.
  const pageShape = () => {
    const name = (el) => `${el.tagName.toLowerCase()}${typeof el.className === 'string' && el.className.trim() ? `.${el.className.trim().split(/\s+/).slice(0, 3).join('.')}` : ''}`;
    const all = $$('[contenteditable], textarea, [role="textbox"]').slice(0, 4).map((el) => {
      const chain = [];
      for (let n = el, i = 0; n && i < 4; n = n.parentElement, i++) chain.push(name(n));
      return `${chain.join('<')}[ce=${el.getAttribute('contenteditable')},role=${el.getAttribute('role')},aria=${labelOf(el)},${visible(el) ? 'shown' : 'hidden'}]`;
    });
    return ` [page ${location.pathname}; text boxes: ${all.join(' | ') || 'none'}; dialog: ${$('[role="dialog"], mat-dialog-container') ? 'yes' : 'no'}]`;
  };
  const textIn = (el) => ('value' in el && typeof el.value === 'string' ? el.value : el.innerText);
  const labelOf = (el) => (el.getAttribute('aria-label') || '').trim();
  // English first (the page is opened with hl=en), the account's own language as a fallback, and
  // Gemini's class names last, which no language changes.
  const SEND = /^(send( message)?|envoyer( le message)?|enviar( mensaje| mensagem)?|senden|invia|إرسال)/i;
  const STOP = /^(stop( response| generating)?|arr[êe]ter( la r[ée]ponse)?|interrompre|detener|stopp|إيقاف)/i;
  const sendButton = () =>
    $$('button').find((b) => SEND.test(labelOf(b))) || $$('button.send-button').find((b) => !b.classList.contains('stop'));
  // Gemini's newer composer shows Stop as a square icon whose label is not always "Stop": its icon
  // name is looked for too.
  const STOP_ICON = 'mat-icon[fonticon="stop"], mat-icon[data-mat-icon-name="stop"], mat-icon[fonticon="stop_circle"]';
  const stopButton = () =>
    $$('button').find((b) => STOP.test(labelOf(b)) || /\bstop\b/i.test(labelOf(b)) || $(STOP_ICON, b)) || $('button.send-button.stop');
  // How much the conversation shows: it grows while Gemini thinks or writes, whatever its markup.
  const chatSize = () => (($('chat-window') || $('main') || document.body).innerText || '').length;
  const isDisabled = (b) => !b || b.disabled || b.getAttribute('aria-disabled') === 'true';
  // Gemini's replies. Its own tag first; when a layout has none, the reply's inner parts, each
  // counted once (the outermost of them).
  const REPLY_PARTS = 'response-container, model-response-content, structured-content-container, .model-response-text, message-content';
  const responses = () => {
    const own = $$('model-response');
    if (own.length) return own;
    const parts = $$(REPLY_PARTS).filter((el) => !el.parentElement?.closest(REPLY_PARTS) && !el.closest('user-query'));
    if (parts.length) return parts;
    // Last resort, whatever the markup: each reply has its own Copy button under it (a prompt's is
    // "Copy prompt"). The reply is the nearest box around that button holding its text.
    const chatArea = $('chat-window-content') || $('chat-window') || $('main') || document.body;
    return $$('button', chatArea)
      .filter((b) => /^copy( response)?$/i.test(labelOf(b)) && !b.closest('user-query, input-area-v2, input-container'))
      .map((b) => {
        let n = b.parentElement;
        // Words, not icon names: the row of buttons the Copy button sits in reads "thumb_up
        // thumb_down content_copy..." and was taken for the reply (2026-12-13).
        while (n && n !== chatArea && wordsOf(n).length < 20) n = n.parentElement;
        return n && n !== chatArea ? n : null;
      })
      .filter((n, i, list) => n && list.indexOf(n) === i);
  };
  // Where a reply's words are. Not simply its first .markdown: on some accounts' layout (khalil's,
  // 2026-12-13) that one is there but empty and the words sit in another part, so the answer was
  // handed over blank. The part holding the most text wins, Gemini's thinking aside; with no part
  // holding any, the reply as a whole.
  const TEXT_PARTS = '.markdown, message-content, .model-response-text, structured-content-container, model-response-content';
  // A box's words as the answer would be read: buttons and icons left out (an icon's name is its text).
  const wordsOf = (el) => (el ? toMarkdown(el).replace(/\s+/g, ' ').trim() : '');
  const replyBody = (resp) => {
    let best = null;
    let most = 0;
    for (const part of $$(TEXT_PARTS, resp)) {
      if (part.closest('model-thoughts')) continue;
      const size = wordsOf(part).length;
      if (size > most) { best = part; most = size; }
    }
    return best || resp;
  };
  const replyWords = (resp) => (resp ? wordsOf(replyBody(resp)) : '');
  // What the conversation is made of, for an error: its custom elements, outermost first.
  const chatShape = () => {
    const area = $('chat-window-content') || $('chat-window') || $('main');
    if (!area) return 'no chat area';
    const tags = [...new Set($$('*', area).map((e) => e.tagName.toLowerCase()).filter((t) => t.includes('-')))];
    return `chat elements: ${tags.slice(0, 25).join(',') || 'none'}; text: ${(area.innerText || '').length} chars`;
  };
  const conversationId = () => (location.pathname.match(/\/app\/([A-Za-z0-9_-]+)/) || [])[1] || null;

  // ── who is signed in ───────────────────────────────────────────────────────
  // Signed out, Gemini still opens (with fewer features) and shows a "Sign in" link to Google.
  const signInLink = () =>
    $('a[href*="accounts.google.com/ServiceLogin"], a[href*="accounts.google.com/v3/signin"], a[href*="accounts.google.com/AccountChooser"]') ||
    $$('a, button').find((el) => /^sign in$/i.test((el.textContent || '').trim()));
  // The Google bar's account button names the account: "Google Account: Name (name@gmail.com)".
  const accountLabel = () => $$('a[aria-label], button[aria-label]').map(labelOf)
    .find((l) => /^(Google Account|Compte Google|Cuenta de Google|Google-Konto|حساب Google)/i.test(l) || (/Google/.test(l) && /@/.test(l))) || '';
  const accountEmail = () => (accountLabel().match(/[^\s()]+@[^\s()]+/) || [''])[0].toLowerCase();

  async function checkSession(account) {
    // Whichever shows first: the prompt box (signed in, or a signed-out Gemini) or the sign-in link.
    await waitFor(() => editor() || signInLink(), 20_000, () => fail('NO_PROMPT_BOX', `the Gemini page did not show its prompt box${pageShape()}`));
    await sleep(500); // the account button arrives a moment after the prompt box
    if (signInLink() && !accountLabel()) {
      fail('NOT_SIGNED_IN', 'Gemini is open but no Google account is signed in. Sign in on the Browser page.');
    }
    const email = accountEmail();
    if (account && email && email !== account.toLowerCase()) {
      fail('WRONG_ACCOUNT', `Gemini opened as ${email}, not ${account}. Sign ${account} in on the Browser page.`);
    }
    return email;
  }

  // ── temporary chat ─────────────────────────────────────────────────────────
  // A temporary chat stays out of the account's chat history but has no address to come back to,
  // so it is used only when asked for. The platform's article prompts ask for an ordinary chat,
  // one per article, so each answer has the article's earlier answers in mind. Best effort: if the
  // toggle cannot be found the prompt still goes, as an ordinary chat.
  const temporaryToggle = () => $$('button').find((b) => /^(temporary chat|chat temporaire|discussion temporaire|chat temporal)$/i.test(labelOf(b)));

  // Notices Gemini lays over the page (about Gemini Apps Activity, new features...). They do not
  // stop a scripted click, but one can take the prompt box's focus, so each is closed first.
  // Only a button inside an overlay, and only a "close"-type one: nothing that changes a setting.
  const CLOSE = /^(close|fermer|dismiss|got it|no thanks|non merci|ok|j'ai compris|cerrar|schlie[ßs]en|إغلاق)$/i;
  async function closeNotices() {
    for (let i = 0; i < 3; i++) {
      const button = $$('mat-dialog-container button, [role="dialog"] button, .cdk-overlay-container button, [role="alertdialog"] button')
        .find((b) => CLOSE.test((b.textContent || '').trim()) || CLOSE.test(labelOf(b)));
      if (!button) return;
      button.click();
      await sleep(500);
    }
  }
  const isPressed = (b) => b.getAttribute('aria-pressed') === 'true' || b.classList.contains('active');

  async function setTemporaryChat(on) {
    const toggle = temporaryToggle();
    if (!toggle) return false;
    if (isPressed(toggle) !== on) {
      toggle.click();
      await sleep(800);
      await waitFor(editor, 10_000, () => null);
    }
    return on;
  }

  // ── carrying on a chat ─────────────────────────────────────────────────────
  // An earlier chat's messages arrive a moment after its prompt box. Sending before they are all
  // in would mistake an old answer for the new one, so wait until they stop arriving and the last
  // one is finished. A chat that no longer exists (deleted, or another account's) opens as a new
  // one; the reply then carries the new chat's id and the platform remembers that one instead.
  async function settleHistory(wanted) {
    if (!wanted) return false;
    await waitFor(() => responses().length > 0 || conversationId() !== wanted, 15_000, () => null);
    if (conversationId() !== wanted) return false;
    // Still at the chat's address with none of its messages shown: sending now could take a late
    // old answer for the new one. The platform lets this chat go and the next prompt starts afresh.
    if (!responses().length) fail('NO_PROMPT_BOX', 'the earlier messages of this Gemini chat did not load');
    let count = -1;
    let stableSince = 0;
    await waitFor(() => {
      const n = responses().length;
      const last = responses().at(-1);
      if (n !== count || !last || !$('message-actions', last) || stopButton()) {
        count = n;
        stableSince = Date.now();
        return false;
      }
      return Date.now() - stableSince > 1500;
    }, 20_000, () => null);
    return true;
  }

  // ── input ──────────────────────────────────────────────────────────────────
  function b64ToBytes(b64) {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }
  function bytesToB64(buf) {
    const bytes = new Uint8Array(buf);
    let bin = '';
    for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return btoa(bin);
  }

  // Shift+Enter is a new line in Gemini's box; a plain line break is Enter, and Enter sends.
  function newLine(ed) {
    const e = new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', shiftKey: true, bubbles: true, cancelable: true });
    Object.defineProperty(e, 'keyCode', { get: () => 13 });
    Object.defineProperty(e, 'which', { get: () => 13 });
    ed.dispatchEvent(e);
  }

  const squash = (s) => s.replace(/\s+/g, '');

  // Typed one line at a time. Typed whole, the first line break sent the first line on its own
  // ("Instructions:") and lost the rest; a pasted text never reaches the box at all.
  async function setPrompt(text) {
    const ed = editor();
    ed.focus();
    document.execCommand('selectAll', false);
    document.execCommand('delete', false);
    const before = responses().length;
    if (ed.tagName === 'TEXTAREA') {
      // A plain text box takes the line breaks as they are: no Enter is pressed, so nothing is sent early.
      document.execCommand('insertText', false, text.replace(/\r\n?/g, '\n'));
    } else {
      text.replace(/\r\n?/g, '\n').split('\n').forEach((line, i) => {
        if (i) newLine(ed);
        if (line) document.execCommand('insertText', false, line);
      });
    }
    ed.dispatchEvent(new Event('input', { bubbles: true }));
    await sleep(300);
    if (responses().length > before) fail('NO_PROMPT_BOX', 'Gemini sent part of the prompt while it was being typed');
    // Only the whole prompt is sent: half of one gets a confident answer to the wrong question.
    if (squash(textIn(ed)) !== squash(text)) fail('NO_PROMPT_BOX', 'the whole prompt did not fit in the Gemini prompt box');
  }

  const previewCount = () =>
    $$('uploader-file-preview, uploader-file-preview-container [class*="preview"], [data-test-id*="file-preview"]').length;

  async function attachFiles(files) {
    if (!files.length) return;
    const ed = editor();
    ed.focus();
    const dt = new DataTransfer();
    for (const f of files) dt.items.add(new File([b64ToBytes(f.base64)], f.name, { type: f.mime }));
    const before = previewCount();
    ed.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
    await waitFor(() => previewCount() > before, 30_000, () => fail('UPLOAD', 'Gemini did not take the attached file'));
    // An upload is finished when no progress indicator is left in the input area and Send is enabled.
    await waitFor(
      () => !$('input-area-v2 mat-progress-bar, input-area-v2 mat-progress-spinner, input-area-v2 [role="progressbar"]') && !isDisabled(sendButton()),
      120_000,
      () => fail('UPLOAD', 'the attached file did not finish uploading'),
    );
  }

  // ── output ─────────────────────────────────────────────────────────────────
  const SKIP = new Set(['button', 'mat-icon', 'gem-icon', 'style', 'script', 'sources-list', 'message-actions', 'thinking-overlay']);
  // Icon fonts write the icon's name as text ("thumb_up"): never part of an answer.
  const ICONS = '.google-symbols, [class*="material-symbols"], [class*="material-icons"], [role="toolbar"]';

  function codeBlockInfo(block) {
    const pre = $('pre', block);
    const code = (pre ? $('code', pre) || pre : block).textContent;
    const label = ($('.code-block-decoration span, [class*="decoration"] span', block)?.textContent || '').trim().toLowerCase();
    return { language: label === 'code' ? '' : label, code: code.replace(/\n$/, '') };
  }

  function toMarkdown(node, inPre = false) {
    if (node.nodeType === 3) return inPre ? node.textContent : node.textContent.replace(/\s+/g, ' ');
    if (node.nodeType !== 1) return '';
    const tag = node.tagName.toLowerCase();
    // .attachment-container holds Gemini's follow-up suggestion chips, not the answer.
    if (SKIP.has(tag) || node.classList.contains('attachment-container') || node.hidden || node.matches(ICONS)) return '';
    const kids = () => [...node.childNodes].map((c) => toMarkdown(c, inPre)).join('');
    const h = tag.match(/^h([1-6])$/);
    if (h) return `\n\n${'#'.repeat(+h[1])} ${kids().trim()}\n\n`;
    switch (tag) {
      case 'p': return `\n\n${kids().trim()}\n\n`;
      case 'br': return '  \n';
      case 'hr': return '\n\n---\n\n';
      case 'strong': case 'b': return `**${kids()}**`;
      case 'em': case 'i': return `*${kids()}*`;
      case 'code': return inPre ? kids() : `\`${node.textContent}\``;
      case 'a': return node.href ? `[${kids()}](${node.href})` : kids();
      case 'img': return node.src ? `![${node.alt || ''}](${node.src})` : '';
      case 'blockquote': return `\n\n${kids().trim().split('\n').map((l) => `> ${l}`).join('\n')}\n\n`;
      case 'ul': case 'ol': {
        let n = 0;
        const items = [...node.children].filter((c) => c.tagName.toLowerCase() === 'li').map((li) => {
          const body = toMarkdown(li).trim().replace(/\n/g, '\n  ');
          return `${tag === 'ol' ? `${++n}.` : '-'} ${body}`;
        });
        return `\n\n${items.join('\n')}\n\n`;
      }
      case 'table': {
        const rows = $$('tr', node).map((tr) => $$('th,td', tr).map((c) => toMarkdown(c).trim().replace(/\|/g, '\\|').replace(/\n+/g, ' ')));
        if (!rows.length) return '';
        const head = rows[0];
        return `\n\n| ${head.join(' | ')} |\n| ${head.map(() => '---').join(' | ')} |\n${rows.slice(1).map((r) => `| ${r.join(' | ')} |`).join('\n')}\n\n`;
      }
      case 'code-block': {
        const { language, code } = codeBlockInfo(node);
        return `\n\n\`\`\`${language}\n${code}\n\`\`\`\n\n`;
      }
      default: return kids();
    }
  }

  // The markdown is the faithful form (Gemini's own DOM is full of citation chips); text is it minus the syntax.
  function plainText(md) {
    return md
      .replace(/^```.*$/gm, '')
      .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/\*\*([^*]+)\*\*/g, '$1')
      .replace(/(^|[^*])\*([^*\n]+)\*/g, '$1$2')
      .replace(/`([^`\n]+)`/g, '$1')
      .replace(/^#{1,6} /gm, '')
      .replace(/^\| ?-{3}.*$/gm, '')
      .replace(/^\| ?(.*?) ?\|$/gm, (_, row) => row.split(' | ').join('\t'))
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  // A blob: picture refuses fetch() under the page's rules, but its pixels are same-origin, so a canvas reads them.
  async function imageBytes(img) {
    const src = img.currentSrc || img.src;
    try {
      const r = await fetch(src, { credentials: 'include' });
      if (r.ok) return { buf: await r.arrayBuffer(), mime: (r.headers.get('content-type') || 'image/png').split(';')[0] };
    } catch { /* fall through */ }
    if (!img.complete || !img.naturalWidth) return null;
    try {
      const c = document.createElement('canvas');
      c.width = img.naturalWidth;
      c.height = img.naturalHeight;
      c.getContext('2d').drawImage(img, 0, 0);
      const blob = await new Promise((r) => c.toBlob(r, 'image/png'));
      return blob ? { buf: await blob.arrayBuffer(), mime: 'image/png' } : null;
    } catch {
      return null; // a cross-origin picture taints the canvas
    }
  }

  async function collectImages(root, withData) {
    const seen = new Set();
    const out = [];
    for (const img of $$('img', root)) {
      const src = img.currentSrc || img.src;
      if (!src || seen.has(src) || src.startsWith('data:image/svg')) continue;
      if ((img.naturalWidth || img.width) < 80 && (img.naturalHeight || img.height) < 80) continue; // icons, avatars
      seen.add(src);
      const item = { url: src, alt: img.alt || '' };
      const got = withData ? await imageBytes(img) : null;
      if (got) Object.assign(item, { mime: got.mime, data_base64: bytesToB64(got.buf) });
      out.push(item);
    }
    return out;
  }

  // Gemini shows a finished JSON answer as a folding tree, with "Tree" and "Code" buttons over it
  // (2026-12-18). The tree has no quotes around its keys and folds its inner lists away, so what is
  // read off it is not the answer. The text is there in the Code view only.
  const isJson = (text) => {
    const t = String(text || '').trim();
    if (!/^[[{]/.test(t)) return false;
    try { JSON.parse(t); return true; } catch { return false; }
  };
  const jsonBlocks = (resp) => (resp ? $$('code-block, pre', resp) : [])
    .filter((b) => !b.parentElement?.closest('code-block, pre'))
    .map((b) => codeBlockInfo(b).code).filter(isJson);
  // The Code side of each switch: the innermost element reading exactly "Code" near one reading "Tree".
  const codeSwitches = (resp) => {
    const named = (name) => $$('*', resp).filter((el) => !el.closest('pre, code')
      && ((el.textContent || '').trim() === name || labelOf(el) === name)
      && ![...el.children].some((c) => (c.textContent || '').trim() === name));
    const codes = named('Code');
    return named('Tree').map((tree) => {
      for (let n = tree.parentElement, i = 0; n && n !== resp.parentElement && i < 6; n = n.parentElement, i++) {
        const code = codes.find((c) => n.contains(c));
        if (code) return code;
      }
      return null;
    }).filter(Boolean);
  };
  async function showCode(resp) {
    for (const code of codeSwitches(resp)) {
      const before = resp.textContent;
      (code.closest('button, [role="tab"], [role="radio"], [role="button"], label') || code).click();
      await waitFor(() => resp.textContent !== before, 3000, () => null, 100);
      await sleep(300);
    }
  }

  // `written` is the JSON seen while the reply was being written, before the tree replaced it.
  async function extract(resp, withImages, written = '') {
    await showCode(resp);
    const result = await read(resp, withImages);
    if (written && !result.code_blocks.some((b) => isJson(b.code)) && !isJson(result.text)) {
      result.code_blocks.unshift({ language: 'json', code: written });
    }
    return result;
  }

  async function read(resp, withImages) {
    const body = replyBody(resp);
    const markdown = toMarkdown(body).replace(/\n{3,}/g, '\n\n').trim();
    return {
      conversation_id: conversationId(),
      text: plainText(markdown),
      markdown,
      code_blocks: $$('code-block', resp).map(codeBlockInfo),
      links: [...new Map($$('a[href]', body).filter((a) => /^https?:/.test(a.href)).map((a) => [a.href, { url: a.href, text: a.textContent.trim() }])).values()],
      images: await collectImages(resp, withImages),
    };
  }

  // ── the job ────────────────────────────────────────────────────────────────
  async function chat({ prompt = '', files = [], account = '', temporary = true, conversationId: wanted = '', images = true, timeoutMs = 240_000, excluded = [], reopened = false }) {
    // A page that is not visible may not draw the reply as it streams in.
    // The service worker restores a minimized window before each prompt; give
    // it a moment, then go on regardless -- Chrome here runs with background
    // throttling off, and a hidden page answering late beats one never asked.
    for (let i = 0; i < 20 && document.visibilityState !== 'visible'; i++) await sleep(250);
    const email = await checkSession(account);
    // Gemini's own browser: an account removed from Setup -> Gemini is still
    // signed in there, but is not written with -- the next one is.
    if (email && excluded.map((a) => a.toLowerCase()).includes(email.toLowerCase())) {
      fail('NOT_ALLOWED', `removed from Gemini's accounts in Setup, so not written with, as ${email}`);
    }
    const continued = await settleHistory(wanted);
    // Carrying on a chat is never temporary; a new chat is temporary only when asked.
    const temp = continued ? false : await setTemporaryChat(Boolean(temporary && !wanted));
    await waitFor(editor, 15_000, () => fail('NO_PROMPT_BOX', `the Gemini page did not show its prompt box${pageShape()}`));
    // A prompt sent the instant the box shows, before the page has finished
    // setting itself up, is one that can hang on its dots: a moment first.
    await sleep(2500);
    await closeNotices();

    // Asked again (the platform retrying, the page reloaded) after Gemini had
    // in fact answered: that answer is the last thing in this chat, under this
    // same prompt. Taken as it is, not asked a third time.
    if (continued && !files.length) {
      const flat = (t) => String(t || '').replace(/\s+/g, ' ').trim();
      // Reopened because the reply hung: Gemini may still be finishing it.
      if (reopened) await waitFor(() => !stopButton(), 60_000, () => {});
      const asked = $$('user-query').at(-1);
      const reply = responses().at(-1);
      const want = flat(prompt);
      const got = flat(asked?.innerText).replace(/^you said\s*/i, '');
      const same = want.length > 40 && got.includes(want.slice(0, 120)) && got.includes(want.slice(-80));
      const after = asked && reply && (asked.compareDocumentPosition(reply) & Node.DOCUMENT_POSITION_FOLLOWING);
      // Only an answer never handed over: one already handed over and asked
      // again was not good enough (not JSON, say), and is asked anew.
      if (same && after && !stopButton()) await showCode(reply); // known by the same words as when handed over
      if (same && after && !stopButton() && flat(replyWords(reply)) && !handedOver(reply)) {
        const result = await extract(reply, images);
        noteHandedOver(reply);
        return { ...result, account: email, temporary: temp, continued, reused: true };
      }
    }

    // The answer is the response that was not on the page before Send, at the end of the chat.
    let old = new Set(responses());
    const isNew = () => { const last = responses().at(-1); return last && !old.has(last) ? last : null; };
    let sentAt = 0;
    const submit = async () => {
      // An earlier prompt still stuck on its dots holds the Send button: stopped first.
      if (stopButton()) {
        stopButton().click();
        await waitFor(() => !stopButton(), 10_000, () => {});
        await sleep(1500);
      }
      old = new Set(responses());
      await setPrompt(prompt);
      await attachFiles(files);
      await closeNotices();
      const send = await waitFor(() => { const b = sendButton(); return !isDisabled(b) && b; }, 15_000,
        () => fail('NO_PROMPT_BOX', `the Send button ${sendButton() ? 'stayed disabled' : 'was not found'} (page language: ${document.documentElement.lang || 'unknown'})`));
      send.click();
      sentAt = Date.now();
    };
    await submit();
    const firstSent = sentAt;
    const deadline = firstSent + timeoutMs;

    // Wait for the reply's first words. While Gemini shows its Stop button it
    // is working on it, so it is not given up on after a minute. But Gemini
    // sometimes sits on its loading dots for good (seen 2026-11-11: minutes,
    // nothing): then its Stop is pressed and the prompt sent again, once.
    let resent = false;
    let size = chatSize();
    let grewAt = Date.now();
    for (;;) {
      const r = isNew();
      const words = replyWords(r);
      if (words) break;
      const waited = Date.now() - sentAt;
      // The page still changing is Gemini at work (thinking, writing) even when its Stop button is
      // not recognised: a reply that was being written was given up on as never started.
      const shown = chatSize();
      if (shown !== size) { size = shown; grewAt = Date.now(); }
      const still = Date.now() - grewAt;
      if (!stopButton() && waited > 60_000 && still > 45_000) {
        if (limitShown()) fail('LIMIT', `Gemini's usage limit is reached (${limitShown()}) as ${email || 'this account'}`);
        if (r) break; // a reply with no words (a picture, an empty answer): read as it is
        // The prompt still in the box: the Send click did not take (Gemini's newer composer
        // can let one pass). Sent again, once, rather than failing the article.
        const box = editor();
        const left = box ? squash(textIn(box)) : '';
        if (!resent && left && squash(prompt).startsWith(left.slice(0, 60))) {
          resent = true;
          const send = sendButton();
          if (send && !isDisabled(send)) send.click();
          else box.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true }));
          sentAt = Date.now();
          continue;
        }
        const send = sendButton();
        fail('TIMEOUT', `Gemini did not start answering [prompt left in the box: ${left.length} chars; `
          + `send: ${send ? `${labelOf(send) || send.className}${isDisabled(send) ? ' (disabled)' : ''}` : 'none'}; `
          + `replies on the page: ${responses().length}; page ${location.pathname}; ${chatShape()}]`);
      }
      // Thinking out loud first (a thinking model) is working, not stuck.
      const thinking = r && ($('model-thoughts', r)?.innerText || '').trim();
      // First, the chat opened again: the reply hanging here is often already
      // made (the chat even gets its title) and only the page did not show
      // it. The service worker reloads the chat and runs this prompt there,
      // where the answer is taken if it is there and asked again if not.
      if (!reopened && !thinking && still > 45_000 && waited > STUCK_MS && conversationId() && Date.now() + 90_000 < deadline && current) {
        current.port.postMessage({ id: current.id, reopen: conversationId(), timeoutMs: deadline - Date.now() });
        await new Promise(() => {}); // the page is about to be reloaded
      }
      if (!resent && !thinking && still > 45_000 && waited > STUCK_MS && Date.now() + 60_000 < deadline) {
        resent = true;
        stopButton()?.click();
        await sleep(3000);
        await submit();
        continue;
      }
      if (Date.now() > deadline) {
        if (limitShown()) fail('LIMIT', `Gemini's usage limit is reached (${limitShown()}) as ${email || 'this account'}`);
        fail('TIMEOUT', `Gemini showed no answer in ${Math.round(timeoutMs / 1000)}s${resent ? ', asked twice' : ''}`);
      }
      await sleep(400);
    }
    // Done when the reply's action row (copy, redo) is shown and no Stop button is left, for 1.5 s.
    // Or, when Gemini's markup has no action row where it is looked for, when
    // the Stop button is gone and the reply has not changed for 4 s: the
    // answer was on the page and the prompt was asked again for want of it.
    let stableSince = 0;
    let quietSince = 0;
    let lastText = '';
    let written = '';
    const end = deadline;
    for (;;) {
      const last = responses().at(-1);
      const text = last ? (last.innerText || '') : '';
      if (text !== lastText) written = jsonBlocks(last)[0] || written;
      if (last && $('message-actions', last) && !stopButton()) {
        stableSince ||= Date.now();
        if (Date.now() - stableSince > 1500) break;
      } else {
        stableSince = 0;
      }
      if (last && text.trim() && text === lastText && !stopButton()) {
        quietSince ||= Date.now();
        if (Date.now() - quietSince > 4000) break;
      } else {
        quietSince = 0;
      }
      lastText = text;
      if (Date.now() > end) {
        if (limitShown()) fail('LIMIT', `Gemini's usage limit is reached (${limitShown()}) as ${email || 'this account'}`);
        fail('TIMEOUT', 'Gemini was still answering when the time ran out');
      }
      await sleep(400);
    }
    const last = responses().at(-1);
    const result = await extract(last, images, written);
    // Nothing read from a reply Gemini did write: said with what the page holds, so a layout the
    // extension cannot read yet shows in the error rather than as a blank answer.
    if (!result.markdown && !result.images.length) {
      fail('EMPTY', `Gemini's reply was on the page but no words were read from it [reply: <${last?.tagName.toLowerCase() || 'none'}`
        + ` class="${String(last?.className || '').slice(0, 80)}">, ${wordsOf(last).length} chars; replies on the page: ${responses().length}; ${chatShape()}]`);
    }
    noteHandedOver(last);
    // Gemini can go on answering, with a lesser model, under its "Limit reached" banner.
    return { ...result, account: email, temporary: temp, continued, limit: limitShown() };
  }

  // Replies already handed to the agent, by a short fingerprint, for this tab.
  function fingerprint(el) {
    const t = String(jsonBlocks(el)[0] || el?.innerText || '').replace(/\s+/g, ' ').trim();
    let h = 0;
    for (let i = 0; i < t.length; i++) h = (h * 31 + t.charCodeAt(i)) | 0;
    return `${t.length}:${h}`;
  }
  function handedOver(el) {
    try { return JSON.parse(sessionStorage.getItem('geminiHanded') || '[]').includes(fingerprint(el)); } catch { return false; }
  }
  function noteHandedOver(el) {
    try {
      const list = JSON.parse(sessionStorage.getItem('geminiHanded') || '[]');
      list.push(fingerprint(el));
      sessionStorage.setItem('geminiHanded', JSON.stringify(list.slice(-50)));
    } catch { /* storage refused: worst case a reply is asked again */ }
  }

  // The free plan's banner over the prompt box: "Limit reached · Resets at
  // 10:44" (or in French). With it shown, a prompt waits or is cut short;
  // said as such rather than as a timeout.
  function limitShown() {
    const banner = $$('div, span, p').find((el) => !el.childElementCount
      && /^(limit reached|limite atteinte|limite d.utilisation atteinte)\b/i.test((el.textContent || '').trim()));
    if (!banner) return '';
    const around = (banner.parentElement?.textContent || banner.textContent || '').replace(/\s+/g, ' ').trim();
    return around.slice(0, 80);
  }

  // The job this page is running and the port it came on, for chat() to ask
  // the service worker to reopen the chat.
  let current = null;

  window.__geminiChat = { chat, setPrompt, toMarkdown, plainText, extract };

  if (typeof chrome !== 'undefined' && chrome.runtime?.id) {
    const port = chrome.runtime.connect({ name: 'gemini-chat' });
    port.onMessage.addListener(async (msg) => {
      if (msg.cmd === 'look') { // who is signed in here, and is its limit reached: nothing is asked
        try {
          const email = await checkSession('');
          await waitFor(limitShown, 5000, () => null);
          port.postMessage({ id: msg.id, ok: true, result: { email, limit: limitShown() } });
        } catch (e) {
          port.postMessage({ id: msg.id, ok: false, error: e.message || String(e) });
        }
        return;
      }
      if (msg.cmd !== 'run') return;
      current = { port, id: msg.job.id };
      try {
        port.postMessage({ id: msg.job.id, ok: true, result: await chat(msg.job.payload) });
      } catch (e) {
        port.postMessage({ id: msg.job.id, ok: false, error: e.message || String(e) });
      }
    });
  }
})();
