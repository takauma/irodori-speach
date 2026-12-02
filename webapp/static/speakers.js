/**
 * @file 話者の管理（一覧・登録・編集・削除・並べ替え）。
 *
 * 1人の話者の「声」は、1つ以上の音声クリップでできている。クリップは音声ファイルから作るか、
 * 録音ウィザードで録音する。
 * - シンプル: 普段の話し方で、約20秒の文章を1回読み上げる。
 * - 詳細: 話し方を変えた短い文を8つ録音し、つなげて1つの声にする。
 *
 * 話者の情報は全員で共有され、ここでの変更はこのアプリを使う全員に反映される。
 * app.js が公開する `window.irodori` の関数（設定・確認ダイアログ・API 呼び出しなど）を使う。
 */

/**
 * 声のサンプル（登録・編集画面で「この声を使う」に選ばれているもの）。
 * 既存の声のままなら `existing: true` で、クリップは持たない。
 * @typedef {object} VoiceSample
 * @property {boolean} [existing] 今サーバーにある声のままなら true。
 * @property {string} [url] 既存の声の試聴用 URL。
 * @property {Clip[]} [clips] 新しい声のクリップ。
 * @property {string} [mode] 作り方（"simple" / "detail" / "files"）。
 * @property {number} seconds 合計秒数。
 * @property {string} label 表示名。
 * @property {string} [note] 補足（「音量を調整済み」など）。
 */

/**
 * 声のクリップ1つ。今録音した（または選んだファイルの）ものか、編集中の話者がすでに持っている
 * もの（`existing: true`。サーバーにそのまま残す）のどちらか。
 * @typedef {object} Clip
 * @property {Blob} [blob] アップロードする元の音声（WAV など）。
 * @property {string} url 試聴用の URL（調整後の音声の blob: URL、または既存クリップの URL）。
 * @property {number} seconds 長さ（秒）。
 * @property {boolean} [clipped] 音割れしているか。
 * @property {boolean} [existing] 既存のクリップなら true。
 * @property {string} [file] 既存のクリップのファイル名。
 * @property {string} [fileName] アップロードするときのファイル名。
 * @property {string} [label] パターン名やファイル名。
 * @property {number|null} [pattern] 詳細モードのパターン番号。
 */

/**
 * 録音ウィザードの1パターン分。
 * @typedef {object} WizardItem
 * @property {string} style 話し方（例: 「楽しそうに、明るく」）。
 * @property {string} tip 話し方のコツ。
 * @property {string[]} scripts 読み上げる文章の候補。
 * @property {number} scriptIndex 今表示している文章の番号。
 * @property {number} [pattern] 詳細モードのパターン番号（DETAIL_PATTERNS の位置）。
 * @property {Clip|null} clip 録音したクリップ。
 * @property {boolean} skipped 飛ばしたか。
 */

/**
 * 録音ウィザードの状態。
 * @typedef {object} Wizard
 * @property {"simple"|"detail"} mode 録音のしかた。
 * @property {number} index 今録音しているパターンの番号。
 * @property {boolean} used クリップを登録画面に渡したか（渡したクリップは片付けない）。
 * @property {boolean} fromSpeaker 既存の話者のパターンを録り直しているか。
 * @property {WizardItem[]} items パターンの一覧。
 * @property {number|null} gainDb 声全体の音量調整（dB）。「普段どおりに」のクリップで決まる。
 */

