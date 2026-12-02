/**
 * @file 絵文字パレットと、iOS でも確実に反応するボタンのタップ処理。
 *
 * 絵文字パレットは、モデルが理解できる絵文字を検索付きの一覧で表示し、選んだ絵文字を
 * テキスト欄のカーソル位置に挿入する。
 * - デスクトップ版: 画面中央のダイアログ。開いたまま続けて何個でも挿入できる。
 * - モバイル版: 画面下からのシート。1つ挿入するたびに閉じ、入力中の文章が見えるように戻る。
 *
 * このファイルは app.js より先に読み込まれ、`window.bindTap` と `window.initEmojiPalette` を
 * 公開する。
 */

/**
 * タップされたら `fn` を呼ぶようにボタンを設定する（`click` の代わりに使う）。
 *
 * iOS では、テキスト欄にフォーカスがある（キーボードが出ている）間、その欄のすぐ近くの
 * ボタンをタップしても、テキスト欄のタッチ操作（カーソル移動）に取られて `click` にならない
 * ことがある。そのため、タッチイベントそのものからタップを判定する。
 * - 指が動かず、短い時間で離れたタッチ（または iOS に取り上げられたタッチ）はタップとみなす。
 * - 指が動いたタッチはスクロールとみなし、何もしない。
 * マウスやキーボードによる操作は、これまでどおり `click` で受け付ける。
 *
 * @param {HTMLElement} button 対象のボタン。
 * @param {(e: Event) => void} fn タップ（またはクリック）されたときに呼ぶ関数。
 * @returns {void}
 */
window.bindTap = (button, fn) => {
  /** これ以上指が動いたらスクロールとみなす距離（px）。 */
  const MOVE_PX = 10;
  /** これより長く触れていたらタップとみなさない時間（ms）。 */
  const TAP_MS = 700;
  /**
   * 進行中のタッチ。タッチしていないときは null。
   * @type {{x: number, y: number, t: number, moved: boolean} | null}
   */
  let touch = null;
  /** 最後にタッチでタップを処理した時刻（ms）。直後に来る click の二重処理を防ぐ。 */
  let lastTouchTap = 0;

  /**
   * タップとして `fn` を呼び、時刻を記録する。
   * @param {Event} e きっかけになったタッチイベント。
   */
  const fire = (e) => {
    lastTouchTap = Date.now();
    fn(e);
  };

  button.addEventListener(
    "touchstart",
    (e) => {
      // 2本指以上のタッチや、無効なボタンは対象外。
      if (e.touches.length !== 1 || button.disabled) return (touch = null);
      const p = e.touches[0];
      touch = { x: p.clientX, y: p.clientY, t: Date.now(), moved: false };
    },
    { passive: true }
  );
  button.addEventListener(
    "touchmove",
    (e) => {
      if (!touch) return;
      const p = e.touches[0];
      if (Math.hypot(p.clientX - touch.x, p.clientY - touch.y) > MOVE_PX) touch.moved = true;
    },
    { passive: true }
  );
  button.addEventListener(
    "touchend",
    (e) => {
      const t = touch;
      touch = null;
      if (!t || t.moved || Date.now() - t.t > TAP_MS) return;
      const p = e.changedTouches[0];
      if (p && Math.hypot(p.clientX - t.x, p.clientY - t.y) > MOVE_PX) return;
      e.preventDefault(); // このタップはここで処理するので、後に続く click を起こさない
      fire(e);
    },
    { passive: false }
  );
  // iOS のテキスト操作がタップを取り上げると touchcancel になる。指が動いていなければタップとみなす。
  button.addEventListener("touchcancel", (e) => {
    const t = touch;
    touch = null;
    if (t && !t.moved && Date.now() - t.t <= TAP_MS) fire(e);
  });
  button.addEventListener("click", (e) => {
    if (Date.now() - lastTouchTap < 800) return; // 直前にタッチで処理済み
    fn(e);
  });
};

/**
 * 絵文字パレットに表示する絵文字1つ分の情報（サーバーの /api/config から届く）。
 * @typedef {object} EmojiItem
 * @property {string} emoji 絵文字そのもの。
 * @property {string} label 短い名前（例: 「笑い」）。
 * @property {string} description 読み上げにどう反映されるかの説明。
 */

/**
 * 絵文字パレットを作り、開くボタンに結び付ける。
 *
 * @param {object} options
 * @param {EmojiItem[]} options.items 表示する絵文字の一覧。
 * @param {HTMLTextAreaElement} options.textarea 絵文字を挿入するテキスト欄。
 * @param {HTMLElement} options.openButton パレットを開くボタン。
 * @param {boolean} options.closeOnInsert true なら1つ挿入するたびに閉じる（モバイル版）。
 * @param {() => void} [options.onChange] 挿入でテキストが変わったときに呼ぶ関数（文字数表示の更新など）。
 * @returns {void}
 */
