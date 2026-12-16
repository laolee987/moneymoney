// -*- coding: utf-8 -*-
(() => {
  function safeStorageGet(store, key) {
    try {
      return store.getItem(key) || "";
    } catch {
      return "";
    }
  }
  function safeStorageSet(store, key, val) {
    try {
      if (val) store.setItem(key, val);
      else store.removeItem(key);
    } catch {
      // ignore storage quota/privacy errors
    }
  }
  function safeStorageRemove(store, key) {
    try {
      store.removeItem(key);
    } catch {
      // ignore
    }
  }

  const state = {
    presets: [],
    current: null,
    isOfflineBundle: false,
    activeMainTab: "overview",
    chartMode: "profit_cash",
    selectedScenario: "b2c",
    simParams: {
      necessity: 7.5,
      fatigue: 18,
      silentChurn: 22,
      toll: 15,
      cashScale: 1.0,
    },
    apiKey: "",
    tavilyKey: "",
    rememberKey: false,
  };

  const $ = (id) => document.getElementById(id);

  function fmtNum(val, digits = 1) {
    if (val === null || val === undefined || Number.isNaN(val)) return "--";
    return Number(val).toLocaleString("en-US", {
      minimumFractionDigits: digits,
      maximumFractionDigits: digits,
    });
  }

  function fmtMoneyShort(val, currency = "USD") {
    if (val === null || val === undefined || Number.isNaN(val)) return "--";
    const sign = val < 0 ? "-" : "";
    const abs = Math.abs(val);
    const prefix = currency === "JPY" ? "¥" : "$";
    if (currency === "JPY") {
      if (abs >= 1000) return `${sign}${prefix}${(abs / 100).toFixed(1)} 億`;
      return `${sign}${prefix}${abs.toFixed(0)}M`;
    }
    if (abs >= 1000) return `${sign}${prefix}${(abs / 1000).toFixed(2)}B`;
    return `${sign}${prefix}${abs.toFixed(1)}M`;
  }

  function escapeHtml(str) {
    return String(str || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function renderInlineMd(raw) {
    const parts = String(raw || "").split(/(`[^`\n]+`)/g);
    return parts
      .map((part) => {
        if (part.startsWith("`") && part.endsWith("`") && part.length >= 2) {
          return `<code>${escapeHtml(part.slice(1, -1))}</code>`;
        }
        return escapeHtml(part).replace(/\*\*([^*]+?)\*\*/g, "<strong>$1</strong>");
      })
      .join("");
  }

  function renderSafeMarkdown(mdText) {
    const lines = String(mdText || "").replace(/\r\n?/g, "\n").split("\n");
    const out = [];
    let listType = null;
    let paraBuf = [];
    let inCode = false;
    let codeBuf = [];

    const flushPara = () => {
      if (paraBuf.length) {
        out.push(`<p>${paraBuf.join("<br>")}</p>`);
        paraBuf = [];
      }
    };
    const closeList = () => {
      if (listType) {
        out.push(`</${listType}>`);
        listType = null;
      }
    };

    for (const line of lines) {
      if (line.trim().startsWith("```")) {
        flushPara();
        closeList();
        if (!inCode) {
          inCode = true;
          codeBuf = [];
        } else {
          out.push(`<pre><code>${escapeHtml(codeBuf.join("\n"))}</code></pre>`);
          inCode = false;
          codeBuf = [];
        }
        continue;
      }
      if (inCode) {
        codeBuf.push(line);
        continue;
      }

      const trimmed = line.trim();
      if (!trimmed) {
        flushPara();
        closeList();
        continue;
      }

      if (/^(-{3,}|\*{3,})$/.test(trimmed)) {
        flushPara();
        closeList();
        out.push("<hr>");
        continue;
      }

      const hMatch = trimmed.match(/^(#{1,4})\s+(.+)$/);
      if (hMatch) {
        flushPara();
        closeList();
        const tag = hMatch[1].length <= 2 ? "h3" : "h4";
        out.push(`<${tag}>${renderInlineMd(hMatch[2])}</${tag}>`);
        continue;
      }

      const bqMatch = trimmed.match(/^>\s?(.*)$/);
      if (bqMatch) {
        flushPara();
        closeList();
        out.push(`<blockquote>${renderInlineMd(bqMatch[1])}</blockquote>`);
        continue;
      }

      const ulMatch = line.match(/^\s*[-*•]\s+(.+)$/);
      if (ulMatch) {
        flushPara();
        if (listType !== "ul") {
          closeList();
          out.push("<ul>");
          listType = "ul";
        }
        out.push(`<li>${renderInlineMd(ulMatch[1])}</li>`);
        continue;
      }

      const olMatch = line.match(/^\s*\d+[.)]\s+(.+)$/);
      if (olMatch) {
        flushPara();
        if (listType !== "ol") {
          closeList();
          out.push("<ol>");
          listType = "ol";
        }
        out.push(`<li>${renderInlineMd(olMatch[1])}</li>`);
        continue;
      }

      closeList();
      paraBuf.push(renderInlineMd(trimmed));
    }

    if (inCode) {
      out.push(`<pre><code>${escapeHtml(codeBuf.join("\n"))}</code></pre>`);
    }
    flushPara();
    closeList();
    return out.join("");
  }

  async function init() {
    initApiKeyUi();
    initMethodologyModal();
    initAiDrawerUi();
    initSelectionTooltip();
    bindEvents();

    // Support zero-Python single-file offline HTML bundle seamlessly
    if (Array.isArray(window.__OFFLINE_PRESETS__)) {
      state.isOfflineBundle = true;
      state.presets = window.__OFFLINE_PRESETS__;
      $("fetchStatus").textContent = "目前為離線基準模式（已封裝 11 家審計財報與完整壓力測試）；即時 SEC 查詢與 AI 分析需於本機伺服器環境執行。";
      renderPresetPills();
      if (state.presets.length > 0) selectCompany(state.presets[0]);
      return;
    }

    try {
      const resp = await fetch("/api/presets");
      const data = await resp.json();
      state.presets = data.presets || [];
      renderPresetPills();
      if (state.presets.length > 0) {
        selectCompany(state.presets[0]);
      }
    } catch (err) {
      $("fetchStatus").textContent = "無法連線後端伺服器，請確認是否經由「啟動財務診斷系統.bat」開啟。";
      $("fetchStatus").className = "fetch-status error";
    }
  }

  function initMethodologyModal() {
    const modal = $("methodologyModal");
    if (!modal) return;
    $("btnOpenTour").addEventListener("click", () => {
      modal.classList.remove("hidden");
    });
    $("btnCloseModal").addEventListener("click", () => {
      modal.classList.add("hidden");
    });
    modal.addEventListener("click", (e) => {
      if (e.target === modal) modal.classList.add("hidden");
    });
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        modal.classList.add("hidden");
        closeAiDrawer();
      }
    });
  }

  function switchMainTab(tabName) {
    state.activeMainTab = tabName;
    document.querySelectorAll(".main-tab-btn").forEach((btn) => {
      const active = btn.dataset.mainTab === tabName;
      btn.classList.toggle("active", active);
      btn.setAttribute("aria-selected", active ? "true" : "false");
    });
    const panels = {
      overview: $("tabPanelOverview"),
      statements: $("tabPanelStatements"),
      stress: $("tabPanelStress"),
    };
    Object.entries(panels).forEach(([k, el]) => {
      if (el) el.classList.toggle("hidden", k !== tabName);
    });
    hideSelectionTooltip();
    requestAnimationFrame(() => renderVisibleTabCharts());
  }

  function renderVisibleTabCharts() {
    if (!state.current) return;
    if (state.activeMainTab === "statements") {
      renderFinChart();
    } else if (state.activeMainTab === "stress") {
      renderStressSection();
    }
  }

  function openAiDrawer() {
    $("aiDrawer").classList.add("open");
    $("aiDrawer").setAttribute("aria-hidden", "false");
    $("aiDrawerBackdrop").classList.remove("hidden");
  }

  function closeAiDrawer() {
    $("aiDrawer").classList.remove("open");
    $("aiDrawer").setAttribute("aria-hidden", "true");
    $("aiDrawerBackdrop").classList.add("hidden");
  }

  function initAiDrawerUi() {
    $("btnOpenAiDrawer").addEventListener("click", () => {
      if ($("aiDrawer").classList.contains("open")) closeAiDrawer();
      else openAiDrawer();
    });
    $("btnCloseAiDrawer").addEventListener("click", closeAiDrawer);
    $("aiDrawerBackdrop").addEventListener("click", closeAiDrawer);
    $("btnToggleKeyPanel").addEventListener("click", () => {
      const panel = $("aiKeyPanel");
      const hidden = panel.classList.toggle("hidden");
      $("btnToggleKeyPanel").textContent = hidden ? "API 金鑰設定 ▾" : "收合設定 ▴";
    });
    $("btnClearAiOutput").addEventListener("click", () => {
      $("aiOutput").className = "ai-output empty-state";
      $("aiOutput").innerHTML = "已清除分析紀錄。可點擊上方快捷分析，或反白左側畫面上任意文字點擊「問 AI」。";
    });
    $("btnClearQuote").addEventListener("click", () => {
      $("aiQuoteChip").classList.add("hidden");
      $("aiQuoteText").textContent = "";
    });
  }

  let capturedSelection = null;
  function hideSelectionTooltip() {
    const tip = $("aiSelectionTooltip");
    if (tip) tip.classList.add("hidden");
    capturedSelection = null;
  }

  function initSelectionTooltip() {
    const tip = $("aiSelectionTooltip");
    if (!tip) return;
    let isMouseDown = false;
    let pointerDownInControl = false;
    let selTimer = null;

    const inspectSelection = () => {
      if (isMouseDown || pointerDownInControl) return;
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
        hideSelectionTooltip();
        return;
      }
      const rawText = sel.toString().replace(/\s+/g, " ").trim();
      if (rawText.length < 2) {
        hideSelectionTooltip();
        return;
      }
      const anchorEl = sel.anchorNode && (sel.anchorNode.nodeType === 3 ? sel.anchorNode.parentElement : sel.anchorNode);
      const focusEl = sel.focusNode && (sel.focusNode.nodeType === 3 ? sel.focusNode.parentElement : sel.focusNode);
      const ignoreSel = "input, textarea, select, button, canvas, #aiDrawer, #aiSelectionTooltip, #methodologyModal";
      if (!anchorEl || !focusEl || anchorEl.closest(ignoreSel) || focusEl.closest(ignoreSel)) {
        hideSelectionTooltip();
        return;
      }
      if (!anchorEl.closest(".main-content")) {
        hideSelectionTooltip();
        return;
      }

      const rect = sel.getRangeAt(0).getBoundingClientRect();
      if (!rect || (rect.width === 0 && rect.height === 0)) {
        hideSelectionTooltip();
        return;
      }

      const snippet = rawText.length > 220 ? rawText.slice(0, 220) + "…" : rawText;
      const ctxCard = anchorEl.closest(".kpi-card, .alert-box, .card, .tab-panel");
      let ctxLabel = "";
      if (ctxCard) {
        const heading = ctxCard.querySelector(".kpi-label, h3, .subpanel-title");
        ctxLabel = (heading ? heading.textContent.trim() : "") || ctxCard.dataset.contextLabel || "";
      }
      capturedSelection = { text: snippet, context: ctxLabel || "財務診斷畫面" };

      const centerX = Math.max(92, Math.min(window.innerWidth - 92, rect.left + rect.width / 2));
      const placeBelow = rect.top < 56;
      const topY = placeBelow ? rect.bottom + 10 : rect.top - 10;
      tip.style.left = `${centerX}px`;
      tip.style.top = `${topY}px`;
      tip.style.transform = placeBelow ? "translate(-50%, 0)" : "translate(-50%, -100%)";
      tip.classList.remove("hidden");
    };

    tip.addEventListener("mousedown", (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (!capturedSelection) return;
      const { text, context } = capturedSelection;
      hideSelectionTooltip();
      try {
        window.getSelection().removeAllRanges();
      } catch {}

      openAiDrawer();
      $("aiQuoteText").textContent = `引用：「${text.length > 48 ? text.slice(0, 48) + "…" : text}」`;
      $("aiQuoteChip").classList.remove("hidden");
      const compName = state.current ? `${state.current.name} (${state.current.ticker})` : "目前標的";
      $("aiQuestion").value = `針對 ${compName} 在「${context}」中的「${text}」，請以財務分析師角度說明其計算邏輯、財報意義與判讀重點。`;

      if (state.isOfflineBundle) {
        showOfflineAiNotice();
      } else if ($("geminiKeyInput").value.trim() || state.apiKey) {
        askGeminiGrounded();
      } else {
        $("aiKeyPanel").classList.remove("hidden");
        $("btnToggleKeyPanel").textContent = "收合設定 ▴";
        $("aiOutput").className = "ai-output";
        $("aiOutput").innerHTML = `<p>已帶入選取內容。請於上方貼上 Google Gemini API Key 後點擊「送出分析」即可進行解析。</p>`;
        $("geminiKeyInput").focus();
      }
    });

    document.addEventListener("mousedown", (e) => {
      if (e.target.closest("#aiSelectionTooltip")) return;
      hideSelectionTooltip();
      isMouseDown = true;
      pointerDownInControl = !!e.target.closest("input, textarea, select, button, summary, canvas, .search-dropdown, #aiDrawer, #methodologyModal");
    });

    document.addEventListener("mouseup", () => {
      const wasControl = pointerDownInControl;
      isMouseDown = false;
      pointerDownInControl = false;
      if (wasControl) return;
      setTimeout(inspectSelection, 15);
    });

    document.addEventListener("selectionchange", () => {
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed || !sel.toString().trim()) {
        hideSelectionTooltip();
        return;
      }
      if (isMouseDown || pointerDownInControl) return;
      clearTimeout(selTimer);
      selTimer = setTimeout(inspectSelection, 220);
    });

    window.addEventListener("scroll", hideSelectionTooltip, { passive: true });
    window.addEventListener("resize", hideSelectionTooltip, { passive: true });
  }

  function updateAiModeBadge() {
    const badge = $("aiModeBadge");
    const dot = $("aiToggleDot");
    if (state.apiKey) {
      const scopeTxt = state.rememberKey ? "已記住於本機裝置" : "僅存於本次分頁，關閉即清除";
      badge.textContent = `已啟用 Gemini 分析（${scopeTxt}）`;
      badge.className = "ai-mode-badge online";
      if (dot) dot.className = "ai-dot online";
    } else {
      badge.textContent = "目前：未設定 API Key（僅顯示本地數據計算）";
      badge.className = "ai-mode-badge offline";
      if (dot) dot.className = "ai-dot offline";
    }
  }

  function persistKeys() {
    const gVal = $("geminiKeyInput").value.trim();
    const tVal = $("tavilyKeyInput").value.trim();
    const remember = !!$("chkRememberKey").checked;
    state.apiKey = gVal;
    state.tavilyKey = tVal;
    state.rememberKey = remember;

    if (remember) {
      safeStorageSet(localStorage, "fin_platform_gemini_key", gVal);
      safeStorageSet(localStorage, "fin_platform_tavily_key", tVal);
      safeStorageRemove(sessionStorage, "fin_platform_gemini_key");
      safeStorageRemove(sessionStorage, "fin_platform_tavily_key");
    } else {
      safeStorageRemove(localStorage, "fin_platform_gemini_key");
      safeStorageRemove(localStorage, "fin_platform_tavily_key");
      safeStorageSet(sessionStorage, "fin_platform_gemini_key", gVal);
      safeStorageSet(sessionStorage, "fin_platform_tavily_key", tVal);
    }
    updateAiModeBadge();
  }

  function clearAllKeys() {
    state.apiKey = "";
    state.tavilyKey = "";
    state.rememberKey = false;
    $("geminiKeyInput").value = "";
    $("geminiKeyInput").type = "password";
    $("tavilyKeyInput").value = "";
    $("chkRememberKey").checked = false;
    safeStorageRemove(localStorage, "fin_platform_gemini_key");
    safeStorageRemove(localStorage, "fin_platform_tavily_key");
    safeStorageRemove(sessionStorage, "fin_platform_gemini_key");
    safeStorageRemove(sessionStorage, "fin_platform_tavily_key");
    updateAiModeBadge();
  }

  function initApiKeyUi() {
    const localG = safeStorageGet(localStorage, "fin_platform_gemini_key");
    const localT = safeStorageGet(localStorage, "fin_platform_tavily_key");
    const sessG = safeStorageGet(sessionStorage, "fin_platform_gemini_key");
    const sessT = safeStorageGet(sessionStorage, "fin_platform_tavily_key");

    if (localG || localT) {
      state.apiKey = localG;
      state.tavilyKey = localT;
      state.rememberKey = true;
      $("chkRememberKey").checked = true;
    } else {
      state.apiKey = sessG;
      state.tavilyKey = sessT;
      state.rememberKey = false;
      $("chkRememberKey").checked = false;
    }

    if (state.apiKey) $("geminiKeyInput").value = state.apiKey;
    if (state.tavilyKey) $("tavilyKeyInput").value = state.tavilyKey;
    updateAiModeBadge();
  }

  function bindEvents() {
    let searchTimer = null;
    $("btnFetchSec").addEventListener("click", () => {
      clearTimeout(searchTimer);
      $("searchDropdown").classList.add("hidden");
      const val = $("tickerSearch").value.trim().toUpperCase();
      if (val) fetchLiveTicker(val);
    });

    $("tickerSearch").addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        clearTimeout(searchTimer);
        $("searchDropdown").classList.add("hidden");
        const val = $("tickerSearch").value.trim().toUpperCase();
        if (val) fetchLiveTicker(val);
      }
    });

    $("tickerSearch").addEventListener("input", () => {
      if (state.isOfflineBundle) return;
      clearTimeout(searchTimer);
      const q = $("tickerSearch").value.trim();
      if (!q) {
        $("searchDropdown").classList.add("hidden");
        return;
      }
      searchTimer = setTimeout(() => queryTickerAutocomplete(q), 180);
    });

    document.addEventListener("click", (e) => {
      if (!e.target.closest(".search-input-wrap")) {
        $("searchDropdown").classList.add("hidden");
      }
    });

    document.querySelectorAll(".main-tab-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        switchMainTab(btn.dataset.mainTab);
      });
    });

    document.querySelectorAll("#finChartTabs .tab-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        document.querySelectorAll("#finChartTabs .tab-btn").forEach((b) => b.classList.remove("active"));
        btn.classList.add("active");
        state.chartMode = btn.dataset.chartMode;
        renderFinChart();
      });
    });

    // Simple Mode Segmented Buttons -> Sync to Sliders
    document.querySelectorAll("#segScenario .seg-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        const sc = btn.dataset.scenario;
        state.selectedScenario = sc;
        if (sc === "b2b") {
          state.simParams.toll = 0;
          state.simParams.fatigue = 14;
          state.simParams.silentChurn = 12;
        } else if (sc === "b2c") {
          state.simParams.toll = 15;
          state.simParams.fatigue = 24;
          state.simParams.silentChurn = 26;
        } else if (sc === "game") {
          state.simParams.toll = 12;
          state.simParams.fatigue = 30;
          state.simParams.silentChurn = 32;
          state.simParams.necessity = 4.2;
        }
        syncSlidersFromState();
        renderStressSection();
      });
    });

    document.querySelectorAll("#segStickiness .seg-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        const st = btn.dataset.sticky;
        state.simParams.necessity = st === "high" ? 9.0 : st === "mid" ? 6.0 : 3.5;
        syncSlidersFromState();
        renderStressSection();
      });
    });

    document.querySelectorAll("#segCash .seg-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.simParams.cashScale = parseFloat(btn.dataset.cash);
        syncSlidersFromState();
        renderStressSection();
      });
    });

    const sliderBindings = [
      ["slNecessity", "necessity"],
      ["slFatigue", "fatigue"],
      ["slSilentChurn", "silentChurn"],
      ["slToll", "toll"],
      ["slCashScale", "cashScale"],
    ];

    sliderBindings.forEach(([elId, key]) => {
      $(elId).addEventListener("input", () => {
        state.simParams[key] = parseFloat($(elId).value);
        if (key === "toll") {
          if (state.simParams.toll === 0) state.selectedScenario = "b2b";
          else if (state.selectedScenario === "b2b") state.selectedScenario = "b2c";
        }
        updateSliderReadouts();
        syncSimpleActiveStates();
        renderStressSection();
      });
    });

    $("btnResetSliders").addEventListener("click", () => {
      if (state.current) {
        applyCompanyDefaultsToSliders(state.current);
        renderStressSection();
      }
    });

    $("btnToggleKey").addEventListener("click", () => {
      const inp = $("geminiKeyInput");
      inp.type = inp.type === "password" ? "text" : "password";
    });

    $("btnSaveKey").addEventListener("click", () => {
      persistKeys();
      if (state.apiKey) {
        $("aiKeyPanel").classList.add("hidden");
        $("btnToggleKeyPanel").textContent = "API 金鑰設定 ▾";
      }
    });

    $("btnClearKey").addEventListener("click", clearAllKeys);

    $("chkRememberKey").addEventListener("change", persistKeys);

    $("btnSaveTavily").addEventListener("click", persistKeys);

    document.querySelectorAll(".chip-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        $("aiQuestion").value = btn.dataset.prompt;
        $("aiQuoteChip").classList.add("hidden");
        if (state.isOfflineBundle) {
          showOfflineAiNotice();
        } else if ($("geminiKeyInput").value.trim() || state.apiKey) {
          askGeminiGrounded();
        } else {
          $("aiKeyPanel").classList.remove("hidden");
          $("btnToggleKeyPanel").textContent = "收合設定 ▴";
          $("aiOutput").className = "ai-output";
          $("aiOutput").innerHTML =
            `<p><strong style="color:#DC2626">尚未設定 Gemini API Key，系統不會編造回覆。</strong></p>` +
            `<p>請在上方貼上 Google Gemini API Key 後點擊「送出分析」；未設定金鑰時，畫面上的財務體質摘要與審計圖表仍可完整使用。</p>`;
          $("geminiKeyInput").focus();
        }
      });
    });

    addHelperButtons();
    $("aiGrip").addEventListener("pointerdown", (e) => {
      e.preventDefault();
      const grip = e.currentTarget;
      const box = $("aiQuestion");
      const startY = e.clientY;
      const startH = box.offsetHeight;
      const move = (ev) => {
        const h = startH + startY - ev.clientY;
        box.style.height = `${Math.max(72, Math.min(h, window.innerHeight * 0.5))}px`;
      };
      grip.setPointerCapture(e.pointerId);
      grip.addEventListener("pointermove", move);
      grip.addEventListener("lostpointercapture", () => grip.removeEventListener("pointermove", move), { once: true });
    });
    $("btnAskAi").addEventListener("click", () => askGeminiGrounded("explain"));
    $("btnSuggestAi").addEventListener("click", () => askGeminiGrounded("suggest"));
    $("aiQuestion").addEventListener("keydown", (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
        e.preventDefault();
        askGeminiGrounded();
      }
    });

    window.addEventListener("resize", () => {
      renderVisibleTabCharts();
    });
  }

  function showOfflineAiNotice() {
    $("aiOutput").className = "ai-output";
    $("aiOutput").innerHTML =
      `<p><strong style="color:#2563EB">目前為離線基準模式</strong></p>` +
      `<p>此單檔已封裝 11 家審計財報、異常偵測與壓力模擬。若需即時查詢 10,338 家美股 10-K 或啟用 AI 財報分析，請由「啟動財務診斷系統.bat」開啟本機伺服器版。</p>`;
  }

  async function queryTickerAutocomplete(q) {
    try {
      const resp = await fetch(`/api/search?q=${encodeURIComponent(q)}`);
      if ($("btnFetchSec").disabled) return;
      const data = await resp.json();
      const dd = $("searchDropdown");
      if (!data.results || data.results.length === 0) {
        dd.classList.add("hidden");
        return;
      }
      dd.innerHTML = data.results
        .map(
          (r) =>
            `<div class="search-option" data-tk="${escapeHtml(r.ticker)}">
              <strong>${escapeHtml(r.ticker)}</strong>
              <span>${escapeHtml(r.title)}</span>
            </div>`
        )
        .join("");
      dd.querySelectorAll(".search-option").forEach((opt) => {
        opt.addEventListener("click", () => {
          const tk = opt.dataset.tk;
          $("tickerSearch").value = tk;
          dd.classList.add("hidden");
          fetchLiveTicker(tk);
        });
      });
      dd.classList.remove("hidden");
    } catch {
      // ignore autocomplete error
    }
  }

  function friendlyError(raw, ticker) {
    const rules = [
      [/Failed to fetch|NetworkError/i, "網頁連不到本機程式。請確認黑色視窗還開著，沒開就重新雙擊啟動檔。"],
      [/429|Quota/i, "AI 免費額度用完了。請稍後或明天再試，或換一把 API Key。"],
      [/503|High Demand/i, "Google 伺服器忙碌中。請等 20 秒再按一次。"],
      [/API[ _]?key|Gemini API HTTP (400|401|403)/i, "AI 無法使用這把 API Key。請確認有完整貼上，或重新申請一把。"],
      [/Gemini/i, "AI 分析沒有成功。請稍後再按一次。"],
      [/404/, `查不到 ${ticker} 的財報資料，它可能是基金或外國公司。請改點「熱門公司」。`],
      [/us-gaap/, `${ticker} 的財報格式系統讀不懂。請改查其他公司。`],
      [/找不到美股代號/, `沒有 ${ticker} 這個美股代號。請檢查拼字，或點「熱門公司」。`],
      [/urlopen|timed out|timeout/i, "連不上資料來源。請檢查網路後再試。"],
    ];
    const hit = rules.find(([re]) => re.test(raw));
    const text = hit ? hit[1] : "發生未預期的錯誤。請再試一次。";
    return `${escapeHtml(text)}<details><summary>詳細資訊</summary>${escapeHtml(raw)}</details>`;
  }

  function addHelperButtons() {
    const reset = document.createElement("button");
    reset.type = "button";
    reset.className = "btn-secondary btn-sm";
    reset.textContent = "↺ 恢復這家公司的預設值";
    reset.addEventListener("click", () => {
      if (!state.current) return;
      applyCompanyDefaultsToSliders(state.current);
      renderStressSection();
    });
    $("jcurveChart").parentElement.before(reset);

    if (state.isOfflineBundle) return;
    const row = document.createElement("div");
    row.className = "hot-row";
    row.append("熱門公司：");
    [["INTU", "Intuit 財稅軟體"], ["ORCL", "甲骨文"], ["NFLX", "網飛"], ["NOW", "ServiceNow"], ["RBLX", "Roblox"], ["SNOW", "Snowflake"]]
      .forEach(([t, name]) => {
        const b = document.createElement("button");
        b.type = "button";
        b.className = "btn-secondary btn-sm";
        b.textContent = `${name} ${t}`;
        b.addEventListener("click", () => fetchLiveTicker(t));
        row.append(b);
      });
    $("fetchStatus").before(row);
  }

  async function fetchLiveTicker(ticker) {
    if (state.isOfflineBundle) {
      $("fetchStatus").textContent = "目前為「單檔離線展示版」，不支援現抓新美股；請點下方 11 家預載按鈕或改開 .bat 本機伺服器版。";
      $("fetchStatus").className = "fetch-status error";
      return;
    }
    $("searchDropdown").classList.add("hidden");
    $("fetchStatus").textContent = `正在向 SEC EDGAR 抓取 ${ticker} 最新 10-K 官方財報與 SIC 產業代碼...`;
    $("fetchStatus").className = "fetch-status loading";
    $("btnFetchSec").disabled = true;

    try {
      const resp = await fetch(`/api/sec/${encodeURIComponent(ticker)}?live=1`);
      const data = await resp.json();
      if (!data.ok) throw new Error(data.error || "查詢失敗");
      const sic = data.company.summary?.sic ? `｜SIC ${data.company.summary.sic}` : "";
      $("fetchStatus").textContent = `已成功載入 ${data.company.ticker} (${data.company.rows.length} 年份 10-K${sic})`;
      $("fetchStatus").className = "fetch-status";
      selectCompany(data.company, true);
    } catch (err) {
      $("fetchStatus").innerHTML = friendlyError(err.message, ticker);
      $("fetchStatus").className = "fetch-status error";
    } finally {
      $("btnFetchSec").disabled = false;
    }
  }

  function renderPresetPills() {
    const shortLabels = {
      CELSYS_3663: "Celsys",
      ADBE_2013_CASE: "Adobe (2011–16)",
      MSFT: "Microsoft",
      ADSK: "Autodesk",
      U: "Unity",
      EA: "Electronic Arts",
      TTWO: "Take-Two",
      ADBE: "Adobe",
      CRM: "Salesforce",
      DBX: "Dropbox",
      ZM: "Zoom",
    };
    if ($("watchlistCount")) {
      $("watchlistCount").textContent = String(state.presets.length);
    }
    $("presetPills").innerHTML = state.presets
      .map((p) => {
        const shortTicker = p.ticker || p.id || "";
        const cleanName = shortLabels[p.id] || p.name || shortTicker;
        return `<button class="preset-pill" type="button" data-id="${escapeHtml(p.id)}">
          <div class="wl-row-main">
            <span class="wl-ticker">${escapeHtml(shortTicker)}</span>
            <span class="wl-name">${escapeHtml(cleanName)}</span>
          </div>
          <div class="wl-cat">${escapeHtml(p.category || "")}</div>
        </button>`;
      })
      .join("");

    $("presetPills")
      .querySelectorAll(".preset-pill")
      .forEach((btn) => {
        btn.addEventListener("click", () => {
          const found = state.presets.find((p) => p.id === btn.dataset.id);
          if (found) selectCompany(found);
        });
      });
  }

  function selectCompany(company, isLiveSearch = false) {
    state.current = company;
    document.querySelectorAll(".preset-pill").forEach((b) => {
      b.classList.toggle("active", !isLiveSearch && b.dataset.id === company.id);
    });
    applyCompanyDefaultsToSliders(company);
    renderCompanyBanner();
    renderAlertsAndTable();
    renderQuantVerdict();
    renderVisibleTabCharts();

    if ($("aiDrawerCompanyBadge")) {
      $("aiDrawerCompanyBadge").textContent = company.ticker || company.id;
    }
    $("aiQuoteChip").classList.add("hidden");
    $("aiOutput").className = "ai-output empty-state";
    $("aiOutput").innerHTML = state.isOfflineBundle
      ? `離線基準模式：已載入 <strong>${escapeHtml(company.name)}</strong> 的審計財報與壓力測試數據。`
      : `已切換至 <strong>${escapeHtml(company.name)}</strong>。可點擊上方快捷分析，或反白左側畫面任何數字與指標直接提問。`;
  }

  function applyCompanyDefaultsToSliders(company) {
    const s = company.summary || {};
    const nec = s.necessity_score || 6.0;
    const isDual = company.pricing_mode === "dual_track";
    const isGame = company.pricing_mode === "b2p_dlc";
    const isSw = s.is_software_industry !== false;

    state.simParams = {
      necessity: nec,
      fatigue: nec >= 8 ? 14 : nec >= 5.5 ? 22 : 30,
      silentChurn: nec >= 8 ? 14 : nec >= 5.5 ? 24 : 34,
      toll: !isSw ? 0 : isDual ? 15 : isGame ? 12 : company.id === "CRM" ? 0 : 15,
      cashScale: 1.0,
    };
    state.selectedScenario = state.simParams.toll === 0 ? "b2b" : isGame ? "game" : "b2c";
    syncSlidersFromState();
  }

  function syncSlidersFromState() {
    $("slNecessity").value = state.simParams.necessity;
    $("slFatigue").value = state.simParams.fatigue;
    $("slSilentChurn").value = state.simParams.silentChurn;
    $("slToll").value = state.simParams.toll;
    $("slCashScale").value = state.simParams.cashScale;
    updateSliderReadouts();
    syncSimpleActiveStates();
  }

  function updateSliderReadouts() {
    const p = state.simParams;
    $("valNecessity").textContent = `${Number(p.necessity).toFixed(1)} / 10`;
    $("valFatigue").textContent = `${p.fatigue}%`;
    $("valSilentChurn").textContent = `${p.silentChurn}%`;
    $("valToll").textContent = `${p.toll}%`;
    $("valCashScale").textContent = `${Number(p.cashScale).toFixed(2)}x`;
  }

  function syncSimpleActiveStates() {
    const p = state.simParams;
    const activeScen = state.selectedScenario || (p.toll === 0 ? "b2b" : "b2c");
    document.querySelectorAll("#segScenario .seg-btn").forEach((b) => {
      b.classList.toggle("active", b.dataset.scenario === activeScen);
    });
    const activeSticky = p.necessity >= 7.5 ? "high" : p.necessity >= 5.0 ? "mid" : "low";
    document.querySelectorAll("#segStickiness .seg-btn").forEach((b) => {
      b.classList.toggle("active", b.dataset.sticky === activeSticky);
    });
    document.querySelectorAll("#segCash .seg-btn").forEach((b) => {
      const targetC = parseFloat(b.dataset.cash);
      b.classList.toggle("active", Math.abs(p.cashScale - targetC) < 0.05);
    });
  }

  function renderCompanyBanner() {
    const c = state.current;
    const s = c.summary || {};
    const cur = c.currency || "USD";

    $("compCategory").textContent = c.category || "審計財報案例";
    $("compSicBadge").textContent = s.sic
      ? `SIC ${s.sic} · ${s.is_software_industry ? "軟體與數位服務" : "非軟體業"}`
      : "軟體與數位服務";
    $("compQuadrantBadge").textContent = s.quadrant_name ? s.quadrant_name.split("（")[0] : "待評估";
    $("compSourceLink").href = c.source_url || "#";
    $("compSourceLink").textContent = `${c.source_label || "官方財報"} ↗`;

    $("compTitle").textContent = c.name || "--";
    if ($("compTickerTag")) $("compTickerTag").textContent = c.ticker || "";
    $("compNote").textContent = c.note_context || "";
    $("compUnit").textContent = c.unit_label || cur;
    $("compLatestPeriod").textContent = `最新財年：${s.latest_fy || "--"}（截至 ${s.latest_period || "--"}）`;

    if (s.is_software_industry === false) {
      $("industryWarnBanner").classList.remove("hidden");
      $("industryWarnText").textContent =
        `此公司經 SEC 分類為「${s.sic_desc || "其他實體產業"} (SIC ${s.sic})」，非軟體或訂閱服務業者。` +
        `系統已將通路抽成設為 0%，壓力模擬僅供情境對照；可開啟右側「AI 分析」查核其核心商業模式。`;
    } else {
      $("industryWarnBanner").classList.add("hidden");
    }

    $("kpiRev").textContent = fmtMoneyShort(s.revenue_m, cur);
    const latestRow = c.rows[c.rows.length - 1] || {};
    $("kpiRevSub").textContent =
      latestRow.rev_yoy !== null && latestRow.rev_yoy !== undefined
        ? `年增率 YoY ${latestRow.rev_yoy >= 0 ? "+" : ""}${latestRow.rev_yoy}%`
        : `月均營收約 ${fmtMoneyShort(s.monthly_rev_m, cur)}`;

    $("kpiOpNi").textContent = `${fmtMoneyShort(s.op_income_m, cur)} / ${fmtMoneyShort(s.net_income_m, cur)}`;
    $("kpiOpNi").className = `kpi-value ${(s.op_income_m || 0) < 0 ? "neg" : ""}`;
    $("kpiOpNiSub").textContent = `營業利益率 ${s.op_margin_pct !== null ? s.op_margin_pct + "%" : "--"}`;

    $("kpiOcf").textContent = fmtMoneyShort(s.ocf_m, cur);
    $("kpiOcf").className = `kpi-value ${(s.ocf_m || 0) < 0 ? "neg" : "pos"}`;
    const ocfRatio = latestRow.ocf_to_ni;
    $("kpiOcfSub").textContent =
      ocfRatio !== null && ocfRatio !== undefined
        ? `獲利含金量 (OCF/淨利) = ${ocfRatio}x`
        : `OCF 利潤率 ${s.ocf_margin_pct !== null ? s.ocf_margin_pct + "%" : "--"}`;

    $("kpiBuffer").textContent = s.cash_buffer_x !== null && s.cash_buffer_x !== undefined ? `${s.cash_buffer_x}x` : "--";
    $("kpiBuffer").className = `kpi-value ${(s.cash_buffer_x || 0) < 1.0 ? "neg" : "pos"}`;
    $("kpiBufferSub").textContent = `現金 ${fmtMoneyShort(s.cash_m, cur)} / 負債 ${fmtMoneyShort(s.curr_liab_m, cur)}`;

    $("kpiRunway").textContent = `${s.runway_months || "--"} 個月`;
    $("kpiRunwaySub").textContent = `月營運成本約 ${fmtMoneyShort(s.monthly_cost_m, cur)}`;
  }

  function prepCanvas(canvas) {
    const rect = canvas.parentElement.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    const w = Math.max(220, Math.floor(rect.width));
    const h = Math.max(220, Math.floor(rect.height));
    canvas.width = w * dpr;
    canvas.height = h * dpr;
    const ctx = canvas.getContext("2d");
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    return { ctx, w, h };
  }

  function renderFinChart() {
    const c = state.current;
    if (!c || !c.rows.length) return;
    const canvas = $("finChart");
    if (!canvas || canvas.offsetParent === null) return;
    const { ctx, w, h } = prepCanvas(canvas);
    ctx.clearRect(0, 0, w, h);

    const rows = c.rows;
    const mode = state.chartMode;
    const series =
      mode === "profit_cash"
        ? [
            { key: "revenue_m", label: "營業收入", color: "#CBD5E1", type: "bar" },
            { key: "op_income_m", label: "營業利益", color: "#2563EB", type: "line" },
            { key: "net_income_m", label: "稅後淨利", color: "#64748B", type: "line" },
            { key: "ocf_m", label: "營業現金流 (OCF)", color: "#059669", type: "line" },
          ]
        : [
            { key: "cash_m", label: "現金及短期投資", color: "#2563EB", type: "bar" },
            { key: "curr_liab_m", label: "流動負債", color: "#94A3B8", type: "bar" },
            { key: "def_rev_m", label: "遞延收入", color: "#059669", type: "line" },
          ];

    $("finLegend").innerHTML = series
      .map(
        (s) =>
          `<div class="legend-item"><span class="legend-swatch" style="background:${s.color}"></span>${escapeHtml(s.label)}</div>`
      )
      .join("");

    const pad = { l: 64, r: 22, t: 22, b: 34 };
    const pw = w - pad.l - pad.r;
    const ph = h - pad.t - pad.b;

    const allVals = [0];
    rows.forEach((r) => {
      series.forEach((s) => {
        if (r[s.key] !== null && r[s.key] !== undefined) allVals.push(r[s.key]);
      });
    });
    let maxV = Math.max(...allVals);
    let minV = Math.min(...allVals);
    if (maxV === minV) {
      maxV += 100;
      minV = 0;
    }
    const span = maxV - minV;
    maxV += span * 0.1;
    minV = minV < 0 ? minV - span * 0.08 : 0;

    const yPx = (v) => pad.t + ((maxV - v) / (maxV - minV)) * ph;

    ctx.strokeStyle = "#E2E8F0";
    ctx.lineWidth = 1;
    ctx.font = "11.5px Inter, Microsoft JhengHei, sans-serif";
    ctx.fillStyle = "#64748B";
    ctx.textAlign = "right";
    ctx.textBaseline = "middle";
    for (let g = 0; g <= 4; g++) {
      const val = minV + ((maxV - minV) * g) / 4;
      const y = yPx(val);
      ctx.beginPath();
      ctx.moveTo(pad.l, y);
      ctx.lineTo(w - pad.r, y);
      ctx.stroke();
      ctx.fillText(fmtMoneyShort(val, c.currency), pad.l - 7, y);
    }

    if (minV < 0) {
      ctx.strokeStyle = "#9AA3AE";
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      ctx.moveTo(pad.l, yPx(0));
      ctx.lineTo(w - pad.r, yPx(0));
      ctx.stroke();
    }

    const n = rows.length;
    const slotW = pw / n;
    const xCenter = (i) => pad.l + slotW * (i + 0.5);

    const bars = series.filter((s) => s.type === "bar");
    const bw = Math.min(28, (slotW * 0.58) / Math.max(bars.length, 1));
    bars.forEach((s, bi) => {
      ctx.fillStyle = s.color + "CC";
      rows.forEach((r, i) => {
        const v = r[s.key];
        if (v === null || v === undefined) return;
        const x = xCenter(i) - (bars.length * bw) / 2 + bi * bw;
        const y0 = yPx(0);
        const y1 = yPx(v);
        ctx.fillRect(x, Math.min(y0, y1), bw - 2, Math.max(2, Math.abs(y1 - y0)));
      });
    });

    const lines = series.filter((s) => s.type === "line");
    lines.forEach((s) => {
      ctx.strokeStyle = s.color;
      ctx.lineWidth = 2.6;
      ctx.beginPath();
      let started = false;
      rows.forEach((r, i) => {
        const v = r[s.key];
        if (v === null || v === undefined) return;
        const x = xCenter(i);
        const y = yPx(v);
        if (!started) {
          ctx.moveTo(x, y);
          started = true;
        } else {
          ctx.lineTo(x, y);
        }
      });
      ctx.stroke();

      rows.forEach((r, i) => {
        const v = r[s.key];
        if (v === null || v === undefined) return;
        const x = xCenter(i);
        const y = yPx(v);
        ctx.beginPath();
        ctx.arc(x, y, 4.2, 0, Math.PI * 2);
        ctx.fillStyle = s.color;
        ctx.fill();
        ctx.strokeStyle = "#FFFFFF";
        ctx.lineWidth = 1.5;
        ctx.stroke();
      });
    });

    ctx.fillStyle = "#0F172A";
    ctx.font = "600 12px Inter, Microsoft JhengHei, sans-serif";
    ctx.textAlign = "center";
    ctx.textBaseline = "top";
    rows.forEach((r, i) => {
      ctx.fillText(r.fy, xCenter(i), h - pad.b + 8);
    });
  }

  function renderAlertsAndTable() {
    const c = state.current;
    const alerts = c.alerts || [];
    $("alertsList").innerHTML = alerts
      .map(
        (a) =>
          `<div class="alert-box ${escapeHtml(a.severity)}">
            <div class="alert-title">${escapeHtml(a.title)}</div>
            <div class="alert-detail">${escapeHtml(a.detail)}</div>
          </div>`
      )
      .join("");

    const tbody = $("finTable").querySelector("tbody");
    tbody.innerHTML = c.rows
      .map((r) => {
        const fmtCell = (v) =>
          v === null || v === undefined
            ? `<td>--</td>`
            : `<td class="${v < 0 ? "neg" : ""}">${fmtNum(v, 1)}</td>`;
        return `<tr>
          <td><strong>${escapeHtml(r.fy)}</strong></td>
          ${fmtCell(r.revenue_m)}
          ${fmtCell(r.op_income_m)}
          ${fmtCell(r.net_income_m)}
          ${fmtCell(r.ocf_m)}
          ${fmtCell(r.cash_m)}
          ${fmtCell(r.curr_liab_m)}
          ${fmtCell(r.def_rev_m)}
        </tr>`;
      })
      .join("");
  }

  function runSimulation() {
    const c = state.current;
    const s = c.summary || {};
    const p = state.simParams;

    const cash0 = Math.max((s.cash_m || 100) * p.cashScale, 1);
    const revM = Math.max(s.monthly_rev_m || 20, 1);
    const costM = Math.max(s.monthly_cost_m || revM * 0.78, 1);
    const safetyLine = Math.max(costM * 3.0, (s.curr_liab_m || costM * 4) * 0.30);

    const nec = p.necessity / 10;
    const fat = p.fatigue / 100;
    const sil = p.silentChurn / 100;
    const toll = p.toll / 100;

    const pathA = [cash0];
    const pathB = [cash0];
    const pathC = [cash0];

    for (let m = 1; m <= 36; m++) {
      const recov = 1 - Math.exp(-m / 7.5);
      const shockBase = 0.44 + 0.18 * nec;
      const targetScale = 0.94 + 0.34 * nec;
      const cashFactorA = shockBase + (targetScale - shockBase) * recov;
      const acqDrag = 1 - 0.55 * fat * (1.28 - 0.52 * nec);
      const wave = m >= 10 ? Math.exp(-Math.pow((m - 16) / 6.5, 2)) + 0.45 * (1 / (1 + Math.exp(-(m - 15) / 3))) : 0;
      const silentHit = Math.max(0.45, 1 - sil * wave * (1.25 - 0.65 * nec));
      const netRevA = revM * cashFactorA * acqDrag * silentHit * (1 - 0.45 * toll);
      pathA.push(pathA[m - 1] + (netRevA - costM));

      const b2pPart = revM * 0.52 * (1 - 0.12 * fat) * (0.98 + 0.08 * Math.sin(m * 0.6));
      const subScale = 0.80 + (0.44 * nec + 0.08) * (1 - Math.exp(-m / 6.0));
      const subChurnDampened = Math.max(0.75, 1 - 0.25 * sil * wave * (1.1 - 0.5 * nec));
      const subPart = revM * 0.48 * subScale * subChurnDampened * (1 - 0.28 * toll);
      pathB.push(pathB[m - 1] + (b2pPart + subPart - costM));

      const cycle = 1 + 0.24 * Math.sin((m - 1) * (Math.PI / 5.2));
      const erosion = nec >= 0.7 ? 0.94 - 0.08 * (nec - 0.7) : 1.0;
      const netRevC = revM * cycle * erosion * (1 - 0.12 * toll);
      pathC.push(pathC[m - 1] + (netRevC - costM));
    }

    return { cash0, costM, safetyLine, pathA, pathB, pathC };
  }

  function renderStressSection() {
    if (!state.current) return;
    const sim = runSimulation();
    renderJCurveChart(sim);
    renderSimSummaryCards(sim);
    renderMatrixChart();
  }

  function renderJCurveChart(sim) {
    const canvas = $("jcurveChart");
    if (!canvas || canvas.offsetParent === null) return;
    const { ctx, w, h } = prepCanvas(canvas);
    ctx.clearRect(0, 0, w, h);
    const cur = state.current.currency || "USD";

    const pad = { l: 64, r: 22, t: 28, b: 36 };
    const pw = w - pad.l - pad.r;
    const ph = h - pad.t - pad.b;

    const all = [...sim.pathA, ...sim.pathB, ...sim.pathC, sim.safetyLine];
    let maxV = Math.max(...all) * 1.08;
    let minV = Math.min(...all, 0);
    if (minV < 0) minV *= 1.12;

    const xPx = (m) => pad.l + (m / 36) * pw;
    const yPx = (v) => pad.t + ((maxV - v) / Math.max(maxV - minV, 1)) * ph;

    const ySafe = yPx(sim.safetyLine);
    const yBottom = yPx(minV);
    if (yBottom > ySafe) {
      ctx.fillStyle = "rgba(220, 38, 38, 0.06)";
      ctx.fillRect(pad.l, ySafe, pw, yBottom - ySafe);
    }

    ctx.strokeStyle = "#E2E8F0";
    ctx.lineWidth = 1;
    ctx.font = "11px Inter, Microsoft JhengHei, sans-serif";
    ctx.fillStyle = "#64748B";
    ctx.textAlign = "right";
    ctx.textBaseline = "middle";
    for (let g = 0; g <= 4; g++) {
      const v = minV + ((maxV - minV) * g) / 4;
      const y = yPx(v);
      ctx.beginPath();
      ctx.moveTo(pad.l, y);
      ctx.lineTo(w - pad.r, y);
      ctx.stroke();
      ctx.fillText(fmtMoneyShort(v, cur), pad.l - 7, y);
    }

    if (minV < 0) {
      ctx.strokeStyle = "#475569";
      ctx.lineWidth = 1.1;
      ctx.beginPath();
      ctx.moveTo(pad.l, yPx(0));
      ctx.lineTo(w - pad.r, yPx(0));
      ctx.stroke();
    }

    ctx.save();
    ctx.setLineDash([6, 4]);
    ctx.strokeStyle = "#DC2626";
    ctx.lineWidth = 1.4;
    ctx.beginPath();
    ctx.moveTo(pad.l, ySafe);
    ctx.lineTo(w - pad.r, ySafe);
    ctx.stroke();
    ctx.restore();

    const safeLabel = `3 個月安全底線 (${fmtMoneyShort(sim.safetyLine, cur)})`;
    ctx.font = "600 11px Inter, Microsoft JhengHei, sans-serif";
    const safeW = ctx.measureText(safeLabel).width + 12;
    const safeLblY = Math.min(h - pad.b - 13, ySafe + 12);
    ctx.fillStyle = "rgba(254, 242, 242, 0.94)";
    ctx.fillRect(w - pad.r - safeW - 6, safeLblY - 9, safeW, 18);
    ctx.fillStyle = "#DC2626";
    ctx.textAlign = "right";
    ctx.textBaseline = "middle";
    ctx.fillText(safeLabel, w - pad.r - 12, safeLblY);

    const drawCurve = (arr, color, lw, dashed = false) => {
      ctx.save();
      if (dashed) ctx.setLineDash([4, 4]);
      ctx.strokeStyle = color;
      ctx.lineWidth = lw;
      ctx.beginPath();
      arr.forEach((v, m) => {
        const x = xPx(m);
        const y = yPx(v);
        if (m === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      });
      ctx.stroke();
      ctx.restore();
    };

    drawCurve(sim.pathC, "#64748B", 2.0, true);
    drawCurve(sim.pathA, "#DC2626", 2.6, false);
    drawCurve(sim.pathB, "#2563EB", 3.0, false);

    ctx.fillStyle = "#0F172A";
    ctx.font = "600 11.5px Inter, Microsoft JhengHei, sans-serif";
    ctx.textAlign = "center";
    ctx.textBaseline = "top";
    [0, 6, 12, 18, 24, 30, 36].forEach((m) => {
      ctx.fillText(`第${m}月`, xPx(m), h - pad.b + 8);
    });

    const lgItems = [
      { label: "方案 B：買斷與訂閱並行", color: "#2563EB" },
      { label: "方案 A：全面轉純訂閱", color: "#DC2626" },
      { label: "方案 C：維持買斷與擴充", color: "#64748B" },
    ];
    let lx = pad.l;
    let ly = 9;
    ctx.font = "600 11px Inter, Microsoft JhengHei, sans-serif";
    lgItems.forEach((it) => {
      const itemW = 19 + ctx.measureText(it.label).width + 16;
      if (lx > pad.l && lx + itemW > w - pad.r) {
        lx = pad.l;
        ly += 15;
      }
      ctx.fillStyle = it.color;
      ctx.fillRect(lx, ly - 2, 12, 4);
      ctx.fillStyle = "#0F172A";
      ctx.textAlign = "left";
      ctx.textBaseline = "middle";
      ctx.fillText(it.label, lx + 17, ly);
      lx += itemW;
    });
  }

  function renderSimSummaryCards(sim) {
    const cur = state.current.currency || "USD";
    const stats = (arr, name, clsDefault) => {
      const minVal = Math.min(...arr);
      const endVal = arr[36];
      const breached = minVal < sim.safetyLine;
      const cls = breached ? "bad" : clsDefault;
      const statusTxt =
        minVal <= 0
          ? "現金耗盡"
          : breached
          ? "低於 3 個月安全底線"
          : "高於安全底線";
      return `<div class="sim-path-card ${cls}">
        <div class="sim-path-name">${name}</div>
        <div>期間最低現金：<strong>${fmtMoneyShort(minVal, cur)}</strong></div>
        <div>第 36 月末現金：<strong>${fmtMoneyShort(endVal, cur)}</strong></div>
        <div class="sim-path-status">${statusTxt}</div>
      </div>`;
    };

    $("simSummaryCards").innerHTML =
      stats(sim.pathA, "方案 A｜全面轉純訂閱", "") +
      stats(sim.pathB, "方案 B｜買斷與訂閱並行", "good") +
      stats(sim.pathC, "方案 C｜維持買斷與擴充", "");
  }

  function renderMatrixChart() {
    const canvas = $("matrixChart");
    if (!canvas || canvas.offsetParent === null) return;
    const { ctx, w, h } = prepCanvas(canvas);
    ctx.clearRect(0, 0, w, h);

    const pad = { l: 42, r: 16, t: 16, b: 36 };
    const gw = (w - pad.l - pad.r) / 2;
    const gh = (h - pad.t - pad.b) / 2;
    const gap = 6;

    const drawQuad = (col, row, fill, border, lw, tag, title, tCol) => {
      const x = pad.l + col * (gw + gap / 2);
      const y = pad.t + row * (gh + gap / 2);
      const qw = gw - gap / 2;
      const qh = gh - gap / 2;
      ctx.fillStyle = fill;
      ctx.strokeStyle = border;
      ctx.lineWidth = lw;
      ctx.beginPath();
      ctx.roundRect(x, y, qw, qh, 6);
      ctx.fill();
      ctx.stroke();

      ctx.fillStyle = tCol;
      ctx.textAlign = "left";
      ctx.textBaseline = "top";
      const maxTxtW = Math.max(40, qw - 16);
      ctx.font = w < 380 ? "600 9.5px Inter, Microsoft JhengHei, sans-serif" : "600 10.5px Inter, Microsoft JhengHei, sans-serif";
      ctx.fillText(tag, x + 8, y + 8, maxTxtW);
      ctx.font = w < 380 ? "700 11px Inter, Microsoft JhengHei, sans-serif" : "700 12px Inter, Microsoft JhengHei, sans-serif";
      ctx.fillText(title, x + 8, y + 23, maxTxtW);
    };

    drawQuad(0, 0, "#FEF2F2", "#FECACA", 1.2, "低黏著度 × 高現金緩衝", "調漲或強制訂閱易流失", "#DC2626");
    drawQuad(1, 0, "#F8FAFC", "#CBD5E1", 1.2, "高黏著度 × 高現金緩衝", "具備純訂閱轉型條件", "#0F172A");
    drawQuad(0, 1, "#F8FAFC", "#CBD5E1", 1.2, "低黏著度 × 中低現金緩衝", "宜維持買斷與擴充內容", "#475569");
    drawQuad(1, 1, "#EFF6FF", "#2563EB", 2.0, "高黏著度 × 中低現金緩衝", "宜採買斷與訂閱並行", "#1D4ED8");

    const xMap = (score) => pad.l + ((score - 0.5) / 9.5) * (w - pad.l - pad.r);
    const yMap = (score) => h - pad.b - ((score - 0.5) / 9.5) * (h - pad.t - pad.b);

    const anchors = [
      { name: "Adobe", nx: 6.4, ny: 6.9, col: "#475569" },
      { name: "微軟 B2B", nx: 7.6, ny: 8.1, col: "#475569" },
      { name: "微軟 B2C", nx: 2.1, ny: 8.0, col: "#DC2626" },
      { name: "BMW", nx: 3.1, ny: 6.6, col: "#DC2626" },
      { name: "Celsys", nx: 7.4, ny: 3.1, col: "#2563EB" },
      { name: "買斷遊戲", nx: 2.0, ny: 3.3, col: "#475569" },
      { name: "大苑子", nx: 2.3, ny: 1.5, col: "#DC2626" },
    ];
    anchors.forEach((a) => {
      const x = xMap(a.nx);
      const y = yMap(a.ny);
      ctx.beginPath();
      ctx.arc(x, y, 4, 0, Math.PI * 2);
      ctx.fillStyle = a.col + "99";
      ctx.fill();
      ctx.font = "11px Inter, Microsoft JhengHei, sans-serif";
      ctx.fillStyle = "#64748B";
      ctx.textAlign = "left";
      ctx.textBaseline = "middle";
      ctx.fillText(a.name, x + 7, y);
    });

    const s = state.current.summary || {};
    const liveX = Math.min(9.6, Math.max(1.0, state.simParams.necessity));
    const baseBuf = s.buffer_score || 5.0;
    const liveY = Math.min(9.5, Math.max(1.0, baseBuf * Math.pow(state.simParams.cashScale, 0.72)));

    const px = xMap(liveX);
    const py = yMap(liveY);

    ctx.beginPath();
    ctx.arc(px, py, 14, 0, Math.PI * 2);
    ctx.fillStyle = "rgba(37, 99, 235, 0.16)";
    ctx.fill();
    ctx.beginPath();
    ctx.arc(px, py, 7, 0, Math.PI * 2);
    ctx.fillStyle = "#2563EB";
    ctx.fill();
    ctx.strokeStyle = "#FFFFFF";
    ctx.lineWidth = 2;
    ctx.stroke();

    const shortTk = (state.current.ticker || "").split(" ")[0];
    const badgeTxt = `目前座標: ${shortTk}`;
    ctx.font = "700 11.5px Inter, Microsoft JhengHei, sans-serif";
    const tw = ctx.measureText(badgeTxt).width + 14;
    const bx = px + tw + 16 > w - pad.r ? px - tw - 12 : px + 11;
    const by = liveY < 3.6 ? Math.max(pad.t + 6, py - 32) : py - 12;
    ctx.fillStyle = "#FFFFFF";
    ctx.strokeStyle = "#2563EB";
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.roundRect(bx, by, tw, 23, 5);
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = "#1D4ED8";
    ctx.textAlign = "left";
    ctx.textBaseline = "middle";
    ctx.fillText(badgeTxt, bx + 7, by + 11.5);

    ctx.fillStyle = "#0F172A";
    ctx.font = "600 11.5px Inter, Microsoft JhengHei, sans-serif";
    ctx.textAlign = "center";
    ctx.textBaseline = "top";
    ctx.fillText("橫軸：產品不可取代性與使用頻率（低 → 高）", pad.l + (w - pad.l - pad.r) / 2, h - 22);

    ctx.save();
    ctx.translate(16, pad.t + (h - pad.t - pad.b) / 2);
    ctx.rotate(-Math.PI / 2);
    ctx.textBaseline = "middle";
    ctx.fillText("縱軸：公司現金緩衝能力（低 → 高）", 0, 0);
    ctx.restore();

    let zoneMsg = "";
    if (liveX >= 5.5 && liveY >= 5.5) {
      zoneMsg = "高黏著度 × 高緩衝：帳上現金與產品黏著度俱足，可承受轉為純訂閱初期之遞延認列低谷。";
    } else if (liveX >= 5.5 && liveY < 5.5) {
      zoneMsg = "高黏著度 × 中低緩衝：單押純訂閱易受資金缺口衝擊，宜採買斷與訂閱並行分散現金流風險。";
    } else if (liveX < 5.5 && liveY >= 5.5) {
      zoneMsg = "低黏著度 × 高緩衝：雖現金充裕，但產品替代性較高時強制改訂閱或漲價仍易導致退訂流失。";
    } else {
      zoneMsg = "低黏著度 × 中低緩衝：宜維持買斷搭配擴充內容降低新客防備，避免強行套用訂閱制。";
    }
    $("matrixReadout").innerHTML = `<strong>模擬座標 (${liveX.toFixed(1)}, ${liveY.toFixed(1)})：</strong>${zoneMsg}`;
  }

  function renderQuantVerdict() {
    const c = state.current;
    const s = c.summary || {};
    const cur = c.currency || "USD";
    const bx = s.cash_buffer_x;
    const rw = s.runway_months;
    const dr = s.def_rev_ratio_pct;

    const liabJudge =
      bx === null || bx === undefined
        ? "流動負債欄位未揭露"
        : bx >= 2.0
        ? `為 <strong>${bx}x</strong>，屬於厚實的現金緩衝結構`
        : bx >= 1.1
        ? `為 <strong>${bx}x</strong>，處於穩健但須控管轉型期現金流之中等區間`
        : `僅 <strong>${bx}x</strong>（&lt; 1.1x），短期緩衝較緊，承受純訂閱初期認列落差之空間有限`;

    const drJudge =
      dr === null || dr === undefined
        ? "此報表未單獨拆分流動遞延收入，建議搭配現金流量表與附註檢視經常性收入比例。"
        : dr >= 35
        ? `佔營收 <strong>${dr}%</strong>，顯示公司已建立龐大預收訂閱／授權底盤。`
        : dr >= 15
        ? `佔營收 <strong>${dr}%</strong>，已具一定預收續約現金流基礎。`
        : `僅佔營收 <strong>${dr}%</strong>，多數收入仍屬當期或單次認列，全面改遞延認列將產生明顯損益過渡期。`;

    $("quantVerdictContent").innerHTML = `
      <ul>
        <li><strong>流動性與現金支撐 (${escapeHtml(s.latest_fy)})：</strong>現金儲備 ${fmtMoneyShort(s.cash_m, cur)}，流動負債覆蓋倍數 ${liabJudge}；若營業收入歸零，現有現金約可單獨支撐營業費用 <strong>${rw} 個月</strong>。</li>
        <li><strong>遞延收入結構：</strong>遞延收入 ${drJudge}</li>
        <li><strong>定價模式適配分析：</strong><span style="color:#1D4ED8;font-weight:700">${escapeHtml(s.quadrant_name)}</span> — ${escapeHtml(s.quadrant_desc)}</li>
      </ul>
    `;
  }

  async function askGeminiGrounded(mode = "explain") {
    const suggest = mode === "suggest";
    if (state.isOfflineBundle) {
      showOfflineAiNotice();
      return;
    }
    const key = $("geminiKeyInput").value.trim() || state.apiKey;
    if (!key) {
      $("aiKeyPanel").classList.remove("hidden");
      $("btnToggleKeyPanel").textContent = "收合設定 ▴";
      $("aiOutput").className = "ai-output";
      $("aiOutput").innerHTML =
        `<p><strong style="color:#DC2626">請先於上方貼上 Google Gemini API Key，才能啟用 AI 財務分析與聯網查證。</strong></p>` +
        `<p>未設定 Key 時，系統仍提供財務體質摘要、財報異常偵測與全部圖表功能。</p>`;
      $("geminiKeyInput").focus();
      return;
    }

    const q = suggest
      ? "請依此公司的財報與商業模式，獨立建議壓力測試參數並說明理由。"
      : $("aiQuestion").value.trim();
    if (!q) {
      $("aiQuestion").focus();
      return;
    }

    $("btnSuggestAi").disabled = true;
    $("btnAskAi").disabled = true;
    $("btnAskAi").textContent = "分析查證中...";
    $("aiOutput").className = "ai-output";
    $("aiOutput").innerHTML = "<p>正在鎖定官方審計數據與目前參數，並進行聯網查證分析...</p>";

    try {
      const resp = await fetch("/api/ai_verify", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          api_key: key,
          tavily_key: $("tavilyKeyInput").value.trim() || state.tavilyKey,
          company_data: state.current,
          mode,
          sim_params: suggest ? {} : state.simParams,
          question: q,
        }),
      });
      const data = await resp.json();
      if (!data.ok) throw new Error(data.error || "API 呼叫失敗");

      const formattedAnswer = renderSafeMarkdown(data.answer);

      let spHtml = "";
      if (data.suggested_params) {
        const sp = data.suggested_params;
        const rows = [
          ["necessity", "不可替代度", "/10"],
          ["fatigue", "疲勞", "%"],
          ["silentChurn", "沈默退訂", "%"],
          ["toll", "平台抽成", "%"],
        ].map(([k, label, unit]) => {
          const now = state.simParams[k];
          if (sp[k] === undefined) return `${label}：${now}${unit}（無依據，不建議）`;
          const change = Number(sp[k]) === Number(now) ? "（與目前相同）" : "";
          return `${label}：${now}${unit} → <strong>${sp[k]}${unit}</strong>${change}<br><small>${escapeHtml(sp.reasons[k])}</small>`;
        });
        spHtml =
          `<div class="apply-params-bar">` +
          `<span>AI 估計值（目前 → 建議）<br>${rows.join("<br>")}</span>` +
          `<button id="btnApplySuggested" class="btn-primary" type="button">套用並切換至壓力模擬</button>` +
          `</div>`;
      }

      let srcHtml = "";
      if (data.sources && data.sources.length > 0) {
        const safeLinks = data.sources
          .filter((s) => s && /^https?:\/\//i.test(String(s.url || "")))
          .map((s) => `<a href="${escapeHtml(s.url)}" target="_blank" rel="noopener">${escapeHtml(s.title)} ↗</a>`)
          .join("");
        if (safeLinks) {
          srcHtml =
            `<div class="sources-list"><strong>即時查證來源與官方申報（點擊核實）：</strong><br>` +
            safeLinks +
            `</div>`;
        }
      }
      $("aiOutput").innerHTML = `<div class="ai-md">${formattedAnswer}</div>${spHtml}${srcHtml}`;

      if (data.suggested_params) {
        $("btnApplySuggested").addEventListener("click", () => {
          const { reasons, ...values } = data.suggested_params;
          state.simParams = { ...state.simParams, ...values };
          state.selectedScenario =
            state.simParams.toll === 0 ? "b2b" : state.current.pricing_mode === "b2p_dlc" ? "game" : "b2c";
          syncSlidersFromState();
          switchMainTab("stress");
          renderStressSection();
          $("btnApplySuggested").textContent = "已套用至壓力測試 ✓";
          $("btnApplySuggested").disabled = true;
        });
      }
    } catch (err) {
      $("aiOutput").innerHTML = `<div style="color:#DC2626">${friendlyError(err.message, "")}</div>`;
    } finally {
      $("btnAskAi").disabled = false;
      $("btnAskAi").textContent = "送出分析";
      $("btnSuggestAi").disabled = false;
    }
  }

  document.addEventListener("DOMContentLoaded", init);
})();
