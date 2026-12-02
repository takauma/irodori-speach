/**
 * @file Irodori-Speachの画面全体の処理（デスクトップ版・モバイル版で共通）。
 *
 * desktop.html と mobile.html は同じ要素 id を使っているので、このファイル1つで両方を動かす。
 * 要素が片方のページにしかないもの（例: #cancel, #nowPlaying, #sheet）は、存在するときだけ
 * 処理する。
 *
 * 主な流れ:
 * 1. init() で /api/config を読み、話者・モデル・設定を画面に並べる。
 * 2. 「読み上げる」で generate() がジョブを送り、状態の変化を Server-Sent Events で受け取る。
 * 3. 完成した音声は履歴（サーバー側に端末ごとに保存）に加わり、すぐ再生される。
 *
 * 話者の管理（speakers.js）は、末尾で公開する `window.irodori` を通してこのファイルの
 * 関数を使う。
 */

/**
 * 話者1人分の情報（/api/config と /api/speakers から届く）。
 * @typedef {object} Speaker
 * @property {string} id 話者 ID（例: "spk-1a2b3c4d"）。
 * @property {string} name 表示名。
 * @property {number} seconds 声のサンプルの合計秒数。
 * @property {number} clips 声のサンプルのクリップ数。
 * @property {string} mode 登録方法（"simple" / "detail" / ""）。
 * @property {number} version 声が差し替えられるたびに変わる値（音声 URL のキャッシュ避けに使う）。
 * @property {number} hue アイコンの色相（0〜359）。
 * @property {string} icon アイコンに表示する文字。空なら名前の1文字目。
 */

/**
 * 選べるモデル1つ分の情報。
 * @typedef {object} ModelInfo
 * @property {string} id モデル ID。
 * @property {string} label 表示名（例: 「標準（高品質）」）。
 * @property {string} detail 補足説明。
 */

/**
 * /api/config の内容。
 * @typedef {object} AppConfig
 * @property {Speaker[]} speakers 話者の一覧（表示順）。
 * @property {ModelInfo[]} models モデルの一覧。
 * @property {string} default_model 最初に選ぶモデルの ID。
 * @property {number} max_chars 読み上げテキストの最大文字数。
 * @property {number} [max_caption_chars] 「話し方の指示」の最大文字数。
 * @property {{label: string, caption: string}[]} [caption_examples] 「話し方の指示」の例。
 * @property {{emoji: string, label: string, description: string}[]} [emojis] 絵文字パレットの中身。
 */

/**
 * 画面に表示する履歴1件分。サーバーの履歴メタデータを toItem() で変換したもの。
 * @typedef {object} HistoryItem
 * @property {string} id 履歴 ID。
 * @property {string} url 音声（MP3）の URL。
 * @property {string} text 読み上げたテキスト。
 * @property {string} speaker 話者の表示名（話者が消えていれば ID）。
 * @property {string} model モデルの表示名。
 * @property {{speaker: string, model: string, speed: number, expression: string, caption: string}} body
 *   生成したときの設定（「この設定を反映」で使う）。
 * @property {number} size ファイルサイズ（バイト）。
 * @property {number} chars 文字数。
 * @property {number} seed 生成に使ったシード値。
 * @property {boolean} favorite お気に入りかどうか。
 * @property {number} duration 音声の長さ（秒）。
 * @property {number} elapsed 生成にかかった時間（秒）。
 * @property {number} wait 順番待ちの時間（秒）。
 * @property {Date} time 作成日時。
 */

/**
 * 生成ジョブの状態（/api/jobs と /api/events から届く）。
 * @typedef {object} JobStatus
 * @property {string} id ジョブ ID。
 * @property {"queued"|"loading"|"running"|"done"|"error"|"canceled"|"gone"} state
 *   状態。"gone" はジョブが見つからない（期限切れなど）ことを表す。
 * @property {number} ahead 自分より前に待っているジョブの数。
 * @property {number} progress 進み具合（0〜1）。
 * @property {string} message エラーや取り消しの理由。
 * @property {object|null} history 完成したときの履歴メタデータ。
 */

/**
 * サーバー全体の状態（/api/status と /api/events から届く）。
 * @typedef {object} ServerStatus
 * @property {string|null} loaded 読み込み済みのモデル ID。
 * @property {string|null} loading 読み込み中のモデル ID。
 * @property {"download"|"load"|null} phase 読み込み中の段階（初回のダウンロード中か、メモリに読み込み中か）。
 * @property {string|null} error 直近のモデル読み込みエラー。
 * @property {boolean} busy 生成中かどうか。
 * @property {number} queued 待っているジョブの数。
 */