window.initEmojiPalette = ({ items, textarea, openButton, closeOnInsert, onChange }) => {
  // パレットを開いている間はテキスト欄からフォーカスが外れるので、カーソル位置を覚えておく。
  /** @type {{start: number, end: number}} 最後に分かっている選択範囲（カーソル位置）。 */
  let sel = { start: textarea.value.length, end: textarea.value.length };
  /** テキスト欄の今の選択範囲を `sel` に記録する。 */
  const remember = () => {
    sel = { start: textarea.selectionStart, end: textarea.selectionEnd };
  };
  ["input", "click", "keyup", "select", "blur"].forEach((ev) =>
    textarea.addEventListener(ev, remember)
  );

  const dlg = document.createElement("dialog");
  dlg.className = "emoji-dialog";
  dlg.setAttribute("aria-label", "絵文字パレット");
  dlg.innerHTML = `
    <div class="emoji-panel">
      <div class="emoji-grabber"></div>
      <header class="emoji-head">
        <h2>絵文字パレット</h2>
        <button type="button" class="ghost" data-close>閉じる</button>
      </header>
      <p class="emoji-note">文中に入れると、その位置の話し方や声の表現に反映されます。タップでカーソル位置に挿入します。</p>
      <input type="search" class="emoji-search" placeholder="名前や説明で絞り込み（例: 笑い、ゆっくり）" enterkeyhint="search">
      <div class="emoji-grid"></div>
      <p class="emoji-empty" hidden>該当する絵文字がありません</p>
      <footer class="emoji-foot" aria-live="polite"></footer>
    </div>`;
  document.body.append(dlg);

  const grid = dlg.querySelector(".emoji-grid");
  const search = dlg.querySelector(".emoji-search");
  const empty = dlg.querySelector(".emoji-empty");
  const foot = dlg.querySelector(".emoji-foot");

  // 絵文字ごとのボタン。data-search には絞り込みに使う文字列（絵文字・名前・説明）を入れておく。
  const buttons = items.map((item) => {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "emoji-item";
    b.title = `${item.label}: ${item.description}`;
    b.dataset.search = `${item.emoji} ${item.label} ${item.description}`.toLowerCase();
    const glyph = document.createElement("span");
    glyph.className = "emoji-glyph";
    glyph.textContent = item.emoji;
    const label = document.createElement("span");
    label.className = "emoji-label";
    label.textContent = item.label;
    const desc = document.createElement("span");
    desc.className = "emoji-desc";
    desc.textContent = item.description;
    b.append(glyph, label, desc);
    b.addEventListener("click", () => insert(item, b));
    grid.append(b);
    return b;
  });

  // 検索欄: 入力された文字を含む絵文字だけを表示する。
  search.addEventListener("input", () => {
    const q = search.value.trim().toLowerCase();
    let shown = 0;
    buttons.forEach((b) => {
      const hit = !q || b.dataset.search.includes(q);
      b.hidden = !hit;
      if (hit) shown++;
    });
    empty.hidden = shown > 0;
  });

  /**
   * 絵文字を覚えておいたカーソル位置に挿入する（範囲選択されていれば置き換える）。
   * @param {EmojiItem} item 挿入する絵文字。
   * @param {HTMLButtonElement} button 押されたボタン（挿入したことを光らせて示す）。
   */
  function insert(item, button) {
    const text = textarea.value;
    const start = Math.min(sel.start ?? text.length, text.length);
    const end = Math.min(Math.max(sel.end ?? start, start), text.length);
    textarea.value = text.slice(0, start) + item.emoji + text.slice(end);
    const caret = start + item.emoji.length;
    sel = { start: caret, end: caret };
    onChange?.();
    if (closeOnInsert) {
      close();
      // テキスト欄に戻り、カーソルを挿入した絵文字の直後に置く。iOS ではタップの処理の中でしか
      // 入力欄にフォーカスを移せないため、"close" イベントではなくここで行う。
      textarea.focus({ preventScroll: true });
      textarea.setSelectionRange(caret, caret);
      return;
    }
    button.classList.remove("flash");
    void button.offsetWidth; // アニメーションを最初からやり直させる
    button.classList.add("flash");
    foot.textContent = `${item.emoji} ${item.label} を挿入しました`;
  }

  /** パレットを開く。検索欄は空に戻し、一覧を先頭までスクロールする。 */
  function open() {
    // タッチで開いた場合、テキスト欄はこの時点までフォーカスを保っていて blur が起きていない。
    // そのため、ここでカーソル位置を記録する。
    if (document.activeElement === textarea) remember();
    foot.textContent = "";
    search.value = "";
    search.dispatchEvent(new Event("input"));
    document.documentElement.classList.add("emoji-lock");
    dlg.showModal();
    grid.scrollTop = 0;
    // スマホでは検索欄にフォーカスするとキーボードが一覧を隠してしまうので、閉じるボタンに置く。
    if (!closeOnInsert) search.focus();
    else dlg.querySelector("[data-close]").focus({ preventScroll: true });
  }

  /** パレットを閉じる。 */
  function close() {
    dlg.close();
  }

  dlg.addEventListener("close", () => {
    document.documentElement.classList.remove("emoji-lock");
    if (!closeOnInsert) {
      // デスクトップ版: 最後に挿入した位置にカーソルを置いてテキスト欄に戻る。
      textarea.focus({ preventScroll: true });
      textarea.setSelectionRange(sel.start, sel.end);
    }
  });
  // 背景（ダイアログの外側）か「閉じる」を押したら閉じる。
  dlg.addEventListener("click", (e) => {
    if (e.target === dlg || e.target.closest("[data-close]")) close();
  });
  window.bindTap(openButton, open);
};
