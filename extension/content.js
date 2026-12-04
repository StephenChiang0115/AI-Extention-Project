// Content Script：框選畫面 → 截圖裁切 → 送後端 → 以 Shadow DOM 角色呈現劇本。
(() => {
  if (window.__landmarkGuide) return; // 避免重複注入
  const MAX_SIDE = 512;       // 上傳前縮圖的最長邊（降低頻寬、圖片 Token 與本機模型讀圖時間）
  const MIN_BOX = 24;         // 太小的框選視為誤觸
  const CONF_THRESHOLD = 0.6; // 低於此信心值時，角色改用不確定語氣

  const EMOTION_COLOR = { excited: "#f5a623", calm: "#4a90d9", curious: "#7b61c9", apologetic: "#9aa5b1" };

  let host, root, overlay, box, panel, selecting = false, script = null, typer = null, skipTyping = null;
  let ui = null, chat = null; // 目前面板的元素與自由對話狀態

  // ---------- 掛載 Shadow DOM ----------
  function mount() {
    if (host) return;
    host = document.createElement("div");
    host.id = "landmark-guide-host";
    host.style.cssText = "all:initial;position:fixed;inset:0;z-index:2147483647;pointer-events:none;";
    root = host.attachShadow({ mode: "closed" }); // closed：宿主頁面腳本無法讀取
    root.innerHTML = `
<style>
  *{box-sizing:border-box;font-family:system-ui,"Noto Sans TC","PingFang TC","Microsoft JhengHei",sans-serif}
  .overlay{position:fixed;inset:0;background:rgba(15,23,42,.35);cursor:crosshair;pointer-events:auto;display:none}
  .overlay.on{display:block}
  .hint{position:fixed;top:16px;left:50%;transform:translateX(-50%);background:#1f2933;color:#fff;padding:8px 14px;border-radius:999px;font-size:13px}
  .box{position:fixed;border:2px solid #4ea1ff;background:rgba(78,161,255,.15);display:none}
  .panel{position:fixed;right:20px;bottom:20px;width:360px;max-width:calc(100vw - 40px);background:#fff;color:#1f2933;border-radius:14px;
    box-shadow:0 10px 30px rgba(0,0,0,.28);padding:14px;pointer-events:auto;display:none;animation:pop .25s ease-out}
  @keyframes pop{from{transform:translateY(12px);opacity:0}to{transform:none;opacity:1}}
  .head{display:flex;align-items:center;gap:10px;margin-bottom:8px}
  .avatar{width:42px;height:42px;border-radius:50%;display:flex;align-items:center;justify-content:center;color:#fff;font-weight:700;font-size:18px;border:3px solid;flex:none;transition:background .2s,border-color .2s}
  .name{font-weight:700;font-size:14px}.sub{font-size:12px;color:#6b7785}
  .close{margin-left:auto;border:0;background:none;font-size:20px;cursor:pointer;color:#6b7785}
  .log{display:flex;flex-direction:column;gap:8px;max-height:min(320px,50vh);overflow-y:auto;padding-right:2px}
  .msg{flex:none;font-size:14px;line-height:1.65;white-space:pre-wrap;word-break:break-word;padding:8px 11px;border-radius:12px;max-width:88%}
  .msg.guide{background:#f1f5f9;align-self:flex-start;border-bottom-left-radius:4px;min-height:24px}
  .msg.user{background:#4ea1ff;color:#fff;align-self:flex-end;border-bottom-right-radius:4px}
  .msg.thinking{color:#6b7785}
  .msg.thinking::after{content:"";animation:dots 1.2s steps(4) infinite}
  @keyframes dots{0%{content:""}25%{content:"．"}50%{content:"．．"}75%{content:"．．．"}}
  .choices{display:flex;flex-direction:column;gap:6px;margin-top:10px}
  .choices:empty{display:none}
  button.c{border:1px solid #c9d3df;background:#f6f9fc;border-radius:8px;padding:8px 10px;font-size:13px;cursor:pointer;text-align:left;color:#1f2933}
  button.c:hover{background:#e8f1fb;border-color:#4ea1ff}
  .composer{display:none;gap:6px;margin-top:10px}
  .composer.on{display:flex}
  .composer input{flex:1;min-width:0;border:1px solid #c9d3df;border-radius:8px;padding:8px 10px;font-size:13px;color:#1f2933;background:#fff;outline:none}
  .composer input:focus{border-color:#4ea1ff}
  .composer button{border:0;background:#4ea1ff;color:#fff;border-radius:8px;padding:0 14px;font-size:13px;cursor:pointer}
  .composer button:disabled,.composer input:disabled{opacity:.55;cursor:not-allowed}
  .foot{margin-top:10px;font-size:11px;color:#8a96a3;display:flex;justify-content:space-between;gap:8px}
</style>
<div class="overlay"><div class="hint">拖曳框選地標　（Esc 取消）</div></div>
<div class="box"></div>
<div class="panel"></div>`;
    overlay = root.querySelector(".overlay");
    box = root.querySelector(".box");
    panel = root.querySelector(".panel");
    // 用 popover 放進瀏覽器的「頂層」：YouTube 全螢幕時，全螢幕元素會蓋住頁面上所有一般元素（z-index 再大也沒用），
    // 只有頂層裡「比它晚顯示」的元素能疊在上面。manual：不會被點外面或 Esc 自動關掉
    host.setAttribute("popover", "manual");
    document.documentElement.appendChild(host);
    raise();
    bindSelection();
  }

  // 把角色移到頂層最上面。進入全螢幕時瀏覽器會關掉所有 popover，而且全螢幕元素會排到最上面，所以每次切換都要重新顯示
  function raise() {
    if (!host?.isConnected || typeof host.showPopover !== "function") return;
    try {
      if (host.matches(":popover-open")) host.hidePopover();
      host.showPopover();
    } catch {
      // 舊版瀏覽器不支援 popover：維持原本的 z-index 疊法（非全螢幕時仍正常）
    }
  }
  document.addEventListener("fullscreenchange", raise);

  function unmount() {
    stopTyping();
    selecting = false;
    host?.remove();
    host = root = overlay = box = panel = ui = chat = null;
  }

  // ---------- 框選 ----------
  function bindSelection() {
    let sx = 0, sy = 0, dragging = false;
    const rectOf = (e) => ({
      x: Math.min(sx, e.clientX), y: Math.min(sy, e.clientY),
      w: Math.abs(e.clientX - sx), h: Math.abs(e.clientY - sy),
    });
    overlay.addEventListener("mousedown", (e) => {
      dragging = true; sx = e.clientX; sy = e.clientY;
      Object.assign(box.style, { display: "block", left: sx + "px", top: sy + "px", width: "0px", height: "0px" });
      e.preventDefault();
    });
    overlay.addEventListener("mousemove", (e) => {
      if (!dragging) return;
      const r = rectOf(e);
      Object.assign(box.style, { left: r.x + "px", top: r.y + "px", width: r.w + "px", height: r.h + "px" });
    });
    overlay.addEventListener("mouseup", (e) => {
      if (!dragging) return;
      dragging = false;
      const r = rectOf(e);
      box.style.display = "none";
      if (r.w < MIN_BOX || r.h < MIN_BOX) return; // 誤觸，繼續等待框選
      stopSelecting();
      identify(r);
    });
  }

  function startSelecting() {
    mount();
    selecting = true;
    overlay.classList.add("on");
  }
  function stopSelecting() {
    selecting = false;
    overlay?.classList.remove("on");
  }

  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && selecting) { stopSelecting(); if (!panel || panel.style.display === "none") unmount(); }
  }, true);

  // ---------- 截圖與裁切 ----------
  function loadImage(src) {
    return new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = rej; i.src = src; });
  }
  const nextFrame = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));

  async function captureCrop(r) {
    host.style.visibility = "hidden"; // 擷取前先隱藏自己，避免拍到遮罩
    await nextFrame();
    let resp;
    try { resp = await chrome.runtime.sendMessage({ type: "capture" }); }
    finally { host.style.visibility = "visible"; }
    if (!resp?.ok) throw new Error(resp?.error || "無法擷取畫面");
    const img = await loadImage(resp.dataUrl);
    const scale = img.naturalWidth / window.innerWidth; // 對應 devicePixelRatio
    let w = Math.round(r.w * scale), h = Math.round(r.h * scale);
    const shrink = Math.min(1, MAX_SIDE / Math.max(w, h));
    const cw = Math.max(1, Math.round(w * shrink)), ch = Math.max(1, Math.round(h * shrink));
    const canvas = document.createElement("canvas");
    canvas.width = cw; canvas.height = ch;
    canvas.getContext("2d").drawImage(img, r.x * scale, r.y * scale, w, h, 0, 0, cw, ch);
    return canvas.toDataURL("image/jpeg", 0.85);
  }

  // ---------- 辨識流程 ----------
  async function identify(r) {
    showMessage("讓我看看這是什麼地方…", "calm");
    try {
      const image = await captureCrop(r);
      const resp = await chrome.runtime.sendMessage({ type: "identify", image, pageUrl: location.href, pageTitle: document.title });
      if (resp?.quotaExceeded) return showQuotaExceeded(resp.quota);
      if (!resp?.ok) throw new Error(resp?.error || "辨識失敗");
      script = resp.data;
      renderScript(script);
    } catch (e) {
      showMessage("抱歉，這裡有點模糊或連線出了問題，再框選一次試試吧！\n（" + friendlyRuntimeError(e) + "）", "apologetic", true);
    }
  }

  // ---------- 角色面板 ----------
  // 面板結構：標題列、可捲動的對話紀錄（log）、劇本選項（choices）、自由輸入框（composer）、頁尾。
  // 對話狀態：chat = { sessionId, remaining, history, busy, landmark }；沒有地標或對話結束時為 null。
  const HISTORY_MAX = 8;          // 送給後端的前文則數（與後端 MAX_CHAT_HISTORY 一致）
  const HISTORY_CHARS = 600;      // 每則前文的長度上限（與後端一致）
  const MESSAGE_MAX = 200;        // 使用者一句話的上限（與後端一致）

  // 停止打字動畫，並移除「點一下顯示全文」的監聽器。
  // 監聽器若殘留，之後點文字框會把上一步的台詞與選項蓋回來。
  function stopTyping() {
    if (typer) { clearInterval(typer); typer = null; }
    if (skipTyping) { skipTyping.target.removeEventListener("click", skipTyping.fn); skipTyping = null; }
  }

  // 有打字動畫在跑時直接打完（會觸發它的 done，例如顯示選項）
  function finishTyping() {
    if (skipTyping) skipTyping.fn();
  }

  function el(tag, cls, text) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined) n.textContent = text; // 一律 textContent，避免模型輸出造成 XSS
    return n;
  }

  function setEmotion(emotion) {
    if (!ui?.avatar) return;
    const color = EMOTION_COLOR[emotion] || EMOTION_COLOR.calm;
    ui.avatar.style.background = color; ui.avatar.style.borderColor = color;
  }

  function frame(name, sub, emotion) {
    stopTyping();
    chat = null;
    panel.replaceChildren();
    panel.style.display = "block";
    const head = el("div", "head");
    const avatar = el("div", "avatar", (name || "?").trim().charAt(0));
    const meta = el("div"); meta.append(el("div", "name", name), el("div", "sub", sub));
    const close = el("button", "close", "×"); close.title = "關閉"; close.addEventListener("click", unmount);
    head.append(avatar, meta, close);
    const log = el("div", "log");
    const choices = el("div", "choices");
    const composer = el("div", "composer");
    const input = el("input");
    input.type = "text"; input.maxLength = MESSAGE_MAX; input.autocomplete = "off";
    const send = el("button", "", "送出");
    composer.append(input, send);
    const foot = el("div", "foot");
    panel.append(head, log, choices, composer, foot);

    // 輸入框裡的按鍵不要傳到網頁：YouTube 等網站會把空白鍵、K、F 等當成播放快捷鍵
    for (const type of ["keydown", "keyup", "keypress"]) input.addEventListener(type, (e) => e.stopPropagation());
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.isComposing) { e.preventDefault(); sendChat(); } // 注音選字中的 Enter 不送出
    });
    send.addEventListener("click", sendChat);

    ui = { avatar, log, choices, composer, input, send, foot };
    setEmotion(emotion);
    return ui;
  }

  function scrollLog() {
    if (ui?.log) ui.log.scrollTop = ui.log.scrollHeight;
  }

  function addBubble(role, text) {
    const b = el("div", "msg " + role, text);
    ui.log.append(b);
    scrollLog();
    return b;
  }

  function typeText(target, full, done) {
    stopTyping();
    let i = 0, finished = false;
    // 打完或被點擊時只結束一次，避免 done 被呼叫兩次而出現重複的選項按鈕
    const finish = () => {
      if (finished) return;
      finished = true;
      stopTyping();
      target.textContent = full;
      scrollLog();
      done?.();
    };
    typer = setInterval(() => {
      target.textContent = full.slice(0, ++i);
      if (i % 8 === 0) scrollLog();
      if (i >= full.length) finish();
    }, 18);
    skipTyping = { target, fn: finish };
    target.addEventListener("click", finish);
  }

  function addChoice(container, label, onClick) {
    const b = el("button", "c", label); b.addEventListener("click", onClick); container.append(b);
  }

  function showMessage(msg, emotion, retry) {
    const ui = frame("導覽精靈", "", emotion);
    addBubble("guide", msg);
    if (retry) addChoice(ui.choices, "重新框選", startSelecting);
  }

  function showQuotaExceeded(q) {
    const ui = frame("導覽精靈", "", "apologetic");
    const when = q?.resets_at ? new Date(q.resets_at).toLocaleString("zh-TW", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" }) : "明天";
    addBubble("guide", `今天的免費導覽次數用完了。額度會在 ${when} 重置，已經看過的熱門景點仍可繼續使用。`);
    ui.foot.textContent = "升級方案即將推出";
  }

  function setFoot(ui, s) {
    ui.foot.replaceChildren(el("span", "", s.cache_hit ? "快取結果" : "AI 即時辨識"),
      el("span", "", s.quota ? `今日剩餘 ${s.quota.remaining} / ${s.quota.limit} 次` : ""));
  }

  // ---------- 劇本 ----------
  function renderScript(s) {
    const unsure = s.landmark_name == null || s.confidence < CONF_THRESHOLD;
    const sub = s.landmark_name == null ? "無法辨識" : unsure ? `可能是：${s.landmark_name}（不太確定）` : s.landmark_name;
    const ui = frame(s.character.name, sub, unsure ? "curious" : s.character.avatar_emotion);
    setFoot(ui, s);
    if (s.landmark_name == null) {
      addBubble("guide", "我不太確定這是哪裡。可以框選更清楚、範圍更小的地標再試一次嗎？");
      addChoice(ui.choices, "重新框選", startSelecting);
      return;
    }
    if (s.chat_session && s.chat_remaining > 0) {
      chat = { sessionId: s.chat_session, remaining: s.chat_remaining, history: [], busy: false, landmark: s.landmark_name };
    }
    updateComposer();
    renderStep(s, s.sequence_steps[0]?.step_id, unsure);
  }

  function renderStep(s, stepId, unsure) {
    const step = s.sequence_steps.find((x) => x.step_id === stepId);
    ui.choices.replaceChildren();
    if (!step) { addBubble("guide", "這段導覽到這裡結束囉！"); endButtons(); return; }
    const line = (unsure ? "我不太確定，但看起來像是" + s.landmark_name + "。\n" : "") + step.dialogue;
    remember("assistant", line);
    typeText(addBubble("guide", ""), line, () => {
      if (step.choices?.length) {
        step.choices.forEach((c) => addChoice(ui.choices, c.label, () => {
          addBubble("user", c.label);
          remember("user", c.label);
          renderStep(s, c.next_step, false);
        }));
      } else {
        endButtons();
      }
    });
  }

  function endButtons() {
    ui.choices.replaceChildren();
    addChoice(ui.choices, "再框選一個地標", startSelecting);
    addChoice(ui.choices, "結束", unmount);
  }

  // ---------- 自由對話 ----------
  // 把看過的台詞與提問記下來，追問時當作前文送給模型（只留最近幾則）
  function remember(role, content) {
    if (!chat) return;
    chat.history.push({ role, content: content.slice(0, HISTORY_CHARS) });
    if (chat.history.length > HISTORY_MAX) chat.history.splice(0, chat.history.length - HISTORY_MAX);
  }

  function updateComposer() {
    if (!ui) return;
    const on = !!chat && chat.remaining > 0;
    ui.composer.classList.toggle("on", on);
    if (!on) return;
    ui.input.disabled = ui.send.disabled = chat.busy;
    ui.input.placeholder = chat.busy ? "導覽精靈思考中…" : `問問${chat.landmark}吧（還可以問 ${chat.remaining} 句）`;
  }

  async function sendChat() {
    if (!chat || chat.busy || chat.remaining <= 0) return;
    const message = ui.input.value.trim().slice(0, MESSAGE_MAX);
    if (!message) return;
    finishTyping(); // 還在打字的台詞先打完，前文才完整
    const history = chat.history.slice(-HISTORY_MAX);
    const mine = chat; // 等待期間若面板被關閉或重新框選，回覆就丟掉
    ui.input.value = "";
    ui.choices.replaceChildren();
    addBubble("user", message);
    chat.busy = true;
    updateComposer();
    const thinking = addBubble("guide thinking", "思考中");
    setEmotion("curious");

    let resp;
    try {
      resp = await chrome.runtime.sendMessage({ type: "chat", sessionId: chat.sessionId, message, history });
    } catch (e) {
      resp = { ok: false, error: friendlyRuntimeError(e) };
    }
    if (chat !== mine || !ui) return;
    chat.busy = false;
    thinking.classList.remove("thinking");
    thinking.textContent = "";

    if (resp?.ok) {
      chat.remaining = resp.data.chat_remaining;
      remember("user", message);
      remember("assistant", resp.data.reply);
      setEmotion("excited");
      updateComposer();
      typeText(thinking, resp.data.reply, () => {
        if (chat === mine && chat.remaining <= 0) {
          addBubble("guide", "這個景點的追問次數用完囉！想聊別的地方，就再框選一個地標吧。");
          endButtons();
        }
      });
      ui.input.focus();
      return;
    }

    setEmotion("apologetic");
    let err = resp?.error || "我暫時回答不了";
    // 未封裝的擴充功能更新後：content.js 每次注入都讀新檔，但背景腳本要重新載入才會換新，舊版不認得 chat
    if (err === "未知的訊息類型") err = "擴充功能剛更新，請到 chrome://extensions 按重新載入，再重新整理這個網頁";
    thinking.textContent = "抱歉，" + err + (/[。！？!?]$/.test(err) ? "" : "。");
    if (resp?.status === 404 || resp?.status === 429) {
      chat.remaining = 0; // 導覽已過期或句數用完：關掉輸入框
      endButtons();
    } else {
      ui.input.value = message; // 其他錯誤（逾時、模型失敗）句數會退還，讓使用者直接再送一次
    }
    updateComposer();
    scrollLog();
  }

  // 背景腳本等太久會被 Chrome 終止（約 30 秒），或擴充功能剛重新載入：換成看得懂的說明
  function friendlyRuntimeError(e) {
    const m = String(e?.message || e);
    if (/message port closed|Receiving end does not exist|Extension context invalidated/i.test(m)) {
      return "等待伺服器太久，連線被瀏覽器中斷了。伺服器可能剛喚醒或模型較慢，請再試一次";
    }
    return m;
  }

  // ---------- 與 background 溝通 ----------
  chrome.runtime.onMessage.addListener((msg) => {
    if (msg.type !== "toggle") return;
    if (selecting) { stopSelecting(); if (panel.style.display === "none") unmount(); }
    else startSelecting();
  });

  window.__landmarkGuide = true;
})();