(() => {
  /**
   * id で要素を取り出す（document.getElementById の短縮形）。
   * @param {string} id 要素の id。
   * @returns {HTMLElement|null}
   */
  const $ = (id) => document.getElementById(id);
  /** この端末だけに覚えておく設定（localStorage。キーには "irodori." が付く）。 */
  const store = {
    /**
     * @param {string} k キー。
     * @param {string} [d] 保存されていないときの値。
     * @returns {string|undefined}
     */
    get: (k, d) => localStorage.getItem("irodori." + k) ?? d,
    /**
     * @param {string} k キー。
     * @param {string} v 保存する値。
     */
    set: (k, v) => localStorage.setItem("irodori." + k, v),
  };
  /** 色を決めていない話者に、並び順で割り当てるアイコンの色相。 */
  const AVATAR_HUES = [340, 200, 145, 35, 265, 15];

  /** @type {AppConfig|null} サーバーから読んだ設定。init() で入る。 */
  let config = null;
  /** @type {HistoryItem[]} この端末の履歴（新しい順）。 */
  const history = [];

  // ごく短い無音の音声。タップの処理の中でこれを再生しておくと iOS Safari の音声再生の
  // 制限が解除され、あとで届いた本物の音声を自動で再生できる。
  const SILENT_WAV =
    "data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEAQB8AAIA+AAACABAAZGF0YQAAAAA=";

  /**
   * ラジオボタンのグループで選ばれている値を返す。
   * @param {string} name ラジオボタンの name 属性（"speaker" / "model"）。
   * @returns {string|null} 選ばれている値。何も選ばれていなければ null。
   */
  function selected(name) {
    const el = document.querySelector(`input[name="${name}"]:checked`);
    return el ? el.value : null;
  }

  /**
   * 選択肢をラジオボタンのカードとして並べる（話者やモデルの選択に使う）。
   * @template {{id: string}} T
   * @param {HTMLElement} container 並べる先の要素（中身は置き換える）。
   * @param {string} name ラジオボタンの name 属性。
   * @param {T[]} items 選択肢。
   * @param {string} current 最初に選んでおく選択肢の id。
   * @param {(item: T, i: number) => Node[]} makeBody カードの中身を作る関数。
   * @returns {void}
   */
  function renderChoices(container, name, items, current, makeBody) {
    container.innerHTML = "";
    items.forEach((item, i) => {
      const label = document.createElement("label");
      label.className = "choice";
      const input = document.createElement("input");
      input.type = "radio";
      input.name = name;
      input.value = item.id;
      input.checked = item.id === current;
      const body = document.createElement("span");
      body.className = "choice-body";
      body.append(...makeBody(item, i));
      label.append(input, body);
      container.append(label);
    });
  }

  /**
   * 要素を作る小さなヘルパー。
   * @param {string} tag タグ名。
   * @param {string|null} [cls] class 属性。
   * @param {string|null} [text] 中に入れる文字列（textContent として入れるので HTML にはならない）。
   * @returns {HTMLElement}
   */
  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }

  /**
   * 話者の丸いアイコンを作る。色と文字は話者ごとの設定、文字が空なら名前の1文字目を使う。
   * 2文字以上のときは data-long="1" を付け、CSS で文字を小さくする。
   * @param {Speaker} s 話者。
   * @param {number} [i=0] 並び順（色が未設定のときの予備の色を決める）。
   * @returns {HTMLSpanElement}
   */
  function makeAvatar(s, i = 0) {
    const text = s.icon || [...(s.name || "?")][0];
    const a = el("span", "avatar", text);
    a.style.setProperty("--hue", s.hue ?? AVATAR_HUES[i % AVATAR_HUES.length]);
    const chars = window.Intl?.Segmenter
      ? [...new Intl.Segmenter("ja", { granularity: "grapheme" }).segment(text)].length
      : [...text].length;
    if (chars > 1) a.dataset.long = "1";
    return a;
  }

  /**
   * 話者の選択肢を描き直す。前回選んだ話者が残っていれば、それを選んでおく。
   * 話者が1人もいないとき（初めて起動したときなど）は、登録を促す案内を表示する。
   */
  function renderSpeakers() {
    if (!config.speakers.length) {
      const box = $("speakers");
      box.innerHTML = "";
      const empty = el("div", "spk-empty");
      empty.append(
        el("p", "spk-empty-title", "話者がまだ登録されていません"),
        el("p", "spk-empty-text", "読み上げに使う声を登録してください。録音するか、音声ファイルを選んで登録できます。")
      );
      const add = el("button", "primary spk-empty-add", "＋ 話者を登録する");
      add.type = "button";
      add.onclick = () => $("speakerManage")?.click();
      empty.append(add);
      box.append(empty);
      return;
    }
    const ids = config.speakers.map((s) => s.id);
    let current = store.get("speaker", ids[0]);
    if (!ids.includes(current)) current = ids[0];
    renderChoices($("speakers"), "speaker", config.speakers, current, (s, i) => {
      return [makeAvatar(s, i), el("span", "choice-name", s.name)];
    });
  }

  /** モデルの選択肢を描き直す。 */
  function renderModels() {
    const ids = config.models.map((m) => m.id);
    let current = store.get("model", config.default_model);
    if (!ids.includes(current)) current = config.default_model;
    renderChoices($("models"), "model", config.models, current, (m) => [
      el("span", "choice-name", m.label),
      el("span", "choice-detail", m.detail),
    ]);
    updateModelName();
  }

  /** モバイル版の上部ボタンに、選んでいるモデルの名前を表示する。 */
  function updateModelName() {
    const nameEl = $("modelName");
    if (!nameEl) return;
    const m = config.models.find((x) => x.id === selected("model"));
    nameEl.textContent = m ? m.label : "";
  }

  /**
   * モデル ID を表示名に変える。
   * @param {string} id モデル ID。
   * @returns {string} 表示名（知らない ID ならそのまま）。
   */
  function modelLabel(id) {
    const m = config.models.find((x) => x.id === id);
    return m ? m.label : id;
  }

  /**
   * 画面上部のサーバー状態表示を変える。
   * @param {string} text 表示する文字列。
   * @param {"ok"|"busy"|"error"} [kind] 種類（CSS で色を変える）。
   */
  function setStatus(text, kind) {
    const s = $("status");
    s.textContent = text;
    s.dataset.kind = kind || "";
  }

  /**
   * サーバー全体（LAN の全員で共有）の状態を表示する。モデルは人ごとの設定で、その人の
   * 生成のときに切り替わるので、ここには表示しない。
   * @param {ServerStatus} st サーバーの状態。
   */
  function showServerStatus(st) {
    const parts = [];
    if (st.loading) parts.push("モデルを準備中"); // 初回のダウンロード中も含む
    else if (st.busy) parts.push("処理中");
    if (st.queued) parts.push(`待機 ${st.queued}件`);
    if (st.error && !st.busy) setStatus("サーバー: エラー", "error");
    else if (parts.length) setStatus(`サーバー: ${parts.join(" ・ ")}`, "busy");
    else setStatus("サーバー: 空き", "ok");
  }

  // ---- リアルタイム更新
  // サーバーの状態（と実行中のジョブの状態）は、変化したときにサーバーから
  // Server-Sent Events（/api/events）で送られてくる。ページから毎秒問い合わせることはしない。

  /** イベントストリームの接続と、ジョブの状態の受け渡し。 */
  const events = {
    /** @type {EventSource|null} 開いている接続。 */
    source: null,
    /** @type {string|null} 状態を受け取りたいジョブの ID（なければサーバーの状態だけ）。 */
    jobId: null,
    /** @type {JobStatus|null} 届いたが、まだ waitJob() に渡していない最新のジョブ状態。 */
    latestJob: null,
    /** @type {(() => void)|null} waitJob() が待っている間の通知先。 */
    waiter: null,
    /** @type {ServerStatus|null} 最後に届いたサーバーの状態。 */
    status: null,
  };

  /** イベントストリームを（開き直して）開く。今の events.jobId のジョブの状態も受け取る。 */
  function openEvents() {
    if (events.source) events.source.close();
    const url = events.jobId ? `/api/events?job=${encodeURIComponent(events.jobId)}` : "/api/events";
    const es = new EventSource(url);
    events.source = es;
    es.onmessage = (e) => {
      let msg;
      try { msg = JSON.parse(e.data); } catch { return; }
      if (msg.status) {
        events.status = msg.status;
        showServerStatus(msg.status);
      }
      if (msg.job && msg.job.id === events.jobId) {
        events.latestJob = msg.job;
        if (events.waiter) {
          const w = events.waiter;
          events.waiter = null;
          w();
        }
      }
    };
    // EventSource は自分でつなぎ直す。それまでの間は接続できないことを表示しておく。
    es.onerror = () => setStatus("サーバーに接続できません", "error");
  }

  /**
   * 状態を受け取るジョブを切り替え、接続を開き直す。
   * @param {string|null} id ジョブ ID。null ならサーバーの状態だけを受け取る。
   */
  function watchJob(id) {
    events.jobId = id;
    events.latestJob = null;
    openEvents();
  }

  /**
   * 見ているジョブの次の状態を待つ。しばらく何も届かないとき（途中の機器がストリームを止めている、
   * スマホが裏で接続を切った など）は、1回だけ直接問い合わせる。
   * @param {number} [fallbackMs=20000] 直接問い合わせるまで待つ時間（ms）。
   * @returns {Promise<JobStatus>}
   */
  function waitJob(fallbackMs = 20000) {
    if (events.latestJob) {
      const st = events.latestJob;
      events.latestJob = null;
      return Promise.resolve(st);
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(async () => {
        events.waiter = null;
        try {
          resolve(await apiJson(await fetch(`/api/jobs/${events.jobId}`, { cache: "no-store" })));
        } catch (err) {
          reject(err);
        }
      }, fallbackMs);
      events.waiter = () => {
        clearTimeout(timer);
        const st = events.latestJob;
        events.latestJob = null;
        resolve(st);
      };
    });
  }

  /** 接続が切れていたらつなぎ直す。スマホはページが裏にある間に黙って接続を切ることがある。 */
  function reviveEvents() {
    if (!events.source || events.source.readyState === EventSource.CLOSED) openEvents();
  }

  /** テキスト欄の文字数表示を更新する（上限を超えたら data-over="1" で赤くする）。 */
  function updateCount() {
    const n = $("text").value.length;
    $("count").textContent = `${n} / ${config.max_chars}`;
    $("count").dataset.over = n > config.max_chars ? "1" : "";
  }

  /**
   * エラーメッセージを表示する。
   * @param {string} [msg] メッセージ。空なら非表示にする。
   */
  function showError(msg) {
    const e = $("error");
    e.textContent = msg || "";
    e.hidden = !msg;
  }

  // ---- 生成ジョブの流れ: 送信 → 状態を受け取る（待機中 / モデル切替中 / 生成中）→ 音声を受け取る

  /**
   * 実行中のジョブ。なければ null。
   * @type {{id: string, body: object, text: string, started: number}|null}
   */
  let job = null;

  /**
   * 「読み上げる」ボタンの表示と状態を変える。
   * @param {string} label ボタンの文字。
   * @param {boolean} busyOn true なら押せなくし、取り消しボタンを出す。
   */
  function setButton(label, busyOn) {
    const btn = $("generate");
    btn.disabled = busyOn;
    btn.dataset.busy = busyOn ? "1" : "";
    btn.querySelector(".label").textContent = label;
    const cancel = $("cancel");
    if (cancel) cancel.hidden = !busyOn;
  }

  /**
   * ジョブの状態を、ボタンに出す短い文章にする。
   * モデルのダウンロード中と読み込み中は区別せず、まとめて「準備中」「切替中」と表示する。
   * @param {JobStatus} st ジョブの状態。
   * @returns {string}
   */
  function describe(st) {
    const sec = Math.round((performance.now() - job.started) / 1000);
    if (st.state === "queued") {
      if (st.ahead > 0) return `待機中…(前に${st.ahead}件)`;
      // 前に読み上げはないが、サーバーが起動時のモデルの準備（初回はダウンロード）をしている
      if (events.status?.loading) return "モデル準備中…";
      return "まもなく開始…";
    }
    if (st.state === "loading") return `モデル切替中…(${sec}秒)`;
    if (st.state === "running") return `生成中…(${Math.round(st.progress * 100)}%)`;
    return "…";
  }

  /**
   * API の応答を JSON として読む。エラーの応答なら、サーバーが返した説明（detail）を
   * メッセージにした Error を投げる。
   * @param {Response} res fetch の応答。
   * @returns {Promise<any>} 応答の JSON。
   * @throws {Error} 応答がエラー（2xx 以外）のとき。
   */
  async function apiJson(res) {
    if (res.ok) return res.json();
    let detail = `エラー (${res.status})`;
    try {
      const j = await res.json();
      if (j.detail) detail = typeof j.detail === "string" ? j.detail : JSON.stringify(j.detail);
    } catch {}
    throw new Error(detail);
  }

  /**
   * 入力されたテキストを読み上げる（ジョブを送り、完成したら履歴に加えて再生する）。
   * 同時に実行できるのは1件だけで、実行中に呼ばれても何もしない。
   * @returns {Promise<void>}
   */
  async function generate() {
    if (job) return;
    if (!selected("speaker")) {
      showError("話者が登録されていません。「登録・編集」から声を登録してください。");
      return;
    }
    const text = $("text").value.trim();
    if (!text) {
      showError("読み上げるテキストを入力してください。");
      $("text").focus();
      return;
    }
    if (text.length > config.max_chars) {
      showError(`テキストは ${config.max_chars} 文字までです。`);
      return;
    }
    showError("");
    const player = $("player");
    player.src = SILENT_WAV;
    player.play().catch(() => {});

    const body = {
      text,
      speaker: selected("speaker"),
      model: selected("model"),
      speed: parseFloat($("speed").value),
      expression: $("expression").value,
      caption: $("caption") ? $("caption").value.trim() : "",
    };
    const seedEl = $("seed");
    if (seedEl && seedEl.value.trim() !== "") body.seed = parseInt(seedEl.value, 10);

    setButton("送信中…", true);
    try {
      const created = await apiJson(
        await fetch("/api/jobs", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        })
      );
      job = { id: created.id, body, text, started: performance.now() };
      watchJob(job.id);
      let st = created;
      while (true) {
        if (st.state === "done") break;
        if (st.state === "error") throw new Error(`生成に失敗しました: ${st.message}`);
        if (st.state === "gone") throw new Error(st.message || "ジョブが見つかりません（期限切れ）");
        if (st.state === "canceled") {
          if (st.message) showError(st.message);
          return;
        }
        setButton(describe(st), true);
        st = await waitJob();
      }
      if (!st.history) throw new Error("音声の保存に失敗しました");
      const item = toItem(st.history);
      history.unshift(item);
      play(item);
      renderHistory();
    } catch (err) {
      showError(err.message || String(err));
      // 選んでいた話者が、別の端末から削除されていたのかもしれない。一覧を読み直す。
      if (String(err.message).includes("話者")) reloadSpeakers().catch(() => {});
    } finally {
      job = null;
      setButton("読み上げる", false);
      watchJob(null);
    }
  }

  /** 実行中のジョブを取り消すようサーバーに頼む（結果は waitJob() 経由で届く）。 */
  async function cancelJob() {
    if (!job) return;
    const cancel = $("cancel");
    if (cancel) cancel.disabled = true;
    await fetch(`/api/jobs/${job.id}/cancel`, { method: "POST" }).catch(() => {});
    if (cancel) cancel.disabled = false;
  }

  // ページを離れたらジョブを取り消し、次に待っている人に順番を譲る。
  window.addEventListener("pagehide", () => {
    if (job) navigator.sendBeacon(`/api/jobs/${job.id}/cancel`);
  });

  // ---- 再生（<audio id="player"> を1つだけ使い、履歴や詳細画面のボタンはその状態を映す）

  const ICON_PLAY =
    '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path d="M8 5v14l11-7z" fill="currentColor"/></svg>';
  const ICON_PAUSE =
    '<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true"><path d="M7 5h3.5v14H7zM13.5 5H17v14h-3.5z" fill="currentColor"/></svg>';
  const ICON_STOP =
    '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><rect x="6" y="6" width="12" height="12" rx="1.5" fill="currentColor"/></svg>';
  const SPEED_LABELS = { 0.8: "ゆっくり", 0.9: "やや遅め", 1: "標準", 1.1: "やや速め", 1.25: "速め" };
  const EXPRESSION_LABELS = { weak: "弱（参照音声寄り）", normal: "標準", strong: "強（絵文字が効きやすい）" };
  /** @type {HistoryItem|null} プレイヤーに読み込んでいる履歴。 */
  let currentItem = null;
  /** @type {HistoryItem|null} モバイル版の「再生中」パネルに表示している履歴。 */
  let nowItem = null;

  /**
   * その履歴を今まさに再生しているか。
   * @param {HistoryItem|null} item 履歴。
   * @returns {boolean}
   */
  function isPlaying(item) {
    const player = $("player");
    return (
      item != null &&
      currentItem === item &&
      player.src === item.url &&
      !player.paused &&
      !player.ended
    );
  }

  /**
   * 履歴を最初から再生する。モバイル版では「再生中」パネルも更新する。
   * @param {HistoryItem} item 再生する履歴。
   */
  function play(item) {
    const player = $("player");
    currentItem = item;
    player.src = item.url;
    player.play().catch(() => {});
    const now = $("nowPlaying");
    if (now) {
      nowItem = item;
      now.hidden = false;
      const wait = item.wait > 1 ? ` ・ 待ち ${item.wait.toFixed(0)}秒` : "";
      now.querySelector(".np-meta").textContent =
        `${item.speaker} ・ ${item.duration.toFixed(1)}秒 ・ 生成 ${item.elapsed.toFixed(1)}秒${wait}`;
      now.querySelector(".np-text").textContent = item.text;
    }
  }

  /** 再生を止めて先頭に戻す。 */
  function stop() {
    const player = $("player");
    player.pause();
    player.currentTime = 0;
  }

  /**
   * 再生中なら止め、そうでなければ再生する。
   * @param {HistoryItem} item 履歴。
   */
  function togglePlay(item) {
    if (isPlaying(item)) stop();
    else play(item);
  }

  /**
   * 再生ボタンのアイコンとラベルを、再生中かどうかに合わせる。
   * @param {HTMLElement} btn 再生ボタン。
   * @param {boolean} playing 再生中なら true（停止アイコンにする）。
   * @param {boolean} withText アイコンの横に「再生」「停止」の文字も出すか。
   */
  function setPlayButton(btn, playing, withText) {
    btn.innerHTML =
      (playing ? ICON_STOP : ICON_PLAY) + (withText ? `<span>${playing ? "停止" : "再生"}</span>` : "");
    btn.setAttribute("aria-label", playing ? "停止" : "再生");
    btn.dataset.playing = playing ? "1" : "";
  }

  /**
   * その履歴がプレイヤーに読み込まれているか（一時停止中も含む）。
   * @param {HistoryItem|null} item 履歴。
   * @returns {boolean}
   */
  function isLoaded(item) {
    return item != null && currentItem === item && $("player").src === item.url;
  }

  /**
   * 履歴の音声の長さ（秒）。読み込み済みならプレイヤーが知っている正確な値を使う。
   * @param {HistoryItem|null} item 履歴。
   * @returns {number}
   */
  function itemDuration(item) {
    const player = $("player");
    if (isLoaded(item) && isFinite(player.duration) && player.duration > 0) return player.duration;
    return item?.duration || 0;
  }

  /**
   * バイト数を「1.2MB」「340KB」の形にする。
   * @param {number} bytes バイト数。
   * @returns {string}
   */
  function fmtSize(bytes) {
    if (!bytes) return "-";
    return bytes >= 1048576 ? `${(bytes / 1048576).toFixed(1)}MB` : `${Math.round(bytes / 1024)}KB`;
  }

  /**
   * 秒数を「分:秒」（例: 1:05）の形にする。
   * @param {number} sec 秒数。
   * @returns {string}
   */
  function fmtTime(sec) {
    const s = Math.max(0, Math.floor(sec || 0));
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
  }

  /** 詳細画面のプレイヤー（ボタン・時間・シークバー）を、実際の再生状態に合わせる。 */
  function syncDetailPlayer() {
    if (!detail?.item) return;
    const item = detail.item;
    const player = $("player");
    const playing = isPlaying(item);
    detail.btn.innerHTML = playing ? ICON_PAUSE : ICON_PLAY;
    detail.btn.setAttribute("aria-label", playing ? "一時停止" : "再生");
    detail.btn.dataset.playing = playing ? "1" : "";
    const total = itemDuration(item);
    const pos = isLoaded(item) ? (player.ended ? total : player.currentTime) : detail.pending;
    detail.dur.textContent = fmtTime(total);
    if (!detail.dragging) {
      detail.time.textContent = fmtTime(pos);
      detail.seek.value = total > 0 ? Math.round((pos / total) * 1000) : 0;
    }
    detail.seek.style.setProperty("--fill", `${detail.seek.value / 10}%`);
  }

  /** 履歴の各行の再生ボタンと「再生中の行」の印を、実際の再生状態に合わせる。 */
  function updatePlayStates() {
    document.querySelectorAll("#history .hist").forEach((li) => {
      const item = history[Number(li.dataset.index)];
      const btn = li.querySelector(".hist-play"); // 選択モード中の行には再生ボタンがない
      if (btn) setPlayButton(btn, isPlaying(item), false);
      li.dataset.current = currentItem === item ? "1" : "";
    });
  }

  /**
   * 「保存」でダウンロードするときのファイル名（話者名_日付_時刻.mp3）。
   * @param {HistoryItem} item 履歴。
   * @returns {string}
   */
  function fileName(item) {
    const t = item.time;
    const pad = (n) => String(n).padStart(2, "0");
    return `${item.speaker}_${t.getFullYear()}${pad(t.getMonth() + 1)}${pad(t.getDate())}_${pad(
      t.getHours()
    )}${pad(t.getMinutes())}${pad(t.getSeconds())}.mp3`;
  }

  /**
   * 履歴のテキストをテキスト欄に戻す（「再編集」）。
   * @param {HistoryItem} item 履歴。
   */
  function editText(item) {
    $("text").value = item.text;
    updateCount();
    store.set("text", item.text);
    if (document.body.classList.contains("mobile")) {
      $("text").scrollIntoView({ behavior: "smooth", block: "center" });
    } else {
      $("text").focus();
    }
  }

  /**
   * 履歴を作ったときの設定（話者・モデル・速さ・表現の強さ・話し方の指示・シード）を画面に戻す。
   * @param {HistoryItem} item 履歴。
   */
  function applySettings(item) {
    const b = item.body;
    const pick = (name, value) => {
      const input = document.querySelector(`input[name="${name}"][value="${CSS.escape(value)}"]`);
      if (input && !input.checked) {
        input.checked = true;
        input.dispatchEvent(new Event("change", { bubbles: true }));
      }
    };
    pick("speaker", b.speaker);
    pick("model", b.model);
    for (const [id, value] of [["speed", String(b.speed)], ["expression", b.expression]]) {
      const sel = $(id);
      const match = [...sel.options].find(
        (o) => o.value === value || (!isNaN(parseFloat(value)) && parseFloat(o.value) === parseFloat(value))
      );
      if (match) {
        sel.value = match.value;
        sel.dispatchEvent(new Event("change"));
      }
    }
    document.dispatchEvent(new Event("irodori:ready")); // モバイル版の切り替えボタンの表示を合わせ直す
    const captionEl = $("caption");
    if (captionEl) {
      captionEl.value = b.caption || "";
      captionEl.dispatchEvent(new Event("input", { bubbles: true }));
    }
    const seedEl = $("seed");
    if (seedEl) {
      seedEl.value = item.seed;
      seedEl.dispatchEvent(new Event("input", { bubbles: true }));
    }
  }

  // ---- お気に入り
  const ICON_STAR =
    '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path d="M12 3.2l2.7 5.6 6.1.8-4.5 4.2 1.1 6.1L12 17l-5.4 2.9 1.1-6.1-4.5-4.2 6.1-.8z" fill="var(--star-fill, none)" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/></svg>';
  /** @type {"all"|"fav"} 履歴の絞り込み（すべて / お気に入りだけ）。端末ごとに覚えておく。 */
  let histFilter = store.get("histFilter", "all") === "fav" ? "fav" : "all";

  /**
   * お気に入りボタン（☆）の表示を履歴の状態に合わせる。
   * @param {HTMLElement} btn お気に入りボタン。
   * @param {HistoryItem} item 履歴。
   */
  function setStarButton(btn, item) {
    const label = item.favorite ? "お気に入りから外す" : "お気に入りに追加";
    btn.innerHTML = ICON_STAR;
    btn.dataset.on = item.favorite ? "1" : "";
    btn.setAttribute("aria-pressed", item.favorite ? "true" : "false");
    btn.setAttribute("aria-label", label);
    btn.title = label;
  }

  /**
   * お気に入りを付け外しする。画面はすぐに変え、サーバーが断ったら元に戻す。
   * @param {HistoryItem} item 履歴。
   * @returns {Promise<void>}
   */
  async function toggleFavorite(item) {
    const want = !item.favorite;
    const show = () => {
      renderHistory();
      if (detail?.item === item) setStarButton(detail.fav, item);
    };
    item.favorite = want; // 先に画面へ反映する。サーバーが断ったら下で元に戻す
    show();
    try {
      const res = await fetch(`/api/history/${item.id}/favorite`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ favorite: want }),
      });
      if (res.status === 404) {
        forget(item);
        showError("この履歴はサーバーから削除されていました。");
        return;
      }
      await apiJson(res);
    } catch (err) {
      item.favorite = !want;
      show();
      showError(`お気に入りを変更できませんでした: ${err.message || err}`);
    }
  }

  /** 履歴の絞り込みボタン（すべて / お気に入り と件数）を描き直す。 */
  function renderHistoryFilter() {
    const box = $("histFilter");
    if (!box) return;
    const favCount = history.filter((h) => h.favorite).length;
    box.innerHTML = "";
    for (const [value, label, count] of [
      ["all", "すべて", history.length],
      ["fav", "お気に入り", favCount],
    ]) {
      const b = el("button", "hist-filter-btn");
      b.type = "button";
      b.setAttribute("aria-pressed", histFilter === value ? "true" : "false");
      b.append(document.createTextNode(label), el("span", "hist-filter-count", String(count)));
      b.onclick = () => {
        if (histFilter === value) return;
        histFilter = value;
        store.set("histFilter", value);
        renderHistory();
      };
      box.append(b);
    }
  }

  // ---- 複数選択（デスクトップ版: 「選択」ボタン、モバイル版: 行の長押し）

  /**
   * 複数選択の状態。
   * @type {{on: boolean, ids: Set<string>}}
   */
  const sel = { on: false, ids: new Set() };
  /**
   * モバイル版のページかどうか。
   * @returns {boolean}
   */
  const isMobile = () => document.body.classList.contains("mobile");
  /** 長押しとみなすまでの時間（ms）。 */
  const LONG_PRESS_MS = 450;
  // 長押しで選択モードに入ると、指を置いたまま一覧が描き直される。そのため指を離したときの
  // click が新しい行に当たってしまうので、1回だけ無視する。次に触れたときにフラグは消える。
  let swallowClick = false;
  document.addEventListener("pointerdown", () => (swallowClick = false), true);

  /**
   * 今の絞り込みで表示されている履歴。
   * @returns {HistoryItem[]}
   */
  function visibleHistory() {
    return history.filter((h) => histFilter === "all" || h.favorite);
  }

  /**
   * 履歴を描き直しつつ、1つの行を画面上の同じ位置に保つ。
   *
   * 選択モードに入る・出ると、各行の高さが変わり、一覧の上の選択バーも出たり消えたりするので、
   * それより下にあるものがすべて動いてしまう。そこで、指定した行（長押しした行。指の下に
   * 残す）か、指定がなければ画面の真ん中に近い行を基準にスクロール位置を補正する。
   * @param {HistoryItem|null} [item=null] 位置を保つ行の履歴。
   */
  function renderKeeping(item = null) {
    const list = $("history");
    const rowOf = (index) => list.querySelector(`li[data-index="${index}"]`);
    let index = item ? history.indexOf(item) : -1;
    if (index < 0) {
      // 行の指定がない: 画面の真ん中に一番近い行（ユーザーが見ている行）を使う。
      const mid = innerHeight / 2;
      let best = Infinity;
      for (const li of list.querySelectorAll("li[data-index]")) {
        const r = li.getBoundingClientRect();
        const d = Math.abs((r.top + r.bottom) / 2 - mid);
        if (d < best) [best, index] = [d, Number(li.dataset.index)];
      }
    }
    const scroller = scrollerOf(list);
    const before = index >= 0 ? rowOf(index)?.getBoundingClientRect().top : undefined;
    renderHistory();
    // 一覧の下に足した余白（下の処理）は、選択モードの間だけ必要。
    if (!sel.on) list.style.paddingBottom = "";
    if (before === undefined) return;
    const after = rowOf(index)?.getBoundingClientRect().top;
    if (after === undefined || Math.abs(after - before) <= 1) return;
    // 選択モードでは行が低くなるので、ページの下端近くではブラウザがすでに全体を引き上げていて、
    // それ以上下へスクロールできない。足りない分の余白を一覧の下に足す。
    const target = scroller.scrollTop + (after - before);
    const room = target - (scroller.scrollHeight - scroller.clientHeight);
    if (room > 0 && sel.on) {
      list.style.paddingBottom = `${(parseFloat(list.style.paddingBottom) || 0) + Math.ceil(room)}px`;
    }
    scroller.scrollTop = target;
  }

  /**
   * 実際にスクロールしている要素を探す（モバイル版ではページ全体ではなく <body>）。
   * @param {HTMLElement} node 基準の要素。
   * @returns {Element} スクロールしている祖先要素。
   */
  function scrollerOf(node) {
    for (let e = node.parentElement; e && e !== document.documentElement; e = e.parentElement) {
      if (/(auto|scroll)/.test(getComputedStyle(e).overflowY) && e.scrollHeight > e.clientHeight) return e;
    }
    return document.scrollingElement || document.documentElement;
  }

  /**
   * 選択モードに入る。
   * @param {HistoryItem|null} [item=null] 最初から選んでおく履歴（長押しした行）。
   */
  function startSelect(item = null) {
    sel.on = true;
    sel.ids.clear();
    if (item) sel.ids.add(item.id);
    renderKeeping(item);
  }

  /** 選択モードをやめる（選択はすべて外れる）。 */
  function endSelect() {
    if (!sel.on) return;
    sel.on = false;
    sel.ids.clear();
    renderKeeping();
  }

  /**
   * 履歴の選択を付け外しする。
   * @param {HistoryItem} item 履歴。
   */
  function toggleSelected(item) {
    if (sel.ids.has(item.id)) sel.ids.delete(item.id);
    else sel.ids.add(item.id);
    // スマホでは写真アプリのように、最後の選択を外すと選択モードも終わる。
    if (isMobile() && sel.ids.size === 0) {
      sel.on = false;
      renderKeeping(item);
      return;
    }
    renderHistory();
  }

  /** 一覧の上の選択バー（件数・すべて選択・削除）を作り、表示を今の選択に合わせる。 */
  function renderSelectBar() {
    const wrap = $("historyWrap");
    if (!wrap) return;
    let bar = $("histSelectBar");
    if (!bar) {
      bar = el("div", "hist-selbar");
      bar.id = "histSelectBar";
      bar.setAttribute("role", "toolbar");
      bar.setAttribute("aria-label", "選択した履歴の操作");
      bar.innerHTML = `
        <button type="button" class="hist-sel-close" aria-label="選択をやめる" title="選択をやめる">
          <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>
        </button>
        <span class="hist-sel-count" aria-live="polite"></span>
        <button type="button" class="ghost hist-sel-all"></button>
        <button type="button" class="hist-del hist-sel-del">削除</button>`;
      $("history").before(bar);
      bar.querySelector(".hist-sel-close").onclick = endSelect;
      bar.querySelector(".hist-sel-all").onclick = () => {
        const shown = visibleHistory();
        const all = shown.length > 0 && shown.every((h) => sel.ids.has(h.id));
        if (all) shown.forEach((h) => sel.ids.delete(h.id));
        else shown.forEach((h) => sel.ids.add(h.id));
        if (isMobile() && sel.ids.size === 0) sel.on = false;
        renderKeeping();
      };
      bar.querySelector(".hist-sel-del").onclick = confirmDeleteSelected;
    }
    bar.hidden = !sel.on;
    wrap.classList.toggle("selecting", sel.on);
    const startBtn = $("histSelect");
    if (startBtn) startBtn.hidden = sel.on;
    if (!sel.on) return;
    const shown = visibleHistory();
    const all = shown.length > 0 && shown.every((h) => sel.ids.has(h.id));
    bar.querySelector(".hist-sel-count").textContent =
      sel.ids.size ? `${sel.ids.size}件を選択中` : "削除する履歴を選んでください";
    bar.querySelector(".hist-sel-all").textContent = all ? "選択を解除" : "すべて選択";
    bar.querySelector(".hist-sel-all").disabled = shown.length === 0;
    bar.querySelector(".hist-sel-del").disabled = sel.ids.size === 0;
  }

  /**
   * 選んだ履歴を、確認してから削除する。お気に入りが含まれるときは、
   * 「お気に入りも含めて削除」と「お気に入り以外だけ削除」を選べるようにする。
   * @returns {Promise<void>}
   */
  async function confirmDeleteSelected() {
    const items = history.filter((h) => sel.ids.has(h.id));
    if (!items.length) return;
    let targets = items;
    const favs = items.filter((h) => h.favorite).length;
    if (favs === 0) {
      const ok = await confirmDialog({
        title: `${items.length}件の履歴を削除しますか？`,
        message: "音声ファイルもサーバーから削除され、元に戻せません。",
        okLabel: `${items.length}件を削除`,
        danger: true,
      });
      if (!ok) return;
    } else {
      const rest = items.length - favs;
      const allFav = rest === 0;
      const answer = await confirmDialog({
        title: "お気に入りの履歴が含まれています",
        message: allFav
          ? `選択した${items.length}件はすべてお気に入りです。お気に入りごと削除しますか？音声ファイルもサーバーから削除され、元に戻せません。`
          : `選択した${items.length}件のうち${favs}件はお気に入りです。お気に入りも削除しますか？削除した音声は元に戻せません。`,
        okLabel: allFav ? `${items.length}件を削除` : `お気に入りも含めて${items.length}件を削除`,
        altLabel: allFav ? "" : `お気に入り以外の${rest}件だけ削除`,
        danger: true,
      });
      if (!answer) return;
      if (answer === "alt") targets = items.filter((h) => !h.favorite);
    }
    try {
      const res = await fetch("/api/history/delete", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ids: targets.map((h) => h.id) }),
      });
      await apiJson(res);
      sel.on = false;
      sel.ids.clear();
      forgetMany(targets); // サーバー側ですでに消えていたものも画面から外す
    } catch (err) {
      showError(`削除できませんでした: ${err.message || err}`);
    }
  }

  /**
   * 行を長押ししたら選択モードに入るようにする（スマホ用）。指が動いたらスクロールとみなして取りやめる。
   * @param {HTMLElement} li 履歴の行。
   * @param {HistoryItem} item その行の履歴。
   */
  function addLongPress(li, item) {
    let timer = null;
    let start = null;
    const cancel = () => {
      clearTimeout(timer);
      timer = null;
    };
    li.addEventListener("pointerdown", (e) => {
      if (sel.on || e.button !== 0 || e.target.closest(".hist-actions, .hist-play")) return;
      start = { x: e.clientX, y: e.clientY };
      timer = setTimeout(() => {
        timer = null;
        swallowClick = true;
        navigator.vibrate?.(25);
        startSelect(item);
      }, LONG_PRESS_MS);
    });
    li.addEventListener("pointermove", (e) => {
      if (timer && start && Math.hypot(e.clientX - start.x, e.clientY - start.y) > 10) cancel();
    });
    for (const type of ["pointerup", "pointercancel", "pointerleave"]) li.addEventListener(type, cancel);
    li.addEventListener("contextmenu", (e) => e.preventDefault()); // 長押しでコピー・共有メニューを出さない
  }

  /** デスクトップ版の履歴の見出しに「選択」ボタンを付ける（1回だけ）。 */
  function addSelectButton() {
    if (isMobile() || $("histSelect")) return;
    const filter = $("histFilter");
    if (!filter) return;
    const tools = el("div", "hist-tools");
    filter.replaceWith(tools);
    const b = el("button", "ghost hist-select-btn", "選択");
    b.type = "button";
    b.id = "histSelect";
    b.title = "複数の履歴を選んで削除";
    b.onclick = () => startSelect();
    tools.append(filter, b);
  }

  // Esc キーで選択モードをやめる（ダイアログが開いているときはダイアログを閉じる方を優先）。
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && sel.on && !document.querySelector("dialog[open]")) endSelect();
  });

  /**
   * 履歴の一覧を描き直す。選択モードの間は、行の操作ボタンの代わりにチェックを表示する。
   * 行のクリック（Enter / Space キーも同じ）は、通常は詳細画面を開き、選択モードでは選択を切り替える。
   */
  function renderHistory() {
    const list = $("history");
    const wrap = $("historyWrap");
    if (wrap) wrap.hidden = history.length === 0;
    renderHistoryFilter();
    addSelectButton();
    // 削除された・絞り込みで隠れた履歴は、選択から外す。
    const shownIds = new Set(visibleHistory().map((h) => h.id));
    for (const id of [...sel.ids]) if (!shownIds.has(id)) sel.ids.delete(id);
    if (history.length === 0) sel.on = false;
    renderSelectBar();
    list.innerHTML = "";
    if (histFilter === "fav" && history.length > 0 && !history.some((h) => h.favorite)) {
      list.append(
        el("li", "hist-empty", "お気に入りはまだありません。履歴の ☆ を押すと、ここにまとめて表示されます。")
      );
    }
    history.forEach((item, index) => {
      if (histFilter === "fav" && !item.favorite) return;
      const li = el("li", "hist");
      li.dataset.index = index;
      li.tabIndex = 0;
      li.setAttribute("role", "button");
      const picked = sel.ids.has(item.id);
      li.dataset.selected = picked ? "1" : "";
      if (sel.on) {
        li.setAttribute("role", "checkbox");
        li.setAttribute("aria-checked", picked ? "true" : "false");
        li.setAttribute("aria-label", item.text.slice(0, 30));
      } else {
        li.setAttribute("aria-label", `履歴の詳細: ${item.text.slice(0, 30)}`);
      }
      const activate = () => (sel.on ? toggleSelected(item) : openDetail(item));
      li.addEventListener("click", () => {
        if (swallowClick) {
          swallowClick = false;
          return;
        }
        activate();
      });
      li.addEventListener("keydown", (e) => {
        if ((e.key === "Enter" || e.key === " ") && e.target === li) {
          e.preventDefault();
          activate();
        }
      });
      if (isMobile()) addLongPress(li, item);
      if (sel.on) {
        const check = el("span", "hist-check");
        check.setAttribute("aria-hidden", "true");
        check.innerHTML =
          '<span class="hist-check-box"><svg viewBox="0 0 24 24" width="14" height="14"><path d="M5 12.5l4.5 4.5L19 7.5" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"/></svg></span>';
        const info = el("div", "hist-info");
        if (item.favorite) {
          const badge = el("span", "hist-fav-badge");
          badge.innerHTML = ICON_STAR;
          badge.append(document.createTextNode("お気に入り"));
          info.append(badge);
          li.dataset.favorite = "1";
          li.setAttribute("aria-label", `お気に入り: ${item.text.slice(0, 30)}`);
        }
        info.append(
          el("div", "hist-text", item.text),
          el(
            "div",
            "hist-meta",
            `${item.speaker} ・ ${item.model} ・ ${item.duration.toFixed(1)}秒 ・ seed\u00a0${item.seed}`
          )
        );
        li.append(check, info);
        list.append(li);
        return;
      }
      const playBtn = el("button", "hist-play");
      playBtn.type = "button";
      playBtn.onclick = (e) => {
        e.stopPropagation();
        togglePlay(item);
      };
      const info = el("div", "hist-info");
      info.append(
        el("div", "hist-text", item.text),
        el(
          "div",
          "hist-meta",
          `${item.speaker} ・ ${item.model} ・ ${item.duration.toFixed(1)}秒 ・ seed\u00a0${item.seed}`
        )
      );
      const dl = el("a", "hist-dl", "保存");
      dl.href = item.url;
      dl.download = fileName(item);
      dl.onclick = (e) => e.stopPropagation();
      const reuse = el("button", "hist-reuse", "再編集");
      reuse.type = "button";
      reuse.onclick = (e) => {
        e.stopPropagation();
        editText(item);
      };
      const del = el("button", "hist-del", "削除");
      del.type = "button";
      del.onclick = (e) => {
        e.stopPropagation();
        confirmDelete(item);
      };
      const fav = el("button", "hist-fav");
      fav.type = "button";
      setStarButton(fav, item);
      fav.onclick = (e) => {
        e.stopPropagation();
        toggleFavorite(item);
      };
      const actions = el("div", "hist-actions");
      actions.append(fav, reuse, dl, del);
      li.append(playBtn, info, actions);
      list.append(li);
    });
    updatePlayStates();
  }

  // ---- 保存された履歴（サーバー側に端末ごとに保存）

  /**
   * サーバーの履歴メタデータを、画面で使う形に変える。
   * @param {object} meta /api/history などが返す履歴メタデータ。
   * @returns {HistoryItem}
   */
  function toItem(meta) {
    return {
      id: meta.id,
      url: new URL(`/api/history/${meta.id}/audio`, location.href).href,
      text: meta.text,
      speaker: config.speakers.find((s) => s.id === meta.speaker)?.name ?? meta.speaker,
      model: modelLabel(meta.model),
      body: {
        speaker: meta.speaker,
        model: meta.model,
        speed: meta.speed,
        expression: meta.expression,
        caption: meta.caption || "",
      },
      size: meta.size,
      chars: meta.chars,
      seed: meta.seed,
      favorite: !!meta.favorite,
      duration: meta.duration,
      elapsed: meta.elapsed,
      wait: meta.wait,
      time: new Date(meta.created * 1000),
    };
  }

  /**
   * この端末の履歴をサーバーから読み直して描き直す。
   * @returns {Promise<void>}
   */
  async function loadHistory() {
    try {
      const res = await apiJson(await fetch("/api/history", { cache: "no-store" }));
      history.length = 0;
      history.push(...res.items.map(toItem));
      if (nowItem && !history.some((h) => h.id === nowItem.id)) forget(nowItem);
      renderHistory();
    } catch (err) {
      showError(`履歴を読み込めませんでした: ${err.message || err}`);
    }
  }

  /**
   * 履歴を画面から外す（削除したあとや、サーバー上のファイルが消えていたとき）。
   * 再生中・表示中なら、プレイヤーや詳細画面も片付ける。
   * @param {HistoryItem} item 履歴。
   */
  function forget(item) {
    const i = history.findIndex((h) => h.id === item.id);
    if (i >= 0) history.splice(i, 1);
    if (currentItem && currentItem.id === item.id) {
      const player = $("player");
      player.pause();
      player.removeAttribute("src");
      player.load();
      currentItem = null;
    }
    if (nowItem && nowItem.id === item.id) {
      nowItem = null;
      const now = $("nowPlaying");
      if (now) now.hidden = true;
    }
    if (detail?.item && detail.item.id === item.id) detail.dlg.close();
    renderHistory();
  }

  /**
   * 複数の履歴をまとめて画面から外す（描き直しは最後に1回だけ）。
   * @param {HistoryItem[]} items 履歴。
   */
  function forgetMany(items) {
    const ids = new Set(items.map((h) => h.id));
    for (const item of history.filter((h) => ids.has(h.id))) {
      if (currentItem?.id === item.id || nowItem?.id === item.id || detail?.item?.id === item.id) forget(item);
    }
    for (let i = history.length - 1; i >= 0; i--) if (ids.has(history[i].id)) history.splice(i, 1);
    renderHistory();
  }

  /**
   * 履歴をサーバーから削除し、画面からも外す。
   * @param {HistoryItem} item 履歴。
   * @returns {Promise<void>}
   */
  async function deleteItem(item) {
    try {
      const res = await fetch(`/api/history/${item.id}`, { method: "DELETE" });
      await apiJson(res);
      forget(item);
    } catch (err) {
      showError(`削除できませんでした: ${err.message || err}`);
    }
  }

  // アプリ内の確認ダイアログ。window.confirm はページを止めてしまい、見た目もなじまないので使わない。
  /** @type {HTMLDialogElement|null} 確認ダイアログ（最初に使うときに作る）。 */
  let confirmDlg = null;

  /**
   * 確認ダイアログを表示して、答えを待つ。最初のフォーカスは安全な「キャンセル」に置く。
   * @param {object} options
   * @param {string} options.title 見出し。
   * @param {string} options.message 説明文。
   * @param {string} [options.quote] 引用として表示する文（削除する履歴のテキストなど）。
   * @param {string} [options.okLabel="OK"] 実行ボタンの文字。
   * @param {boolean} [options.danger=false] true なら実行ボタンを危険な操作の色にする。
   * @param {string} [options.altLabel=""] 3つ目の選択肢の文字。空なら出さない。
   * @returns {Promise<boolean|"alt">} 実行なら true、キャンセルなら false、3つ目なら "alt"。
   */
  function confirmDialog({ title, message, quote, okLabel = "OK", danger = false, altLabel = "" }) {
    if (!confirmDlg) {
      confirmDlg = document.createElement("dialog");
      confirmDlg.className = "modal confirm";
      confirmDlg.innerHTML = `
        <form method="dialog" class="modal-panel confirm-panel">
          <h2 class="confirm-title"></h2>
          <p class="confirm-quote"></p>
          <p class="confirm-message"></p>
          <div class="confirm-actions">
            <button value="cancel" class="ghost confirm-cancel">キャンセル</button>
            <button value="alt" class="ghost confirm-alt"></button>
            <button value="ok" class="primary confirm-ok"></button>
          </div>
        </form>`;
      document.body.append(confirmDlg);
      // 暗くなった背景をタップしたら「キャンセル」とみなす。
      confirmDlg.addEventListener("click", (e) => {
        if (e.target === confirmDlg) confirmDlg.close("cancel");
      });
    }
    const dlg = confirmDlg;
    dlg.querySelector(".confirm-title").textContent = title;
    const q = dlg.querySelector(".confirm-quote");
    q.textContent = quote || "";
    q.hidden = !quote;
    dlg.querySelector(".confirm-message").textContent = message;
    const ok = dlg.querySelector(".confirm-ok");
    ok.textContent = okLabel;
    ok.classList.toggle("danger", danger);
    const alt = dlg.querySelector(".confirm-alt");
    alt.textContent = altLabel;
    alt.hidden = !altLabel;
    dlg.querySelector(".confirm-actions").classList.toggle("has-alt", !!altLabel);
    dlg.returnValue = "cancel";
    return new Promise((resolve) => {
      dlg.addEventListener(
        "close",
        () => resolve(dlg.returnValue === "ok" ? true : dlg.returnValue === "alt" && altLabel ? "alt" : false),
        { once: true }
      );
      dlg.showModal();
      dlg.querySelector(".confirm-cancel").focus(); // 安全な選択肢を最初に選んでおく
    });
  }

  /**
   * 履歴1件を、確認してから削除する（お気に入りなら、そのことも伝える）。
   * @param {HistoryItem} item 履歴。
   * @returns {Promise<void>}
   */
  async function confirmDelete(item) {
    const quote = item.text.length > 60 ? item.text.slice(0, 60) + "…" : item.text;
    const ok = await confirmDialog({
      title: item.favorite ? "お気に入りの履歴を削除しますか？" : "この履歴を削除しますか？",
      quote,
      message: item.favorite
        ? "お気に入りに登録されています。音声ファイルもサーバーから削除され、元に戻せません。"
        : "音声ファイルもサーバーから削除され、元に戻せません。",
      okLabel: "削除する",
      danger: true,
    });
    if (ok) deleteItem(item);
  }

  /**
   * 再生できなかったとき、音声ファイルがサーバーから消えていないか調べる。消えていれば
   * （サーバー上で手で削除された場合など）履歴から外す。
   * @returns {Promise<void>}
   */
  async function checkMissing() {
    const player = $("player");
    const item = currentItem;
    if (!item || !player.error || player.src !== item.url) return;
    const res = await fetch(item.url, { method: "HEAD", cache: "no-store" }).catch(() => null);
    if (res && res.status === 404) {
      forget(item);
      showError("音声ファイルがサーバーから削除されていたため、履歴から外しました。");
    }
  }

  // ---- 履歴の詳細画面

  /**
   * 詳細画面の要素と状態（最初に開くときに buildDetail() で作る）。
   * @type {ReturnType<typeof buildDetail>|null}
   */
  let detail = null;

  /**
   * 詳細画面（ダイアログ）を作る。
   * @returns {{dlg: HTMLDialogElement, item: HistoryItem|null, text: HTMLElement, grid: HTMLElement,
   *   btn: HTMLButtonElement, seek: HTMLInputElement, time: HTMLElement, dur: HTMLElement,
   *   pending: number, dragging: boolean, dl: HTMLAnchorElement, fav: HTMLButtonElement,
   *   del?: HTMLButtonElement}}
   */
  function buildDetail() {
    const dlg = document.createElement("dialog");
    dlg.className = "modal";
    dlg.setAttribute("aria-label", "履歴の詳細");
    dlg.innerHTML = `
      <div class="modal-panel">
        <div class="modal-grabber"></div>
        <header class="modal-head">
          <h2 class="detail-title">履歴の詳細</h2>
          <button type="button" class="hist-fav detail-fav"></button>
          <button type="button" class="ghost" data-close>閉じる</button>
        </header>
        <div class="modal-body">
          <p class="detail-text"></p>
          <dl class="detail-grid"></dl>
        </div>
        <div class="mp" role="group" aria-label="プレイヤー">
          <button type="button" class="mp-btn" aria-label="再生"></button>
          <span class="mp-time">0:00</span>
          <input type="range" class="mp-seek" min="0" max="1000" step="1" value="0" aria-label="再生位置">
          <span class="mp-dur">0:00</span>
        </div>
        <footer class="detail-actions">
          <a class="ghost detail-dl">保存</a>
          <button type="button" class="ghost detail-edit">テキストを再編集</button>
          <button type="button" class="ghost detail-apply">この設定を反映</button>
          <button type="button" class="ghost detail-del">削除</button>
        </footer>
      </div>`;
    document.body.append(dlg);
    const d = {
      dlg,
      item: null,
      text: dlg.querySelector(".detail-text"),
      grid: dlg.querySelector(".detail-grid"),
      btn: dlg.querySelector(".mp-btn"),
      seek: dlg.querySelector(".mp-seek"),
      time: dlg.querySelector(".mp-time"),
      dur: dlg.querySelector(".mp-dur"),
      pending: 0, // プレイヤーに読み込む前に選んだ再生位置（秒）
      dragging: false, // シークバーをドラッグ中か
      dl: dlg.querySelector(".detail-dl"),
      fav: dlg.querySelector(".detail-fav"),
    };
    d.fav.onclick = () => d.item && toggleFavorite(d.item);
    // 詳細画面のプレイヤーは自分の音声を持たず、#player を操作してその状態を映すだけ。
    // そのため、常に実際に再生しているものと表示が一致する。
    d.btn.onclick = () => {
      const item = d.item;
      if (!item) return;
      const player = $("player");
      if (isPlaying(item)) {
        player.pause();
      } else if (isLoaded(item)) {
        if (player.ended) player.currentTime = 0;
        player.play().catch(() => {});
      } else {
        const start = d.pending;
        play(item);
        if (start > 0) {
          player.addEventListener("loadedmetadata", () => (player.currentTime = start), { once: true });
        }
      }
    };
    d.seek.addEventListener("input", () => {
      d.dragging = true;
      const t = (d.seek.value / 1000) * itemDuration(d.item);
      d.time.textContent = fmtTime(t);
    });
    d.seek.addEventListener("change", () => {
      d.dragging = false;
      const t = (d.seek.value / 1000) * itemDuration(d.item);
      if (isLoaded(d.item)) $("player").currentTime = t;
      else d.pending = t;
      syncDetailPlayer();
    });
    dlg.querySelector(".detail-edit").onclick = () => {
      const item = d.item;
      dlg.close();
      editText(item);
    };
    dlg.querySelector(".detail-apply").onclick = () => {
      applySettings(d.item);
      dlg.close();
    };
    d.del = dlg.querySelector(".detail-del");
    d.del.onclick = () => d.item && confirmDelete(d.item);
    dlg.addEventListener("click", (e) => {
      if (e.target === dlg || e.target.closest("[data-close]")) dlg.close();
    });
    dlg.addEventListener("close", () => {
      document.documentElement.classList.remove("emoji-lock");
      d.item = null;
    });
    return d;
  }

  /**
   * 履歴の詳細画面を開く。
   * @param {HistoryItem} item 履歴。
   * @param {string} [title="履歴の詳細"] 見出し。
   */
  function openDetail(item, title = "履歴の詳細") {
    detail ??= buildDetail();
    detail.item = item;
    detail.dlg.querySelector(".detail-title").textContent = title;
    detail.dlg.setAttribute("aria-label", title);
    detail.text.textContent = item.text;
    const b = item.body;
    const m = config.models.find((x) => x.id === b.model);
    const rows = [
      ["話者", item.speaker],
      ["モデル", m ? `${m.label}（${m.detail}）` : b.model],
      ["話す速さ", SPEED_LABELS[b.speed] ?? `×${b.speed}`],
      ["表現の強さ", EXPRESSION_LABELS[b.expression] ?? b.expression],
      ["話し方の指示", b.caption || "なし"],
      ["シード", String(item.seed)],
      ["音声の長さ", `${item.duration.toFixed(1)}秒`],
      ["生成時間", `${item.elapsed.toFixed(1)}秒`],
      ["待ち時間", item.wait > 0.5 ? `${item.wait.toFixed(1)}秒` : "なし"],
      ["ファイル", `MP3（${fmtSize(item.size)}）`],
      ["文字数", `${item.chars}文字`],
      ["作成日時", item.time.toLocaleString("ja-JP")],
    ];
    detail.grid.innerHTML = "";
    for (const [k, v] of rows) detail.grid.append(el("dt", null, k), el("dd", null, v));
    detail.dl.href = item.url;
    detail.dl.download = fileName(item);
    setStarButton(detail.fav, item);
    detail.pending = 0;
    detail.dragging = false;
    syncDetailPlayer();
    document.documentElement.classList.add("emoji-lock");
    detail.dlg.showModal();
    detail.dlg.querySelector(".modal-panel").scrollTop = 0;
    detail.btn.focus({ preventScroll: true });
  }

  /**
   * 話者の一覧をサーバーから読み直し、変わっていれば描き直す。話者はどの端末からでも
   * 追加・名前変更・削除できるので、画面に戻ったときや管理画面で変更したあとに呼ぶ。
   * @param {string|null} [selectId=null] 読み直したあとに選んでおく話者の ID。
   * @returns {Promise<void>}
   */
  async function reloadSpeakers(selectId = null) {
    const res = await apiJson(await fetch("/api/speakers", { cache: "no-store" }));
    const changed = JSON.stringify(res.speakers) !== JSON.stringify(config.speakers);
    config.speakers = res.speakers;
    if (selectId) store.set("speaker", selectId);
    else store.set("speaker", selected("speaker") ?? store.get("speaker", ""));
    if (changed || selectId) renderSpeakers();
    if (changed) {
      for (const item of history) {
        const s = config.speakers.find((x) => x.id === item.body.speaker);
        if (s) item.speaker = s.name;
      }
      renderHistory();
    }
  }

  /**
   * speakers.js（話者の管理）に公開する関数と設定。
   * @namespace irodori
   */
  window.irodori = {
    get config() {
      return config;
    },
    reloadSpeakers,
    confirmDialog,
    apiJson,
    makeAvatar,
    pauseMain: () => $("player").pause(),
  };

  /**
   * 「話し方の指示」欄を準備する。自由入力と、タップで入る例のボタンがある。
   * 内容はテキスト欄と同じく、ページを開き直しても残す。
   */
  function initCaption() {
    const input = $("caption");
    if (!input) return;
    input.maxLength = config.max_caption_chars || 200;
    input.value = store.get("caption", "");
    const clear = $("captionClear");
    const chips = $("captionExamples");
    const sync = () => {
      store.set("caption", input.value);
      if (clear) clear.hidden = input.value.trim() === "";
      chips?.querySelectorAll("button").forEach((b) => {
        b.setAttribute("aria-pressed", b.dataset.caption === input.value.trim() ? "true" : "false");
      });
    };
    if (chips) {
      chips.innerHTML = "";
      for (const ex of config.caption_examples || []) {
        const b = el("button", "chip", ex.label);
        b.type = "button";
        b.dataset.caption = ex.caption;
        b.title = ex.caption;
        b.onclick = () => {
          // 選ばれている例をもう一度タップすると消す。
          input.value = input.value.trim() === ex.caption ? "" : ex.caption;
          sync();
        };
        chips.append(b);
      }
    }
    if (clear) clear.onclick = () => {
      input.value = "";
      sync();
    };
    input.addEventListener("input", sync);
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) generate();
      else if (e.key === "Enter" && !e.isComposing) e.preventDefault(); // 改行は入れさせない（1行のみ）
    });
    sync();
  }

  /** モバイル版のモデル選択シート（画面下から出る）を開け閉めできるようにする。 */
  function bindSheet() {
    const sheet = $("sheet");
    if (!sheet) return;
    const open = () => {
      sheet.hidden = false;
      requestAnimationFrame(() => sheet.classList.add("open"));
    };
    const close = () => {
      sheet.classList.remove("open");
      setTimeout(() => (sheet.hidden = true), 200);
    };
    $("modelBtn").onclick = open;
    sheet.addEventListener("click", (e) => {
      if (e.target === sheet || e.target.closest("[data-close]")) close();
    });
    $("models").addEventListener("change", () => setTimeout(close, 150));
  }

  /**
   * ページの初期化。設定を読み、画面を組み立て、操作を結び付け、履歴とリアルタイム更新を始める。
   * @returns {Promise<void>}
   */
  async function init() {
    try {
      config = await (await fetch("/api/config")).json();
    } catch {
      setStatus("サーバーに接続できません", "error");
      return;
    }
    renderSpeakers();
    renderModels();
    $("speed").value = store.get("speed", "1.0");
    $("expression").value = store.get("expression", "normal");
    if (!$("expression").value) $("expression").value = "normal";
    document.dispatchEvent(new Event("irodori:ready"));
    $("text").value = store.get("text", "");
    updateCount();

    $("speakers").addEventListener("change", () => store.set("speaker", selected("speaker")));
    $("models").addEventListener("change", () => {
      const m = selected("model");
      store.set("model", m);
      updateModelName();
    });
    $("speed").addEventListener("change", () => store.set("speed", $("speed").value));
    $("expression").addEventListener("change", () =>
      store.set("expression", $("expression").value)
    );
    $("text").addEventListener("input", () => {
      updateCount();
      store.set("text", $("text").value);
    });
    $("text").addEventListener("keydown", (e) => {
      if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) generate();
    });
    $("generate").addEventListener("click", generate);
    const npInfo = document.querySelector("#nowPlaying .np-info");
    if (npInfo)
      npInfo.addEventListener("click", () => nowItem && openDetail(nowItem, "詳細"));
    ["play", "playing", "pause", "ended", "emptied"].forEach((ev) =>
      $("player").addEventListener(ev, updatePlayStates)
    );
    ["play", "playing", "pause", "ended", "emptied", "timeupdate", "seeked", "loadedmetadata"].forEach(
      (ev) => $("player").addEventListener(ev, syncDetailPlayer)
    );
    $("player").addEventListener("error", checkMissing);
    const cancel = $("cancel");
    if (cancel) cancel.addEventListener("click", cancelJob);
    if (window.initEmojiPalette && config.emojis?.length) {
      window.initEmojiPalette({
        items: config.emojis,
        textarea: $("text"),
        openButton: $("emojiBtn"),
        closeOnInsert: document.body.classList.contains("mobile"),
        onChange: () => {
          updateCount();
          store.set("text", $("text").value);
        },
      });
    } else if ($("emojiBtn")) {
      $("emojiBtn").hidden = true;
    }
    const clear = $("clear");
    if (clear) {
      const clearText = () => {
        $("text").value = "";
        store.set("text", "");
        updateCount();
        $("text").focus();
      };
      if (window.bindTap) window.bindTap(clear, clearText);
      else clear.onclick = clearText;
    }
    bindSheet();
    initCaption();

    await loadHistory();
    // タブに戻ったとき（戻る・進むのキャッシュから復元されたときも）サーバーを確認し直す。
    // その間に手で削除されたファイルは一覧から消える。
    document.addEventListener("visibilitychange", () => {
      if (document.hidden) return;
      reviveEvents();
      reloadSpeakers().catch(() => {});
      if (!job) loadHistory();
    });
    window.addEventListener("pageshow", (e) => {
      if (!e.persisted) return;
      openEvents();
      loadHistory();
    });
    openEvents();
  }

  init();
})();