(() => {
  /**
   * app.js が公開しているヘルパー。
   * @returns {typeof window.irodori}
   */
  const app = () => window.irodori;

  // シンプル: 日本語の音がまんべんなく入った日常的な文章。100〜112文字
  // （自然な速さで約20〜25秒）。
  const SIMPLE_SCRIPTS = [
    "こんにちは。今日はとてもいい天気ですね。朝から空が青く澄んでいて、窓を開けると気持ちのいい風が入ってきます。せっかくなので、少し散歩をしてから駅前のカフェに寄って、ゆっくりコーヒーを飲もうと思います。",
    "昨日の夜、久しぶりに学生時代の友だちと電話で話しました。最初は近況を伝えるだけのつもりだったのに、昔の思い出話で盛り上がって、気づけば二時間もたっていました。今度の連休には、みんなで集まって食事をする予定です。",
    "朝ごはんには、焼きたてのパンと温かい野菜のスープを用意しました。香ばしい匂いが部屋いっぱいに広がって、それだけで少し幸せな気分になります。食べ終わったら洗濯物を干して、午後からは部屋の模様替えをするつもりです。",
    "新しいことを始めるのは、いくつになっても少し勇気がいるものです。うまくできるだろうかと、つい不安になってしまいます。でも、思い切って一歩踏み出してみると、想像していたよりずっと楽しくて、新しい発見もたくさんあります。",
    "週末は雨の予報なので、家でのんびり過ごすことにしました。読みかけの本を最後まで読んだり、見逃していた映画を見たりするつもりです。たまには予定を詰め込まずに、何もしない時間を楽しむのも大切ですよね。みなさんはどう過ごしますか？",
    "駅までの道を歩いていると、どこからか金木犀の甘い香りがしてきました。気がつけば日が暮れるのも早くなって、朝晩は少し肌寒く感じます。季節の変わり目は体調を崩しやすいので、みなさんもどうか気をつけて過ごしてください。",
  ];

  // 詳細: 話し方ごとに短い文（約4〜6秒）を1つ。8パターン × 約5秒 = 合計約40秒。
  const DETAIL_PATTERNS = [
    {
      style: "普段どおりに",
      tip: "いつもの話し方で、自然に読んでください",
      scripts: [
        "今日は駅前の本屋さんに行って、新しい料理の本を買ってきました。",
        "明日の天気は晴れのち曇りで、夕方から少し風が強くなるそうです。",
      ],
    },
    {
      style: "楽しそうに、明るく",
      tip: "うれしい気持ちで、声を弾ませて",
      scripts: [
        "やったあ、ついに完成したよ！みんなに早く見せたいな！",
        "わあ、すごくおいしそう！これ、本当に食べていいの？",
      ],
    },
    {
      style: "問いかけるように",
      tip: "相手に話しかけて、答えを待つように",
      scripts: [
        "ねえ、今度の週末って空いてる？一緒に映画でも見に行かない？",
        "このあたりに、おいしいパン屋さんがあるって知ってた？",
      ],
    },
    {
      style: "落ち着いて、ゆっくり",
      tip: "相手を安心させるように、ゆっくりと",
      scripts: [
        "大丈夫、焦らなくていいよ。ひとつずつ、ゆっくり進めていこう。",
        "目を閉じて、深く息を吸って、ゆっくりと吐いてください。",
      ],
    },
    {
      style: "驚いたように",
      tip: "思いがけないことを聞いたように",
      scripts: [
        "えっ、本当に？そんなことってあるんだ、全然知らなかった！",
        "うそでしょ、もうこんな時間？全然気づかなかった！",
      ],
    },
    {
      style: "ささやき声で",
      tip: "息を多めに混ぜて、小さな声で。マイクに少し近づいても大丈夫です",
      scripts: [
        "ねえ、ここだけの話なんだけど、実は明日、サプライズを用意してるんだ。",
        "しーっ、静かにして。赤ちゃんがやっと眠ったところだから。",
      ],
    },
    {
      style: "怒ったように",
      tip: "不機嫌さが伝わるくらいで。叫ぶと音割れしやすいので注意",
      scripts: [
        "もう、何回言ったらわかるの？約束はちゃんと守ってよ！",
        "ちょっと、勝手に私のプリンを食べたのは誰なの？",
      ],
    },
    {
      style: "悲しそうに",
      tip: "気持ちが沈んでいるように、少しゆっくり",
      scripts: [
        "大切にしていたお守りを、どこかでなくしてしまったんです。",
        "楽しみにしていたのに、結局、会えなくなっちゃった。",
      ],
    },
  ];
  const DETAIL_MIN_TOTAL = 15; // 秒。詳細モードの合計がこれより短いと、声として使うには足りない
  const DETAIL_CLIP_MAX = 20; // 秒。詳細モードの1パターンは、この長さで自動的に録音を止める
  const REC_EXTRA_SECONDS = 10; // 秒。シンプルは上限をこれだけ超えても録音を続ける（無音はあとで削る）

  const ICON_PLAY =
    '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path d="M8 5v14l11-7z" fill="currentColor"/></svg>';
  const ICON_STOP =
    '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><rect x="6" y="6" width="12" height="12" rx="1.5" fill="currentColor"/></svg>';
  const ICON_MIC =
    '<svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true"><path d="M12 14a3 3 0 0 0 3-3V5a3 3 0 0 0-6 0v6a3 3 0 0 0 3 3zm5-3a5 5 0 0 1-10 0H5a7 7 0 0 0 6 6.92V21h2v-3.08A7 7 0 0 0 19 11z" fill="currentColor"/></svg>';

  /**
   * 要素を作る小さなヘルパー。
   * @param {string} tag タグ名。
   * @param {string|null} [cls] class 属性。
   * @param {string|null} [text] 中に入れる文字列（textContent として入れる）。
   * @returns {HTMLElement}
   */
  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }

  /**
   * 声の長さなどの制限。サーバーの設定（config.speaker_limits）があればそれを使う。
   * @returns {{min_seconds: number, max_seconds: number, clip_min_seconds: number,
   *   max_total_seconds: number, max_clips: number, name_max: number}}
   */
  const limits = () => ({
    min_seconds: 3,
    max_seconds: 30,
    clip_min_seconds: 1.5,
    max_total_seconds: 90,
    max_clips: 20,
    name_max: 20,
    ...(app().config.speaker_limits || {}),
  });
  /**
   * 秒数を「12.3秒」の形にする。
   * @param {number} s 秒数。
   * @returns {string}
   */
  const fmtSec = (s) => `${s.toFixed(1)}秒`;
  /**
   * 秒数を「分:秒」（例: 0:25）の形にする。
   * @param {number} s 秒数。
   * @returns {string}
   */
  const fmtClock = (s) => {
    const t = Math.max(0, Math.floor(s));
    return `${Math.floor(t / 60)}:${String(t % 60).padStart(2, "0")}`;
  };
  /**
   * クリップの合計秒数。
   * @param {{seconds?: number}[]} clips クリップ。
   * @returns {number}
   */
  const sumSeconds = (clips) => clips.reduce((n, c) => n + (c.seconds || 0), 0);

  // ---------------------------------------------------------------- 音声の処理

  /**
   * 前後の無音を取り除く。サーバーと同じ決まりで、最大音量より 40dB 以上小さい 20ms の区間を
   * 両端から削り、0.15秒の余白を残す。試聴する音声と保存される音声を一致させるため。
   * @param {Float32Array} x 音声のサンプル（モノラル）。
   * @param {number} sr サンプリング周波数（Hz）。
   * @returns {{samples: Float32Array, peak: number}} 削ったあとのサンプルと、最大音量。
   */
  function trimSilence(x, sr) {
    let peak = 0;
    for (let i = 0; i < x.length; i++) peak = Math.max(peak, Math.abs(x[i]));
    if (peak < 1e-3) return { samples: new Float32Array(0), peak };
    const frame = Math.max(1, Math.round(sr * 0.02));
    const n = Math.floor(x.length / frame);
    const thr = peak * Math.pow(10, -40 / 20);
    let first = -1;
    let last = -1;
    for (let f = 0; f < n; f++) {
      let sum = 0;
      for (let i = f * frame; i < (f + 1) * frame; i++) sum += x[i] * x[i];
      if (Math.sqrt(sum / frame) > thr) {
        if (first < 0) first = f;
        last = f;
      }
    }
    if (first < 0) return { samples: x, peak };
    const margin = Math.round(sr * 0.15);
    const start = Math.max(0, first * frame - margin);
    const end = Math.min(x.length, (last + 1) * frame + margin);
    return { samples: x.subarray(start, end), peak };
  }

  /**
   * モノラル 16bit PCM の WAV にする。音量は変えない（音量はサーバーがそろえる。また、
   * 音割れは元の音量でしか見分けられない）。
   * @param {Float32Array} x 音声のサンプル（-1〜1）。
   * @param {number} sr サンプリング周波数（Hz）。
   * @returns {Blob} WAV ファイル。
   */
  function encodeWav(x, sr) {
    const buf = new ArrayBuffer(44 + x.length * 2);
    const v = new DataView(buf);
    const str = (o, s) => [...s].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
    str(0, "RIFF");
    v.setUint32(4, 36 + x.length * 2, true);
    str(8, "WAVE");
    str(12, "fmt ");
    v.setUint32(16, 16, true);
    v.setUint16(20, 1, true);
    v.setUint16(22, 1, true);
    v.setUint32(24, sr, true);
    v.setUint32(28, sr * 2, true);
    v.setUint16(32, 2, true);
    v.setUint16(34, 16, true);
    str(36, "data");
    v.setUint32(40, x.length * 2, true);
    for (let i = 0; i < x.length; i++) {
      const s = Math.max(-1, Math.min(1, x[i]));
      v.setInt16(44 + i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
    }
    return new Blob([buf], { type: "audio/wav" });
  }

  /**
   * AudioContext を作る（古い Safari の webkitAudioContext にも対応）。
   * @returns {AudioContext|null} 対応していないブラウザなら null。
   */
  function newAudioContext() {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    return Ctx ? new Ctx() : null;
  }

  /**
   * ブラウザが読める形式（MP3, M4A/AAC, WAV など）の音声ファイルを、モノラルのサンプルにする。
   * @param {File} file 音声ファイル。
   * @returns {Promise<{samples: Float32Array, sr: number}>}
   * @throws {Error} ブラウザが音声の読み込みに対応していないとき（"decode unsupported"）。
   * @throws {DOMException} ファイルを読めなかったとき。
   */
  async function decodeFile(file) {
    const ctx = newAudioContext();
    if (!ctx) throw new Error("decode unsupported");
    try {
      const data = await file.arrayBuffer();
      const audio = await new Promise((resolve, reject) => {
        const p = ctx.decodeAudioData(data, resolve, reject); // 古い Safari のためにコールバック形式で呼ぶ
        if (p && p.catch) p.catch(reject);
      });
      const len = audio.length;
      const mono = new Float32Array(len);
      for (let c = 0; c < audio.numberOfChannels; c++) {
        const ch = audio.getChannelData(c);
        for (let i = 0; i < len; i++) mono[i] += ch[i] / audio.numberOfChannels;
      }
      return { samples: mono, sr: audio.sampleRate };
    } finally {
      ctx.close?.();
    }
  }

  /**
   * 前後の無音を削り、長さを確かめて WAV にする。長すぎる分は切り捨てる。
   * @param {Float32Array} samples 音声のサンプル。
   * @param {number} sr サンプリング周波数（Hz）。
   * @param {number} minSeconds 必要な最低の長さ（秒）。
   * @returns {{blob: Blob, seconds: number, cut: boolean}} WAV、長さ、切り捨てたかどうか。
   * @throws {Error} 音が入っていない、または短すぎるとき（画面に出すメッセージ付き）。
   */
  function makeSample(samples, sr, minSeconds) {
    const { max_seconds } = limits();
    const trimmed = trimSilence(samples, sr);
    if (trimmed.peak < 1e-3) throw new Error("音が入っていません。マイクや音量の設定を確認してください。");
    let x = trimmed.samples;
    let cut = false;
    if (x.length > max_seconds * sr) {
      x = x.subarray(0, Math.floor(max_seconds * sr));
      cut = true;
    }
    const seconds = x.length / sr;
    if (seconds < minSeconds) {
      throw new Error(`声の部分が短すぎます（${fmtSec(seconds)}）。${minSeconds}秒以上にしてください。`);
    }
    return { blob: encodeWav(x, sr), seconds, cut };
  }

  /**
   * クリップをサーバーで、保存するときとまったく同じように処理してもらう（無音の削除と音量調整）。
   * 処理後の音声は試聴に使い、保存するときは元の音声をアップロードする。
   * @param {Blob} blob 元の音声。
   * @param {string} [fileName="voice.wav"] アップロードするときのファイル名。
   * @param {number|null} [gainDb=null] 声全体の音量調整（dB。「普段どおりに」のクリップで決まる）。
   *   null なら、このクリップで決める。
   * @returns {Promise<{processed: Blob, seconds: number, clipped: boolean, gainDb: number}>}
   *   処理後の音声、長さ、音割れの有無、決まった音量調整。
   * @throws {Error} サーバーが処理できなかったとき（サーバーのメッセージ付き）。
   */
  async function processOnServer(blob, fileName = "voice.wav", gainDb = null) {
    const fd = new FormData();
    fd.append("audio", blob, fileName);
    if (gainDb != null) fd.append("gain_db", String(gainDb));
    const res = await fetch("/api/speakers/preview", { method: "POST", body: fd });
    if (res.status === 404 || res.status === 405) {
      // ページの方が、動いているサーバーより新しい（サーバーの再起動が必要）。
      throw new Error("サーバーがこの機能に対応していません。サーバーを再起動してください。");
    }
    if (!res.ok) await app().apiJson(res); // サーバーのメッセージ付きで例外を投げる
    return {
      processed: await res.blob(),
      seconds: parseFloat(res.headers.get("X-Seconds")) || 0,
      clipped: res.headers.get("X-Clipped") === "1",
      gainDb: parseFloat(res.headers.get("X-Gain-Db")),
    };
  }

  /** 音割れしているクリップに付ける注意書き。 */
  const CLIP_NOTE = "音割れしています。マイクから少し離れて録り直すと仕上がりがよくなります";

  // ---------------------------------------------------------------- 試聴

  // 試聴ボタンはすべて、この1つのプレイヤーを使う。1つのボタンで複数のクリップを続けて再生できる。
  const preview = new Audio();
  preview.preload = "none";
  /** @type {HTMLElement|null} 今再生中の試聴ボタン。 */
  let previewBtn = null;
  /** @type {string[]} これから再生するクリップの URL。 */
  let playlist = [];

  /**
   * 試聴ボタンのアイコンとラベルを、再生中かどうかに合わせる。
   * @param {HTMLElement|null} btn 試聴ボタン。
   * @param {boolean} playing 再生中なら true。
   */
  function setPreviewBtn(btn, playing) {
    if (!btn) return;
    btn.innerHTML = playing ? ICON_STOP : ICON_PLAY;
    btn.setAttribute("aria-label", playing ? "停止" : "試聴");
    btn.dataset.playing = playing ? "1" : "";
  }

  /** 試聴を止める。 */
  function stopPreview() {
    preview.pause();
    playlist = [];
    setPreviewBtn(previewBtn, false);
    previewBtn = null;
  }

  /** 再生待ちの次のクリップを再生する。なければ試聴を終える。 */
  function playNext() {
    const url = playlist.shift();
    if (!url) return stopPreview();
    preview.src = url;
    preview.currentTime = 0;
    preview.play().catch(() => stopPreview());
  }

  /**
   * 試聴を始める（同じボタンで再生中なら止める）。メイン画面のプレイヤーは一時停止する。
   * @param {string|string[]} urls 再生する音声の URL（複数なら順番に再生）。
   * @param {HTMLElement} btn 押された試聴ボタン。
   */
  function togglePreview(urls, btn) {
    if (previewBtn === btn && !preview.paused) return stopPreview();
    stopPreview();
    app().pauseMain();
    previewBtn = btn;
    playlist = Array.isArray(urls) ? [...urls] : [urls];
    setPreviewBtn(btn, true);
    playNext();
  }
  preview.addEventListener("ended", playNext);

  /**
   * 話者の声（全クリップをつないだもの）の URL。声が変わると version も変わり、古い音声のキャッシュを避ける。
   * @param {{id: string, version?: number}} s 話者。
   * @returns {string}
   */
  const speakerAudioUrl = (s) => `/api/speakers/${encodeURIComponent(s.id)}/audio?v=${s.version || 0}`;
  /**
   * 話者一覧に出す補足（長さとパターン数）。
   * @param {{seconds: number, clips: number}} s 話者。
   * @returns {string}
   */
  const speakerMeta = (s) =>
    s.seconds ? fmtSec(s.seconds) + (s.clips > 1 ? ` ・ ${s.clips}パターン` : "") : "—";

  // ---------------------------------------------------------------- 話者の管理画面

  /**
   * 管理画面の要素（最初に開くときに buildManager() で作る）。
   * @type {{dlg: HTMLDialogElement, list: HTMLElement, error: HTMLElement}|null}
   */
  let mgr = null;

  /**
   * 話者の管理画面（ダイアログ）を作る。
   * @returns {{dlg: HTMLDialogElement, list: HTMLElement, error: HTMLElement}}
   */
  function buildManager() {
    const dlg = el("dialog", "modal spk-manager");
    dlg.setAttribute("aria-label", "話者の管理");
    dlg.innerHTML = `
      <div class="modal-panel">
        <div class="modal-grabber"></div>
        <header class="modal-head">
          <h2>話者の管理</h2>
          <button type="button" class="ghost" data-close>閉じる</button>
        </header>
        <p class="spk-lead">ここでの変更は、このアプリを使う全員に反映されます。</p>
        <ul class="spk-list"></ul>
        <div class="error spk-mgr-error" hidden></div>
        <button type="button" class="primary spk-add">＋ 話者を登録</button>
      </div>`;
    document.body.append(dlg);
    const m = { dlg, list: dlg.querySelector(".spk-list"), error: dlg.querySelector(".spk-mgr-error") };
    dlg.querySelector(".spk-add").onclick = () => openEditor(null);
    dlg.addEventListener("click", (e) => {
      if (e.target === dlg || e.target.closest("[data-close]")) dlg.close();
    });
    dlg.addEventListener("close", () => {
      stopPreview();
      document.documentElement.classList.remove("emoji-lock");
    });
    return m;
  }

  /**
   * 管理画面にエラーを表示する。
   * @param {string} [msg] メッセージ。空なら非表示にする。
   */
  function showMgrError(msg) {
    mgr.error.textContent = msg || "";
    mgr.error.hidden = !msg;
  }

  /** 管理画面の話者一覧（並べ替え・試聴・アイコン・名前・編集・削除）を描き直す。 */
  function renderManager() {
    if (!mgr) return;
    stopPreview();
    const speakers = app().config.speakers;
    mgr.list.innerHTML = "";
    speakers.forEach((s, i) => {
      const li = el("li", "spk-row");
      const avatar = app().makeAvatar(s, i);
      const move = el("div", "spk-move");
      for (const [dir, label, icon] of [[-1, "上へ", "M6 15l6-6 6 6"], [1, "下へ", "M6 9l6 6 6-6"]]) {
        const b = el("button", "spk-move-btn");
        b.type = "button";
        b.setAttribute("aria-label", `「${s.name}」を${label}`);
        b.title = label;
        b.innerHTML = `<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><path d="${icon}" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
        b.disabled = i + dir < 0 || i + dir >= speakers.length;
        b.onclick = () => moveSpeaker(i, dir);
        move.append(b);
      }
      const info = el("div", "spk-info");
      info.append(el("div", "spk-row-name", s.name), el("div", "spk-row-meta", speakerMeta(s)));
      const play = el("button", "hist-play spk-play");
      play.type = "button";
      setPreviewBtn(play, false);
      play.onclick = () => togglePreview(speakerAudioUrl(s), play);
      const edit = el("button", "ghost spk-edit", "編集");
      edit.type = "button";
      edit.onclick = () => openEditor(s);
      const del = el("button", "hist-del spk-del", "削除");
      del.type = "button";
      del.disabled = speakers.length <= 1;
      del.title = del.disabled ? "最後の話者は削除できません" : "";
      del.onclick = () => removeSpeaker(s);
      const actions = el("div", "spk-row-actions");
      actions.append(edit, del);
      li.append(move, play, avatar, info, actions);
      mgr.list.append(li);
    });
  }

  /**
   * 話者を1つ上か下へ動かす。並び順は名前や声と同じく全員で共有する。
   * @param {number} index 動かす話者の今の位置。
   * @param {-1|1} dir -1 なら上へ、1 なら下へ。
   * @returns {Promise<void>}
   */
  async function moveSpeaker(index, dir) {
    const ids = app().config.speakers.map((s) => s.id);
    const j = index + dir;
    if (j < 0 || j >= ids.length) return;
    [ids[index], ids[j]] = [ids[j], ids[index]];
    try {
      await app().apiJson(
        await fetch("/api/speakers/order", {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ ids }),
        })
      );
      showMgrError("");
    } catch (err) {
      showMgrError(`並べ替えできませんでした: ${err.message || err}`);
    }
    await app().reloadSpeakers().catch(() => {});
    renderManager();
    // 動かした行の同じボタンにフォーカスを置き、続けて押せるようにする。
    const row = mgr.list.children[j];
    row?.querySelectorAll(".spk-move-btn")[dir < 0 ? 0 : 1]?.focus({ preventScroll: true });
    row?.scrollIntoView({ block: "nearest" });
  }

  /**
   * 話者の管理画面を開く。開く前に話者の一覧を読み直す。
   * @returns {Promise<void>}
   */
  async function openManager() {
    mgr ??= buildManager();
    showMgrError("");
    await app().reloadSpeakers().catch(() => {});
    renderManager();
    document.documentElement.classList.add("emoji-lock");
    mgr.dlg.showModal();
    mgr.dlg.querySelector(".modal-panel").scrollTop = 0;
  }

  /**
   * 話者を、確認してから削除する（作成済みの履歴は残る）。
   * @param {{id: string, name: string}} s 話者。
   * @returns {Promise<void>}
   */
  async function removeSpeaker(s) {
    const ok = await app().confirmDialog({
      title: `「${s.name}」を削除しますか？`,
      message: "声のファイルもサーバーから削除され、元に戻せません。作成済みの履歴はそのまま残ります。",
      okLabel: "削除する",
      danger: true,
    });
    if (!ok) return;
    try {
      await app().apiJson(await fetch(`/api/speakers/${encodeURIComponent(s.id)}`, { method: "DELETE" }));
      showMgrError("");
    } catch (err) {
      showMgrError(`削除できませんでした: ${err.message || err}`);
    }
    await app().reloadSpeakers().catch(() => {});
    renderManager();
  }

  // ---------------------------------------------------------------- 登録・編集画面

  /**
   * 登録・編集画面の要素と状態（最初に開くときに buildEditor() で作る）。
   * 画面は「ステップ」（form: 入力、mode: 録音方法の選択、prep: 準備、rec: 録音、review: 確認）
   * を切り替えて使う。
   * @type {ReturnType<typeof buildEditor>|null}
   */
  let ed = null;

  /**
   * 登録・編集画面（ダイアログ）を作り、ボタンの操作を結び付ける。
   * @returns {{dlg: HTMLDialogElement, speaker: object|null, sample: VoiceSample|null, wiz: Wizard|null,
   *   name: HTMLInputElement, hue: number, iconText: HTMLInputElement, iconPreview: HTMLElement,
   *   swatches: HTMLElement, sampleBox: HTMLElement, samplePlay: HTMLButtonElement, file: HTMLInputElement,
   *   save: HTMLButtonElement, script: HTMLElement, meter: HTMLElement, clock: HTMLElement,
   *   recHint: HTMLElement, recBtn: HTMLButtonElement, take: HTMLElement, takePlay: HTMLButtonElement,
   *   busy: boolean}}
   */
  function buildEditor() {
    const dlg = el("dialog", "modal spk-editor");
    dlg.innerHTML = `
      <div class="modal-panel">
        <div class="modal-grabber"></div>
        <header class="modal-head">
          <h2 class="spk-title"></h2>
          <button type="button" class="ghost" data-close>閉じる</button>
        </header>

        <section class="spk-step" data-step="form">
          <label class="spk-field">
            <span class="spk-label">名前</span>
            <input class="spk-name" type="text" autocomplete="off" enterkeyhint="done" placeholder="例：たろう">
            <span class="spk-name-error" role="alert" hidden></span>
          </label>
          <div class="spk-field">
            <span class="spk-label">アイコン</span>
            <div class="spk-icon-row">
              <span class="avatar spk-icon-preview" aria-hidden="true"></span>
              <div class="spk-swatches" role="radiogroup" aria-label="アイコンの色"></div>
            </div>
            <input class="spk-icon-text" type="text" autocomplete="off" enterkeyhint="done"
              placeholder="表示する文字（空欄なら名前の1文字目）" aria-label="アイコンに表示する文字（2文字まで、絵文字も可）">
            <span class="spk-icon-error" role="alert" hidden></span>
          </div>
          <div class="spk-field">
            <span class="spk-label">声のサンプル</span>
            <div class="spk-sample" hidden>
              <button type="button" class="hist-play spk-sample-play"></button>
              <div class="spk-sample-info">
                <div class="spk-sample-name"></div>
                <div class="spk-sample-meta"></div>
              </div>
              <button type="button" class="ghost spk-partial" hidden>パターンごとに録り直す</button>
            </div>
            <div class="spk-sources">
              <button type="button" class="spk-source" data-act="record">
                <span class="spk-source-icon">${ICON_MIC}</span>
                <span><b class="spk-source-title">録音する</b><small>表示される文章を読み上げて録音します</small></span>
              </button>
              <button type="button" class="spk-source" data-act="file">
                <span class="spk-source-icon">📁</span>
                <span><b class="spk-source-title">ファイルを選ぶ</b><small>WAV / MP3 / M4A など。複数選ぶとまとめて1つの声になります</small></span>
              </button>
            </div>
            <input class="spk-file" type="file" multiple accept="audio/*,.wav,.mp3,.m4a,.aac,.flac,.ogg" hidden>
            <p class="spk-busy" hidden></p>
            <p class="spk-note"></p>
          </div>
          <div class="error spk-error" hidden></div>
          <footer class="spk-actions">
            <button type="button" class="ghost" data-close>キャンセル</button>
            <button type="button" class="primary spk-save"></button>
          </footer>
        </section>

        <section class="spk-step" data-step="mode" hidden>
          <p class="spk-rec-lead">録音のしかたを選んでください。</p>
          <div class="spk-modes">
            <button type="button" class="spk-mode" data-mode="simple">
              <b>シンプル</b>
              <span class="spk-mode-meta">1つの文章 ・ 約20秒</span>
              <small>普段の話し方で、長めの文章を1回読み上げます。手軽に登録できます。</small>
            </button>
            <button type="button" class="spk-mode" data-mode="detail">
              <b>詳細 <span class="spk-badge">おすすめ</span></b>
              <span class="spk-mode-meta">8パターン ・ 合計 約40秒</span>
              <small>楽しそう・ささやき・怒り・悲しみなど、話し方を変えて短い文を8つ録音します。読み上げの表現の幅が広がりやすくなります。</small>
            </button>
          </div>
          <footer class="spk-actions">
            <button type="button" class="ghost" data-act="to-form">戻る</button>
          </footer>
        </section>

        <section class="spk-step" data-step="prep" hidden>
          <ol class="spk-stepper"><li data-on="1">準備</li><li>録音</li><li>確認</li></ol>
          <ul class="spk-tips">
            <li>静かな部屋で、テレビや音楽は止めてください</li>
            <li>マイク（スマホの下側）を口から 20〜30cm ほど離します</li>
            <li class="spk-tip-mode"></li>
            <li>録音した声の話し方や雰囲気が、読み上げにそのまま反映されます</li>
          </ul>
          <div class="spk-insecure" hidden>
            <p>このページは http で開かれているため、ブラウザがマイクを使わせてくれません。</p>
            <a class="primary spk-https" href="#">録音できるページ（https）を開く</a>
            <p class="spk-insecure-note">「この接続ではプライバシーが保護されません」などの警告が出たら、「詳細を表示」→「このWebサイトを閲覧」で進んでください（このPCで作った証明書のためです）。開いたページで、もう一度「話者の管理」から登録してください。</p>
          </div>
          <div class="error spk-error" hidden></div>
          <footer class="spk-actions">
            <button type="button" class="ghost" data-act="to-mode">戻る</button>
            <button type="button" class="primary spk-mic">マイクを準備する</button>
          </footer>
        </section>

        <section class="spk-step" data-step="rec" hidden>
          <ol class="spk-stepper"><li>準備</li><li data-on="1">録音</li><li>確認</li></ol>
          <div class="spk-progress" hidden>
            <span class="spk-progress-count"></span>
            <span class="spk-dots"></span>
          </div>
          <div class="spk-style">
            <b class="spk-style-name"></b>
            <span class="spk-style-tip"></span>
          </div>
          <p class="spk-script"></p>
          <button type="button" class="ghost spk-next-script">別の文章にする</button>
          <div class="spk-meter" aria-hidden="true"><span></span></div>
          <div class="spk-rec-status">
            <span class="spk-clock">0:00</span>
            <span class="spk-rec-hint"></span>
          </div>
          <div class="error spk-error" hidden></div>
          <button type="button" class="spk-rec-btn" aria-label="録音開始">
            <span class="spk-rec-dot"></span><span class="spk-rec-label">録音開始</span>
          </button>
          <div class="spk-take" hidden>
            <div class="spk-sample">
              <button type="button" class="hist-play spk-take-play"></button>
              <div class="spk-sample-info">
                <div class="spk-sample-name">録音した声</div>
                <div class="spk-sample-meta spk-take-meta"></div>
              </div>
            </div>
            <p class="error spk-take-warn" hidden></p>
          </div>
          <footer class="spk-actions spk-rec-actions">
            <button type="button" class="ghost" data-act="rec-back">戻る</button>
            <button type="button" class="ghost" data-act="skip">このパターンを飛ばす</button>
            <button type="button" class="primary" data-act="next">次へ</button>
          </footer>
        </section>

        <section class="spk-step" data-step="review" hidden>
          <ol class="spk-stepper"><li>準備</li><li>録音</li><li data-on="1">確認</li></ol>
          <p class="spk-rec-lead">録音した声を聞いて確認してください。</p>
          <ul class="spk-clip-list"></ul>
          <div class="spk-total"></div>
          <p class="spk-note">音量は「普段どおり」の声を基準に、全部の録音を同じだけ調整しています（話し方による声の大小はそのまま残ります）。雑音が大きい・途中で詰まった場合は録り直すと仕上がりがよくなります。</p>
          <div class="error spk-error" hidden></div>
          <footer class="spk-actions">
            <button type="button" class="ghost" data-act="review-back">戻る</button>
            <button type="button" class="primary" data-act="use">この声を使う</button>
          </footer>
        </section>
      </div>`;
    document.body.append(dlg);
    const q = (s) => dlg.querySelector(s);
    const e = {
      dlg,
      speaker: null, // 編集中の話者。null なら新規登録
      sample: null, // 「この声を使う」に選ばれている声（VoiceSample）
      wiz: null, // 録音ウィザードの状態（Wizard。startWizard() を参照）
      name: q(".spk-name"),
      hue: 0, // 選んでいるアイコンの色相
      iconText: q(".spk-icon-text"),
      iconPreview: q(".spk-icon-preview"),
      swatches: q(".spk-swatches"),
      sampleBox: q('[data-step="form"] .spk-sample'),
      samplePlay: q(".spk-sample-play"),
      file: q(".spk-file"),
      save: q(".spk-save"),
      script: q(".spk-script"),
      meter: q(".spk-meter span"),
      clock: q(".spk-clock"),
      recHint: q(".spk-rec-hint"),
      recBtn: q(".spk-rec-btn"),
      take: q(".spk-take"),
      takePlay: q(".spk-take-play"),
      busy: false, // 保存中なら true
    };
    q('[data-step="form"] .spk-note').textContent =
      "雑音や音楽が入っていない、1人だけの声を使ってください。前後の無音は取り除きます。音量は「普段の声」を基準に、全部の録音を同じだけ調整します。" +
      `合計 ${limits().min_seconds}〜${limits().max_total_seconds}秒。`;
    e.name.maxLength = limits().name_max;
    e.name.addEventListener("input", checkName);
    e.name.addEventListener("input", updateIconPreview);
    e.iconText.addEventListener("input", updateIconPreview);
    for (const hue of SWATCH_HUES) {
      const b = el("button", "spk-swatch");
      b.type = "button";
      b.setAttribute("role", "radio");
      b.setAttribute("aria-label", `色 ${hue}`);
      b.dataset.hue = hue;
      b.style.setProperty("--hue", hue);
      b.onclick = () => {
        ed.hue = hue;
        updateIconPreview();
      };
      e.swatches.append(b);
    }
    e.name.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter" && !ev.isComposing) {
        ev.preventDefault();
        e.name.blur();
      }
    });

    q('[data-act="record"]').onclick = () => showStep("mode");
    q('[data-act="file"]').onclick = () => e.file.click();
    e.file.onchange = () => {
      const files = [...e.file.files];
      e.file.value = "";
      if (files.length) useFiles(files);
    };
    e.samplePlay.onclick = () => e.sample && togglePreview(sampleUrls(e.sample), e.samplePlay);
    q(".spk-partial").onclick = editPatterns;
    e.save.onclick = save;
    dlg.querySelectorAll(".spk-mode").forEach((b) => (b.onclick = () => startWizard(b.dataset.mode)));
    q('[data-act="to-form"]').onclick = () => showStep("form");
    q('[data-act="to-mode"]').onclick = () => {
      closeMic();
      showStep("mode");
    };
    q(".spk-mic").onclick = async () => {
      if (await openMic(q(".spk-mic"))) showRec();
    };
    q(".spk-next-script").onclick = () => {
      const item = curItem();
      item.scriptIndex = (item.scriptIndex + 1) % item.scripts.length;
      e.script.textContent = item.scripts[item.scriptIndex];
    };
    e.recBtn.onclick = () => (mic.recording ? stopRecording() : startRecording());
    e.takePlay.onclick = () => curItem()?.clip && togglePreview(curItem().clip.url, e.takePlay);
    q('[data-act="rec-back"]').onclick = () => {
      stopPreview();
      if (e.wiz.fromSpeaker) {
        closeMic();
        showReview();
      } else if (e.wiz.mode === "detail" && e.wiz.index > 0) {
        e.wiz.index--;
        showRec();
      } else {
        closeMic();
        showStep("prep");
      }
    };
    q('[data-act="skip"]').onclick = () => {
      curItem().skipped = true;
      advance();
    };
    q('[data-act="next"]').onclick = () => advance();
    q('[data-act="review-back"]').onclick = () => {
      stopPreview();
      if (e.wiz.fromSpeaker) {
        // 編集画面から開いたときの「やめる」: 何も変えず、声は元のまま。
        closeMic();
        discardWizard();
        showStep("form");
        return;
      }
      e.wiz.index = e.wiz.items.length - 1;
      showRec();
    };
    q('[data-act="use"]').onclick = useRecording;
    dlg.addEventListener("click", (ev) => {
      if (ev.target.closest("[data-close]")) dlg.close();
    });
    // 外側のタップ（Esc）で閉じると録音をうっかり捨ててしまうので、録音中・ウィザード中はボタンでしか閉じない。
    dlg.addEventListener("cancel", (ev) => {
      if (mic.recording || e.wiz) ev.preventDefault();
    });
    dlg.addEventListener("close", () => {
      closeMic();
      stopPreview();
      discardWizard();
      setSample(null);
      if (!mgr?.dlg.open) document.documentElement.classList.remove("emoji-lock");
    });
    return e;
  }

  /**
   * クリップの blob: URL を解放する。
   * @param {Clip|null|undefined} clip クリップ。
   */
  function discardClip(clip) {
    if (clip?.url?.startsWith("blob:")) URL.revokeObjectURL(clip.url);
  }

  /**
   * 声のサンプルのクリップをすべて解放する。
   * @param {VoiceSample|null} sample 声のサンプル。
   */
  function discardSample(sample) {
    (sample?.clips || []).forEach(discardClip);
  }

  /** 録音ウィザードを終え、使わなかったクリップを解放する。 */
  function discardWizard() {
    if (!ed?.wiz) return;
    // 登録画面に渡したクリップは、もう ed.sample のものなので解放しない。
    if (!ed.wiz.used) ed.wiz.items.forEach((it) => discardClip(it.clip));
    ed.wiz = null;
  }

  /**
   * 声のサンプルを試聴するときの URL の一覧。
   * @param {VoiceSample} sample 声のサンプル。
   * @returns {string[]}
   */
  const sampleUrls = (sample) => (sample.existing ? [sample.url] : sample.clips.map((c) => c.url));

  /**
   * 登録・編集画面のステップを切り替える。
   * @param {"form"|"mode"|"prep"|"rec"|"review"} step 表示するステップ。
   */
  function showStep(step) {
    ed.dlg.querySelectorAll(".spk-step").forEach((s) => (s.hidden = s.dataset.step !== step));
    ed.dlg.querySelectorAll(".spk-error").forEach((x) => (x.hidden = true));
    if (step === "prep") {
      const secure = window.isSecureContext && navigator.mediaDevices?.getUserMedia;
      const box = ed.dlg.querySelector(".spk-insecure");
      box.hidden = !!secure;
      ed.dlg.querySelector(".spk-mic").hidden = !secure;
      const port = app().config.https_port;
      const link = ed.dlg.querySelector(".spk-https");
      link.hidden = !port;
      if (port) link.href = `https://${location.hostname}:${port}/${location.search}`;
      if (!port) {
        box.querySelector("p").textContent =
          "このページは http で開かれているため、ブラウザがマイクを使わせてくれません。" +
          "録音は https で開いたページ（またはこのPC上のブラウザ）で行うか、録音済みのファイルを選んでください。";
        box.querySelector(".spk-insecure-note").hidden = true;
      }
      ed.dlg.querySelector(".spk-tip-mode").textContent =
        ed.wiz?.mode === "detail"
          ? "8つの話し方を順番に録音します。表示される「話し方」になりきって、少し大げさなくらいで読んでください"
          : "普段の話し方で、はっきり読み上げてください";
    }
    if (step === "form") {
      ed.dlg.querySelector('[data-step="form"] .spk-sample').hidden = !ed.sample;
    }
    ed.dlg.querySelector(".modal-panel").scrollTop = 0;
  }

  /**
   * 今表示しているステップにエラーを表示する。
   * @param {string} [msg] メッセージ。空なら非表示にする。
   */
  function showError(msg) {
    const step = [...ed.dlg.querySelectorAll(".spk-step")].find((s) => !s.hidden);
    const box = step?.querySelector(".spk-error");
    if (!box) return;
    box.textContent = msg || "";
    box.hidden = !msg;
  }

  /**
   * 「この声を使う」声を設定し、表示を合わせる。前の声のクリップは解放する。
   * @param {VoiceSample|null} sample 声のサンプル。null なら未選択。
   */
  function setSample(sample) {
    if (ed.sample && ed.sample !== sample) discardSample(ed.sample);
    ed.sample = sample;
    ed.sampleBox.hidden = !sample;
    if (sample) {
      ed.sampleBox.querySelector(".spk-sample-name").textContent = sample.label;
      ed.sampleBox.querySelector(".spk-sample-meta").textContent = [
        sample.seconds ? fmtSec(sample.seconds) : "",
        sample.note || "",
      ]
        .filter(Boolean)
        .join(" ・ ");
      setPreviewBtn(ed.samplePlay, false);
    }
    // 詳細モードで録音した声は、パターンごとに録り直せる。
    ed.dlg.querySelector(".spk-partial").hidden = !(sample?.existing && ed.speaker?.mode === "detail");
    const again = (sample && !sample.existing) || ed.speaker;
    ed.dlg.querySelectorAll(".spk-source-title")[0].textContent = again ? "録音し直す" : "録音する";
    ed.dlg.querySelectorAll(".spk-source-title")[1].textContent = again ? "別のファイルを選ぶ" : "ファイルを選ぶ";
  }

  /**
   * 入力ステップを処理中の表示にする（ボタンを押せなくし、メッセージを出す）。
   * @param {boolean} on 処理中なら true。
   * @param {string} [text=""] 表示するメッセージ。
   */
  function setFormBusy(on, text = "") {
    ed.dlg.querySelectorAll(".spk-source").forEach((b) => (b.disabled = on));
    ed.save.disabled = on;
    const busy = ed.dlg.querySelector(".spk-busy");
    busy.textContent = text;
    busy.hidden = !on;
  }

  /**
   * 選んだ音声ファイルを声のサンプルにする。1つ目のファイルで音量の調整量を決め、ほかのファイルにも
   * 同じだけ調整をかける。
   * @param {File[]} files 音声ファイル。
   * @returns {Promise<void>}
   */
  async function useFiles(files) {
    showError("");
    const { max_clips, max_total_seconds, min_seconds, clip_min_seconds, max_seconds } = limits();
    if (files.length > max_clips) {
      showError(`ファイルは ${max_clips} 個までです。`);
      return;
    }
    const clips = [];
    const notes = [];
    let gainDb = null; // 1つ目のファイルで決まった音量調整。ほかのファイルにも同じだけかける
    setFormBusy(true, "音量を調整しています…");
    try {
      for (const [i, file] of files.entries()) {
        if (files.length > 1) setFormBusy(true, `音量を調整しています… ${i + 1} / ${files.length}`);
        let upload = file;
        let fileName = file.name;
        try {
          const s = makeSample(...Object.values(await decodeFile(file)), clip_min_seconds);
          upload = s.blob;
          fileName = "voice.wav";
          if (s.cut) notes.push(`${file.name} は最初の${max_seconds}秒を使います`);
        } catch (err) {
          // ブラウザが読めない形式でもサーバーなら読めることがあるので、読み込みの失敗はサーバーに任せる。
          if (!(err instanceof DOMException) && err?.message && err.message !== "decode unsupported") {
            throw new Error(files.length > 1 ? `${file.name}: ${err.message}` : err.message);
          }
        }
        let p;
        try {
          p = await processOnServer(upload, fileName, gainDb);
          if (gainDb == null) gainDb = p.gainDb;
        } catch (err) {
          throw new Error(files.length > 1 ? `${file.name}: ${err.message}` : err.message);
        }
        if (p.clipped) notes.push(files.length > 1 ? `${file.name}: ${CLIP_NOTE}` : CLIP_NOTE);
        clips.push({ blob: upload, fileName, label: file.name, url: URL.createObjectURL(p.processed), seconds: p.seconds });
      }
      const total = sumSeconds(clips);
      if (total < min_seconds) throw new Error(`声が短すぎます（合計 ${fmtSec(total)}）。${min_seconds}秒以上にしてください。`);
      if (total > max_total_seconds) {
        throw new Error(`声が長すぎます（合計 ${Math.round(total)}秒）。${max_total_seconds}秒以内にしてください。`);
      }
      setSample({
        clips,
        mode: "files",
        seconds: total,
        label: files.length > 1 ? `${files.length}個のファイル` : files[0].name,
        note: ["音量を調整済み", ...notes].join(" ・ "),
      });
    } catch (err) {
      clips.forEach(discardClip);
      showError(err.message || String(err));
    } finally {
      setFormBusy(false);
    }
  }

  /**
   * 名前の重複を調べるための比較用の値。サーバーと同じ決まりで、空白・全角半角・大文字小文字を無視する。
   * @param {string} s 名前。
   * @returns {string}
   */
  const nameKey = (s) => s.normalize("NFKC").toLowerCase().replace(/\s+/g, "");

  /**
   * 同じ名前のほかの話者を探す。
   * @param {string} name 名前。
   * @returns {object|null} 見つかった話者。なければ null。
   */
  function duplicateOf(name) {
    const key = nameKey(name);
    if (!key) return null;
    return app().config.speakers.find((s) => s.id !== ed.speaker?.id && nameKey(s.name) === key) || null;
  }

  /**
   * 名前が重複していないか調べて表示する。録音を始める前に分かるよう、入力中に調べる。
   * @returns {boolean} 問題なければ true。
   */
  function checkName() {
    const dup = duplicateOf(ed.name.value);
    const msg = ed.dlg.querySelector(".spk-name-error");
    msg.textContent = dup ? `「${dup.name}」はすでに登録されています。別の名前にしてください。` : "";
    msg.hidden = !dup;
    ed.name.setAttribute("aria-invalid", dup ? "true" : "false");
    return !dup;
  }

  /** アイコンの色の選択肢（色相。虹の順）。 */
  const SWATCH_HUES = [0, 15, 35, 55, 95, 145, 175, 200, 225, 265, 300, 340];
  /** 新しく登録する話者に、並び順で割り当てる色（以前から自動で付いていた色と同じ順）。 */
  const DEFAULT_HUES = [340, 200, 145, 35, 265, 15];
  /** アイコンに表示できる文字数（画面上の見た目の文字数。絵文字は1文字と数える）。 */
  const ICON_MAX = 2;

  /**
   * 文字列を、画面上の見た目の1文字ずつに分ける（絵文字の組み合わせも1文字として扱う）。
   * @param {string} text 文字列。
   * @returns {string[]}
   */
  const graphemes = (text) =>
    window.Intl?.Segmenter
      ? [...new Intl.Segmenter("ja", { granularity: "grapheme" }).segment(text)].map((g) => g.segment)
      : [...text];

  /**
   * アイコンの文字の入力値（空白は取り除く）。
   * @returns {string}
   */
  function iconValue() {
    return ed.iconText.value.replace(/\s+/g, "");
  }

  /**
   * アイコンの文字数が上限以内か調べて表示する。
   * @returns {boolean} 問題なければ true。
   */
  function checkIcon() {
    const ok = graphemes(iconValue()).length <= ICON_MAX;
    const msg = ed.dlg.querySelector(".spk-icon-error");
    msg.textContent = ok ? "" : `アイコンの文字は${ICON_MAX}文字までにしてください。`;
    msg.hidden = ok;
    ed.iconText.setAttribute("aria-invalid", ok ? "false" : "true");
    return ok;
  }

  /** アイコンの見本と、色の選択状態を今の入力に合わせる。 */
  function updateIconPreview() {
    const text = iconValue();
    ed.iconPreview.textContent = text ? graphemes(text).slice(0, ICON_MAX).join("") : [...(ed.name.value.trim() || "?")][0];
    ed.iconPreview.style.setProperty("--hue", ed.hue);
    ed.iconPreview.dataset.long = graphemes(ed.iconPreview.textContent).length > 1 ? "1" : "";
    for (const b of ed.swatches.children) b.setAttribute("aria-checked", Number(b.dataset.hue) === ed.hue ? "true" : "false");
    checkIcon();
  }

  /**
   * 登録・編集画面を開く。
   * @param {object|null} speaker 編集する話者。null なら新規登録。
   */
  function openEditor(speaker) {
    ed ??= buildEditor();
    ed.speaker = speaker;
    ed.busy = false;
    discardWizard();
    const title = speaker ? "話者を編集" : "話者を登録";
    ed.dlg.querySelector(".spk-title").textContent = title;
    ed.dlg.setAttribute("aria-label", title);
    ed.save.textContent = speaker ? "保存する" : "登録する";
    ed.save.disabled = false;
    ed.name.value = speaker ? speaker.name : "";
    ed.iconText.value = speaker?.icon || "";
    // 新しい話者には、以前と同じく並び順で次の色を付ける。
    const count = app().config.speakers.length;
    ed.hue = speaker ? speaker.hue : DEFAULT_HUES[count % DEFAULT_HUES.length];
    updateIconPreview();
    checkName();
    setSample(
      speaker
        ? {
            existing: true,
            url: speakerAudioUrl(speaker),
            seconds: speaker.seconds,
            label: "今の声",
            note: speaker.clips > 1 ? `${speaker.clips}パターン` : "",
          }
        : null
    );
    showStep("form");
    document.documentElement.classList.add("emoji-lock");
    ed.dlg.showModal();
    if (!document.body.classList.contains("mobile")) ed.name.focus();
  }

  /**
   * 入力内容を保存する（新規登録は POST、編集は PUT）。何も変わっていなければ閉じるだけ。
   * @returns {Promise<void>}
   */
  async function save() {
    if (ed.busy) return;
    const name = ed.name.value.trim();
    if (!name) {
      showError("名前を入力してください。");
      ed.name.focus();
      return;
    }
    if (!checkName()) {
      ed.name.focus();
      return;
    }
    if (!checkIcon()) {
      ed.iconText.focus();
      return;
    }
    const icon = iconValue();
    const newVoice = ed.sample && !ed.sample.existing ? ed.sample : null;
    if (!ed.speaker && !newVoice) {
      showError("声のサンプルを録音するか、ファイルを選んでください。");
      return;
    }
    if (
      ed.speaker && !newVoice && name === ed.speaker.name &&
      icon === (ed.speaker.icon || "") && ed.hue === ed.speaker.hue
    ) {
      ed.dlg.close();
      return;
    }
    const fd = new FormData();
    fd.append("name", name);
    fd.append("hue", String(ed.hue));
    fd.append("icon", icon);
    if (newVoice) {
      // layout はクリップごとに、サーバーにある既存のクリップを残すのか（keep）、
      // アップロードした新しいファイルを使うのか（new）を伝える。
      const layout = { mode: newVoice.mode || "files", clips: [] };
      let k = 0;
      newVoice.clips.forEach((c, i) => {
        const entry = { label: c.label || "", pattern: c.pattern ?? null };
        if (c.existing) {
          entry.keep = c.file;
        } else {
          entry.new = k++;
          fd.append("audio", c.blob, c.fileName || `clip${String(i + 1).padStart(2, "0")}.wav`);
        }
        layout.clips.push(entry);
      });
      fd.append("layout", JSON.stringify(layout));
    }
    ed.busy = true;
    ed.save.disabled = true;
    ed.save.textContent = "保存中…";
    showError("");
    try {
      const url = ed.speaker ? `/api/speakers/${encodeURIComponent(ed.speaker.id)}` : "/api/speakers";
      const saved = await app().apiJson(await fetch(url, { method: ed.speaker ? "PUT" : "POST", body: fd }));
      // 新しく登録した声は、すぐ試せるようにメイン画面で選んでおく。
      await app().reloadSpeakers(ed.speaker ? null : saved.id);
      ed.dlg.close();
      renderManager();
    } catch (err) {
      showError(err.message || String(err));
    } finally {
      ed.busy = false;
      ed.save.disabled = false;
      ed.save.textContent = ed.speaker ? "保存する" : "登録する";
    }
  }

  // ---------------------------------------------------------------- 録音ウィザード

  /**
   * 録音ウィザードを始める。
   * @param {"simple"|"detail"} mode 録音のしかた。
   * @param {object|null} [existing=null] 既存の話者のパターンを録り直すときの、その話者の詳細
   *   （/api/speakers/{id} の内容。clips と gain_db を使う）。null なら新しく録音する。
   */
  function startWizard(mode, existing = null) {
    discardWizard();
    const pick = (n) => Math.floor(Math.random() * n);
    const items =
      mode === "detail"
        ? DETAIL_PATTERNS.map((p, i) => ({ ...p, pattern: i, scriptIndex: pick(p.scripts.length), clip: null, skipped: false }))
        : [
            {
              style: "普段どおりに",
              tip: "最後まで読み上げてください（20秒ほど）",
              scripts: SIMPLE_SCRIPTS,
              scriptIndex: pick(SIMPLE_SCRIPTS.length),
              clip: null,
              skipped: false,
            },
          ];
    ed.wiz = { mode, index: 0, used: false, fromSpeaker: !!existing, items, gainDb: existing?.gain_db ?? null };
    if (!existing) {
      showStep("prep");
      return;
    }
    // 録り直し: 保存済みのクリップをそれぞれのパターンに戻し、一覧（確認ステップ）から始める。
    const s = ed.speaker;
    for (const c of existing.clips) {
      const item =
        (c.pattern != null && items.find((it) => it.pattern === c.pattern)) || items.find((it) => it.style === c.label);
      if (!item || item.clip) continue;
      item.clip = {
        existing: true,
        file: c.file,
        seconds: c.seconds,
        url: `/api/speakers/${encodeURIComponent(s.id)}/clips/${encodeURIComponent(c.file)}?v=${s.version || 0}`,
      };
    }
    items.forEach((it) => (it.skipped = !it.clip));
    showReview();
  }

  /**
   * 「パターンごとに録り直す」: 話者の詳細を読み、録音ウィザードを録り直しの形で始める。
   * @returns {Promise<void>}
   */
  async function editPatterns() {
    const btn = ed.dlg.querySelector(".spk-partial");
    btn.disabled = true;
    showError("");
    try {
      const detail = await app().apiJson(
        await fetch(`/api/speakers/${encodeURIComponent(ed.speaker.id)}`, { cache: "no-store" })
      );
      ed.speaker = { ...ed.speaker, version: detail.version };
      stopPreview();
      startWizard("detail", detail);
    } catch (err) {
      showError(`声の内訳を読み込めませんでした: ${err.message || err}`);
    } finally {
      btn.disabled = false;
    }
  }

  /**
   * 録音ウィザードで今録音しているパターン。
   * @returns {WizardItem|undefined}
   */
  const curItem = () => ed?.wiz?.items[ed.wiz.index];

  /** 録音ステップを表示する（進み具合・話し方・読み上げる文章）。 */
  function showRec() {
    const w = ed.wiz;
    const item = curItem();
    showStep("rec");
    const detail = w.mode === "detail";
    const progress = ed.dlg.querySelector(".spk-progress");
    progress.hidden = !detail;
    if (detail) {
      ed.dlg.querySelector(".spk-progress-count").textContent = `${w.index + 1} / ${w.items.length}`;
      const dots = ed.dlg.querySelector(".spk-dots");
      dots.innerHTML = "";
      w.items.forEach((it, i) => {
        const d = el("span", "spk-dot");
        d.dataset.state = i === w.index ? "current" : it.clip ? "done" : it.skipped ? "skipped" : "";
        d.title = it.style;
        dots.append(d);
      });
    }
    ed.dlg.querySelector(".spk-style-name").textContent = detail ? item.style : "次の文章を、普段の話し方で読み上げてください";
    ed.dlg.querySelector(".spk-style-tip").textContent = item.tip;
    ed.script.textContent = item.scripts[item.scriptIndex];
    ed.clock.textContent = "0:00";
    ed.clock.dataset.zone = "";
    ed.meter.style.width = "0%";
    renderTake();
  }

  /** 今のパターンで録音したクリップと、今押せるボタン（次へ・飛ばす・戻る）を表示する。 */
  function renderTake() {
    const w = ed.wiz;
    const item = curItem();
    const clip = item.clip;
    const detail = w.mode === "detail";
    const last = w.index === w.items.length - 1;
    ed.take.hidden = !clip;
    setRecButton(false, !!clip);
    if (clip) {
      ed.take.querySelector(".spk-sample-name").textContent = clip.existing ? "今の声" : "録音した声";
      ed.dlg.querySelector(".spk-take-meta").textContent = clip.existing
        ? fmtSec(clip.seconds)
        : `${fmtSec(clip.seconds)} ・ 音量を調整済み`;
      const warn = ed.dlg.querySelector(".spk-take-warn");
      warn.hidden = !clip.clipped;
      warn.textContent = clip.clipped ? `${CLIP_NOTE}。` : "";
      setPreviewBtn(ed.takePlay, false);
      ed.recHint.textContent = "聞いて確認してください。気に入らなければ録り直せます";
    } else {
      ed.recHint.textContent = mic.ctx
        ? "読み始める前に録音開始を押してください"
        : "録音開始を押すとマイクが入ります";
    }
    const next = ed.dlg.querySelector('[data-act="next"]');
    next.hidden = !clip;
    next.textContent = w.fromSpeaker ? "一覧に戻る" : detail && !last ? "次へ" : "確認へ";
    const skip = ed.dlg.querySelector('[data-act="skip"]');
    skip.hidden = !detail || !!clip || w.fromSpeaker;
    skip.textContent = last ? "飛ばして確認へ" : "このパターンを飛ばす";
    const back = ed.dlg.querySelector('[data-act="rec-back"]');
    back.textContent = w.fromSpeaker ? "一覧に戻る" : "戻る";
    back.hidden = w.fromSpeaker && !!clip; // このときは「一覧に戻る」がすでに主ボタンになっている
  }

  /** 次のパターンへ進む。最後のパターン（または録り直し）なら確認ステップへ。 */
  function advance() {
    stopPreview();
    const w = ed.wiz;
    if (!w.fromSpeaker && w.index < w.items.length - 1) {
      w.index++;
      showRec();
    } else {
      closeMic();
      showReview();
    }
  }

  /** 確認ステップを表示する（パターンごとの試聴・録り直し・外す、合計の長さの確認）。 */
  function showReview() {
    const w = ed.wiz;
    showStep("review");
    const list = ed.dlg.querySelector(".spk-clip-list");
    list.innerHTML = "";
    w.items.forEach((it, i) => {
      const li = el("li", "spk-clip-row");
      const play = el("button", "hist-play");
      play.type = "button";
      setPreviewBtn(play, false);
      play.disabled = !it.clip;
      if (it.clip) play.onclick = () => togglePreview(it.clip.url, play);
      const info = el("div", "spk-info");
      const state = !it.clip
        ? w.fromSpeaker
          ? "未登録"
          : "未録音（飛ばしました）"
        : fmtSec(it.clip.seconds) +
          (w.fromSpeaker ? (it.clip.existing ? " ・ 今の声" : " ・ 新しく録音") : "") +
          (it.clip.clipped ? " ・ 音割れあり" : "");
      info.append(el("div", "spk-row-name", w.mode === "detail" ? it.style : "録音した声"), el("div", "spk-row-meta", state));
      li.dataset.state = it.clip && !it.clip.existing && w.fromSpeaker ? "new" : "";
      const redo = el("button", "ghost", it.clip ? "録り直す" : "録音する");
      redo.type = "button";
      redo.onclick = () => {
        stopPreview();
        w.index = i;
        showRec();
      };
      const actions = el("div", "spk-row-actions");
      actions.append(redo);
      if (it.clip && w.mode === "detail") {
        // このパターンを声から外す。
        const drop = el("button", "hist-del", "外す");
        drop.type = "button";
        drop.onclick = () => {
          stopPreview();
          discardClip(it.clip);
          it.clip = null;
          it.skipped = true;
          showReview();
        };
        actions.append(drop);
      }
      li.append(play, info, actions);
      list.append(li);
    });
    ed.dlg.querySelector('[data-step="review"] .spk-rec-lead').textContent = w.fromSpeaker
      ? "差し替えたいパターンの「録り直す」を押してください。録り直さなかったパターンは今の声のまま残ります。"
      : "録音した声を聞いて確認してください。";
    ed.dlg.querySelector('[data-step="review"] [data-act="review-back"]').textContent = w.fromSpeaker ? "やめる" : "戻る";
    const clips = w.items.filter((it) => it.clip).map((it) => it.clip);
    const total = sumSeconds(clips);
    const need = w.mode === "detail" ? DETAIL_MIN_TOTAL : limits().min_seconds;
    const totalEl = ed.dlg.querySelector(".spk-total");
    totalEl.textContent =
      w.mode === "detail" ? `${clips.length} / ${w.items.length} パターン ・ 合計 ${fmtSec(total)}` : `合計 ${fmtSec(total)}`;
    const use = ed.dlg.querySelector('[data-act="use"]');
    use.disabled = total < need || total > limits().max_total_seconds;
    if (total < need) {
      showError(`合計 ${need}秒以上必要です（あと ${fmtSec(need - total)}）。飛ばしたパターンを録音してください。`);
    } else if (total > limits().max_total_seconds) {
      showError(`合計が長すぎます（${limits().max_total_seconds}秒まで）。長いものを録り直してください。`);
    }
  }

  /** 録音した声を「この声を使う」に設定して、入力ステップに戻る。 */
  function useRecording() {
    const w = ed.wiz;
    stopPreview();
    const clips = w.items
      .filter((it) => it.clip)
      .map((it, i) => ({
        ...it.clip,
        label: w.mode === "detail" ? it.style : "普段どおりに",
        pattern: w.mode === "detail" ? it.pattern : null,
        fileName: `clip${String(i + 1).padStart(2, "0")}.wav`,
      }));
    const fresh = clips.filter((c) => !c.existing).length;
    const removed = w.fromSpeaker && clips.length < (ed.speaker?.clips || 0);
    w.used = true;
    if (w.fromSpeaker && !fresh && !removed) {
      // 何も変わっていない: 声は今のまま。
      ed.wiz = null;
      showStep("form");
      return;
    }
    setSample({
      clips,
      mode: w.mode,
      seconds: sumSeconds(clips),
      label:
        w.mode !== "detail"
          ? "録音した声"
          : w.fromSpeaker
          ? `${clips.length}パターン（うち ${fresh} つを新しく録音）`
          : `録音した声（${clips.length}パターン）`,
      note: "音量を調整済み",
    });
    ed.wiz = null;
    showStep("form");
  }

  // ---------------------------------------------------------------- マイク

  /** マイクと録音の状態。 */
  const mic = { ctx: null, stream: null, node: null, src: null, chunks: [], recording: false, started: 0, timer: 0, level: 0 };

  /**
   * マイクを準備する。iOS ではタップの処理の中から呼ぶ必要がある。
   * @param {HTMLButtonElement|null} btn 押されたボタン（準備中の表示にする）。
   * @returns {Promise<boolean>} 準備できたら true。失敗したらメッセージを表示して false。
   */
  async function openMic(btn) {
    closeMic();
    // 変えるのは文字の部分だけ。アイコン付きのボタンでも中の構造を壊さない。
    const labelEl = btn?.querySelector(".spk-rec-label") || btn;
    const label = labelEl?.textContent;
    if (btn) {
      btn.disabled = true;
      labelEl.textContent = "マイクを準備中…";
    }
    try {
      if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) {
        const port = app().config.https_port;
        throw new Error(
          port
            ? `http で開いたページではマイクを使えません。https://${location.hostname}:${port}/ で開き直してください。`
            : "http で開いたページではマイクを使えません。"
        );
      }
      mic.ctx = newAudioContext();
      if (!mic.ctx) throw new Error("このブラウザは録音に対応していません。");
      const resumed = mic.ctx.resume();
      mic.stream = await navigator.mediaDevices.getUserMedia({
        audio: { channelCount: 1, echoCancellation: false, noiseSuppression: false, autoGainControl: false },
      });
      await resumed;
      mic.src = mic.ctx.createMediaStreamSource(mic.stream);
      // ScriptProcessor は古い仕組みだが、iOS Safari を含むどこでも動く。
      mic.node = mic.ctx.createScriptProcessor(4096, 1, 1);
      mic.node.onaudioprocess = (ev) => {
        if (!mic.stream) return; // マイクを閉じたあとに遅れて呼ばれた分は無視する
        const data = ev.inputBuffer.getChannelData(0);
        let sum = 0;
        for (let i = 0; i < data.length; i++) sum += data[i] * data[i];
        const db = 20 * Math.log10(Math.sqrt(sum / data.length) + 1e-9);
        const level = Math.max(0, Math.min(1, (db + 60) / 55));
        mic.level = Math.max(level, mic.level * 0.85);
        if (ed?.meter) ed.meter.style.width = `${Math.round(mic.level * 100)}%`;
        if (mic.recording) mic.chunks.push(new Float32Array(data));
      };
      mic.src.connect(mic.node);
      mic.node.connect(mic.ctx.destination); // 出力は無音。つながないとコールバックが呼ばれない
      return true;
    } catch (err) {
      closeMic();
      const denied = err && (err.name === "NotAllowedError" || err.name === "SecurityError");
      showError(
        denied
          ? "マイクの使用が許可されませんでした。ブラウザの設定でこのサイトのマイクを許可してから、もう一度お試しください。"
          : err && err.name === "NotFoundError"
          ? "マイクが見つかりませんでした。"
          : `マイクを準備できませんでした: ${err.message || err}`
      );
      return false;
    } finally {
      if (btn) {
        btn.disabled = false;
        labelEl.textContent = label;
      }
    }
  }

  /** マイクを閉じる（録音も止まり、マイク使用中の表示も消える）。 */
  function closeMic() {
    clearInterval(mic.timer);
    mic.recording = false;
    try {
      mic.src?.disconnect();
      mic.node?.disconnect();
    } catch {}
    mic.stream?.getTracks().forEach((t) => t.stop()); // マイク使用中の表示を消す
    mic.ctx?.close?.().catch(() => {});
    Object.assign(mic, { ctx: null, stream: null, node: null, src: null, chunks: [], level: 0 });
    if (ed?.meter) ed.meter.style.width = "0%";
  }

  /**
   * 録音ボタンの表示を変える。録音中はほかのボタンを押せなくする。
   * @param {boolean} recording 録音中なら true。
   * @param {boolean} [hasTake=false] 録音済みなら true（「録り直す」にする）。
   */
  function setRecButton(recording, hasTake = false) {
    ed.recBtn.dataset.recording = recording ? "1" : "";
    const label = recording ? "録音停止" : hasTake ? "録り直す" : "録音開始";
    ed.recBtn.querySelector(".spk-rec-label").textContent = label;
    ed.recBtn.setAttribute("aria-label", label);
    ed.dlg
      .querySelectorAll('[data-step="rec"] .spk-actions button, .spk-next-script, .spk-take-play')
      .forEach((b) => (b.disabled = recording));
  }

  /**
   * 録音を始める（マイクがまだなら準備する）。シンプルは長さの目安を表示し、上限を大きく超えたら
   * 自動で止める。詳細は1パターンの上限で自動で止める。
   * @returns {Promise<void>}
   */
  async function startRecording() {
    stopPreview();
    showError("");
    if (!mic.ctx && !(await openMic(ed.recBtn))) return;
    const item = curItem();
    discardClip(item.clip); // 録り直したら前の録音は捨てる
    item.clip = null;
    item.skipped = false;
    ed.take.hidden = true;
    mic.chunks = [];
    mic.recording = true;
    mic.started = performance.now();
    setRecButton(true);
    const detail = ed.wiz.mode === "detail";
    const { max_seconds } = limits();
    const tick = () => {
      const sec = (performance.now() - mic.started) / 1000;
      if (detail) {
        ed.clock.textContent = fmtClock(sec);
        ed.recHint.textContent = "録音中… 読み終えたら停止を押してください";
        if (sec >= DETAIL_CLIP_MAX) stopRecording();
        return;
      }
      ed.clock.textContent = `${fmtClock(sec)} / ${fmtClock(max_seconds)}`;
      ed.clock.dataset.zone = sec < 15 ? "short" : sec < max_seconds ? "good" : "over";
      ed.recHint.textContent =
        sec < 15
          ? "録音中… 最後まで読み上げてください"
          : sec < max_seconds
          ? "ちょうどいい長さです。読み終えたら停止を押してください"
          : "長さは十分です。停止してください（30秒を超えた分は使いません）";
      if (sec >= max_seconds + REC_EXTRA_SECONDS) stopRecording();
    };
    tick();
    mic.timer = setInterval(tick, 200);
  }

  /**
   * 録音を止め、無音を削ってサーバーで音量を調整し、試聴できるようにする。
   * @returns {Promise<void>}
   */
  async function stopRecording() {
    if (!mic.recording) return;
    clearInterval(mic.timer);
    mic.recording = false;
    setRecButton(false);
    const sr = mic.ctx.sampleRate;
    const total = mic.chunks.reduce((n, c) => n + c.length, 0);
    const all = new Float32Array(total);
    let o = 0;
    for (const c of mic.chunks) {
      all.set(c, o);
      o += c.length;
    }
    mic.chunks = [];
    const detail = ed.wiz.mode === "detail";
    let s;
    try {
      s = makeSample(all, sr, detail ? limits().clip_min_seconds : limits().min_seconds);
    } catch (err) {
      ed.recHint.textContent = "もう一度録音してください";
      showError(err.message || String(err));
      return;
    }
    closeMic(); // すぐマイクを解放する（iOS はマイク使用中だと再生の音が小さくなる）
    ed.recBtn.disabled = true;
    ed.recHint.textContent = "音量を調整しています…";
    const item = curItem();
    const w = ed.wiz;
    // 「普段どおりに」のクリップで声全体の音量調整が決まる。ほかのパターンは、それが決まっていれば
    // 同じ調整を使う（決まるまでは自分の音量で試聴する。保存するときにすべて計算し直す）。
    const setsGain = !detail || item.pattern === 0;
    try {
      const p = await processOnServer(s.blob, "voice.wav", setsGain ? null : w.gainDb ?? null);
      if (setsGain && Number.isFinite(p.gainDb)) w.gainDb = p.gainDb;
      item.clip = { blob: s.blob, url: URL.createObjectURL(p.processed), seconds: p.seconds, clipped: p.clipped };
      if (detail) renderTake();
      else showReview(); // シンプル: 1回だけ録音するので、すぐ確認へ
    } catch (err) {
      ed.recHint.textContent = "もう一度録音してください";
      showError(err.message || String(err));
    } finally {
      ed.recBtn.disabled = false;
    }
  }

  // ---------------------------------------------------------------- 画面との結び付け

  /** メイン画面の「登録・編集」ボタンで管理画面を開くようにする。 */
  function bind() {
    const btn = document.getElementById("speakerManage");
    if (btn) btn.addEventListener("click", () => window.irodori && openManager());
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", bind);
  else bind();
})();
