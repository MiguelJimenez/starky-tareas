"use strict";

(function () {
  const CFG_KEY = "starky_tareas_pwa_cfg_v1";
  const CACHE_KEY = "starky_tareas_pwa_cache_v1";
  const STORAGE_KEY = "starky_kanban_overrides_v1";
  const THEME_KEY = "starky_kanban_theme";
  const COPY_BTN_LABEL = "📋 Copiar orden";
  const SEND_BTN_LABEL = "🚀 Enviar a Starky";
  const POLL_DELAYS_MS = [45000, 105000, 165000];

  const MESES_CORTO = ["", "ene", "feb", "mar", "abr", "may", "jun", "jul", "ago", "sep", "oct", "nov", "dic"];
  const COLUMNS = [
    { key: "urgente", slug: "urg", label: "Urgente", dot: "var(--danger)", cls: "col-urg" },
    { key: "cuanto antes", slug: "pronto", label: "Cuanto antes", dot: "var(--warn)", cls: "col-pronto" },
    { key: "trimestre", slug: "trim", label: "Trimestre", dot: "var(--indigo)", cls: "col-trim" },
    { key: "algún día", slug: "algun", label: "Algún día", dot: "var(--primary)", cls: "col-algun" }
  ];

  let DATA = null;
  let PROJECTS = [];
  let DIARIO = [];
  let RECURRENTES = [];
  let AREA_META = {};
  const ALL_ITEMS = new Map();
  const TASKS = [];
  const expandedProjects = new Set();

  let currentTab = "kanban";
  let originFilter = "all";
  let areaFilter = "all";
  let mobileCol = "urgente";
  let expandedAll = true;
  let selectedId = null;
  let draggedId = null;
  let lastSyncMs = 0;
  let lastSyncPill = { text: "sin datos", cls: "" };
  let syncInFlight = false;
  let sendInFlight = false;
  let toastTimer = null;
  let copyTimer = null;
  let pollTimers = [];

  function getInbox() {
    return window.StarkyTareasInbox || null;
  }

  function cancelPollTimers() {
    pollTimers.forEach(t => clearTimeout(t));
    pollTimers = [];
  }

  function scheduleSyncPolls() {
    cancelPollTimers();
    const inbox = getInbox();
    if (!inbox || inbox.getQueueCounts().sent === 0) return;
    POLL_DELAYS_MS.forEach(delay => {
      const tid = setTimeout(() => {
        const cur = getInbox();
        if (!cur || cur.getQueueCounts().sent === 0) {
          cancelPollTimers();
          return;
        }
        if (document.visibilityState === "visible" && navigator.onLine) {
          sincronizarDesdeGitHub({ silencioso: true });
        }
      }, delay);
      pollTimers.push(tid);
    });
  }

  function esc(str) {
    return String(str || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function eventElement(target) {
    if (target instanceof Element) return target;
    return target && target.parentElement ? target.parentElement : null;
  }

  function areaStyle(area) {
    const raw = AREA_META[area];
    if (raw && typeof raw === "object") {
      const tone = raw.tone ? `tone-${raw.tone}` : "primary";
      return { icon: raw.icon || "🎯", cls: tone };
    }
    return { icon: "🎯", cls: "primary" };
  }

  function pillAreaJS(area) {
    if (!area) return "";
    const meta = areaStyle(area);
    return `<span class="pill ${esc(meta.cls)}">${esc(meta.icon)} ${esc(area)}</span>`;
  }

  function parseIsoLocal(iso) {
    if (!iso || !/^\d{4}-\d{2}-\d{2}$/.test(iso)) return null;
    const parts = iso.split("-").map(Number);
    return new Date(parts[0], parts[1] - 1, parts[2]);
  }

  function formatIsoLocal(dt) {
    return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, "0")}-${String(dt.getDate()).padStart(2, "0")}`;
  }

  function getHoyLocal() {
    const n = new Date();
    return new Date(n.getFullYear(), n.getMonth(), n.getDate());
  }

  function formatearFechaCortaJS(iso, hoy, margenAlerta) {
    const d = parseIsoLocal(iso);
    if (!d) return { etiqueta: "", alerta: false, diff: null };
    const margen = (margenAlerta !== undefined && margenAlerta !== null) ? Number(margenAlerta) : 7;
    const diff = Math.round((d.getTime() - hoy.getTime()) / 86400000);
    const corto = `${String(d.getDate()).padStart(2, "0")} ${MESES_CORTO[d.getMonth() + 1]}`;
    if (diff < 0) return { etiqueta: `Vencida (${corto})`, alerta: true, diff };
    if (diff === 0) return { etiqueta: `Hoy · ${corto}`, alerta: true, diff };
    if (diff === 1) return { etiqueta: `Mañana · ${corto}`, alerta: diff <= margen, diff };
    if (diff <= 7) return { etiqueta: `En ${diff} días · ${corto}`, alerta: diff <= margen, diff };
    return {
      etiqueta: d.getFullYear() !== hoy.getFullYear() ? `${corto} ${d.getFullYear()}` : corto,
      alerta: diff <= margen,
      diff
    };
  }

  function calcularStatusEfectivoJS(statusBase, diff) {
    const diasAlerta = (DATA && DATA.dias_alerta) || 7;
    if (statusBase === "hecha" || diff === null) return statusBase;
    if (diff <= 0) return "urgente";
    if (diff <= diasAlerta) return (statusBase === "algún día" || statusBase === "trimestre") ? "cuanto antes" : statusBase;
    return statusBase === "trimestre" ? "trimestre" : "algún día";
  }

  function loadJson(key, fallback) {
    try {
      const raw = localStorage.getItem(key);
      if (!raw) return fallback;
      const parsed = JSON.parse(raw);
      return parsed !== null && typeof parsed === "object" ? parsed : fallback;
    } catch (_err) {
      return fallback;
    }
  }

  function saveJson(key, val) {
    try {
      localStorage.setItem(key, JSON.stringify(val));
    } catch (_err) {}
  }

  function loadCfg() {
    const c = loadJson(CFG_KEY, {});
    return {
      repo: String(c.repo || "").trim(),
      file: String(c.file || "tablero-tareas.json").trim() || "tablero-tareas.json",
      token: String(c.token || "").trim()
    };
  }

  function loadOverrides() {
    return loadJson(STORAGE_KEY, {});
  }

  function saveOverrides(ov) {
    saveJson(STORAGE_KEY, ov);
  }

  function showToast(msg, kind) {
    const el = document.getElementById("toast");
    if (!el) return;
    el.textContent = msg;
    el.className = `toast ${kind || ""}`.trim();
    el.classList.remove("hidden");
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.add("hidden"), 3400);
  }

  function setSettingsFeedback(msg, kind) {
    const el = document.getElementById("settings-feedback");
    if (!el) return;
    if (!msg) {
      el.classList.add("hidden");
      el.textContent = "";
      return;
    }
    el.textContent = msg;
    el.className = `settings-feedback ${kind || ""}`.trim();
    el.classList.remove("hidden");
  }

  function actualizarPillSync(texto, cls) {
    const el = document.getElementById("sync-status-pill");
    if (!el) return;
    el.textContent = texto;
    el.className = `pill mono ${cls || ""}`.trim();
  }

  function validarPayloadTablero(obj) {
    if (!obj || typeof obj !== "object") return false;
    return Array.isArray(obj.tareas) && typeof obj.fecha_referencia === "string";
  }

  function cargarDatosEnMemoria(datos, meta) {
    DATA = datos;
    PROJECTS = (DATA.proyectos || []).map(p => ({ ...p, tareas: (p.tareas || []).map(t => ({ ...t })) }));
    DIARIO = (DATA.diario || []).map(d => ({ ...d }));
    RECURRENTES = (DATA.recurrentes || []).map(r => ({ ...r }));
    AREA_META = DATA.area_meta || {};

    if (expandedProjects.size === 0) {
      PROJECTS.slice(0, 3).forEach(p => expandedProjects.add(p.nombre));
    }

    const diasAlerta = Number(DATA.dias_alerta) || 7;
    const alertBadge = document.getElementById("alert-days-badge");
    if (alertBadge) alertBadge.textContent = `alerta ≤${diasAlerta}d`;
    const kpiLbl = document.getElementById("kpi-alerta-lbl");
    if (kpiLbl) kpiLbl.textContent = `≤${diasAlerta}d`;

    const setupEl = document.getElementById("setup-empty");
    const shellEl = document.getElementById("board-shell");
    if (setupEl) setupEl.classList.add("hidden");
    if (shellEl) shellEl.classList.remove("hidden");

    const gen = DATA.generado_en || DATA.fecha_referencia || "";
    if (meta && meta.offline) {
      lastSyncPill = { text: `offline · ${gen}`, cls: "warn" };
    } else if (meta && meta.source === "archivo") {
      lastSyncPill = { text: `local · ${gen}`, cls: "primary" };
    } else {
      lastSyncPill = { text: `sync · ${gen}`, cls: "ok" };
    }
    actualizarPillSync(lastSyncPill.text, lastSyncPill.cls);

    inicializarDatos();
    const inbox = getInbox();
    if (inbox && meta && meta.source === "github" && !meta.offline) {
      const rec = inbox.reconcileQueue(datos, ALL_ITEMS);
      if (rec.confirmedCount > 0) {
        showToast("✅ Cambios aplicados y sincronizados en Starky", "ok");
      }
      if (rec.expiredCount > 0) {
        showToast("⚠️ Un envío superó 10 min sin confirmación del VPS; revisa el estado de la tarea", "err");
      }
      if (rec.pendingSentCount === 0) {
        cancelPollTimers();
      }
    }
    recalcularFechasEnVivo();
    render();
  }

  function limpiarDomPrivado() {
    ["view-kanban", "view-proyectos", "view-diario", "view-recurrentes", "view-hechas", "area-filter-bar", "detail-links", "detail-status-actions", "detail-date-actions"].forEach(id => {
      const el = document.getElementById(id);
      if (el) el.innerHTML = "";
    });
    ["detail-title", "detail-meta", "detail-desc", "detail-path"].forEach(id => {
      const el = document.getElementById(id);
      if (el) el.textContent = "";
    });
    ["cfg-repo", "cfg-token", "detail-note-input"].forEach(id => {
      const el = document.getElementById(id);
      if (el) el.value = "";
    });
    const cfgFile = document.getElementById("cfg-file");
    if (cfgFile) cfgFile.value = "tablero-tareas.json";
    const search = document.getElementById("search-input");
    if (search) search.value = "";
  }

  function mostrarPantallaVacia() {
    DATA = null;
    PROJECTS = [];
    DIARIO = [];
    RECURRENTES = [];
    AREA_META = {};
    ALL_ITEMS.clear();
    TASKS.length = 0;
    expandedProjects.clear();
    selectedId = null;
    draggedId = null;
    limpiarDomPrivado();

    const setupEl = document.getElementById("setup-empty");
    const shellEl = document.getElementById("board-shell");
    if (setupEl) setupEl.classList.remove("hidden");
    if (shellEl) shellEl.classList.add("hidden");
    const hoyIso = formatIsoLocal(getHoyLocal());
    const badgeEl = document.getElementById("live-date-badge");
    if (badgeEl) badgeEl.textContent = hoyIso;
    actualizarPillSync("sin datos", "");
    ["badge-activas", "badge-proyectos", "badge-diario", "badge-rec", "badge-hechas"].forEach(id => {
      const el = document.getElementById(id);
      if (el) el.textContent = "0";
    });
    const syncBar = document.getElementById("sync-bar");
    if (syncBar) syncBar.classList.add("hidden");
  }

  function inicializarDatos() {
    if (!DATA) return;
    const diasAlerta = Number(DATA.dias_alerta) || 7;
    ALL_ITEMS.clear();
    TASKS.length = 0;

    (DATA.tareas || []).forEach(t => {
      const c = { ...t, base_status: t.status_manual || t.status, base_fecha: t.fecha_vencimiento || "" };
      ALL_ITEMS.set(c.id, c);
      TASKS.push(c);
    });

    PROJECTS.forEach(p => (p.tareas || []).forEach(pt => {
      if (!ALL_ITEMS.has(pt.id)) {
        ALL_ITEMS.set(pt.id, {
          id: pt.id,
          titulo: pt.titulo,
          status: "algún día",
          base_status: "algún día",
          origen_tipo: "proyecto",
          proyecto: p.nombre,
          fecha_vencimiento: pt.fecha_vencimiento || "",
          base_fecha: pt.fecha_vencimiento || "",
          fecha_etiqueta: pt.fecha_etiqueta || "",
          alerta: !!pt.alerta,
          dias_restantes: pt.dias_restantes,
          creada: "",
          nota: `Tarea del proyecto '${p.nombre}'.`,
          resumen: "",
          area: pt.area || "",
          enlaces: pt.enlaces || [p.nombre],
          ruta_relativa: pt.ruta_relativa,
          solo_tab_origen: true
        });
      }
    }));

    DIARIO.forEach(d => {
      if (!ALL_ITEMS.has(d.id)) {
        ALL_ITEMS.set(d.id, {
          id: d.id,
          titulo: d.titulo,
          status: "algún día",
          base_status: "algún día",
          origen_tipo: "diario",
          proyecto: `Diario ${d.diario}`,
          fecha_vencimiento: d.fecha_vencimiento || "",
          base_fecha: d.fecha_vencimiento || "",
          fecha_etiqueta: d.fecha_etiqueta || "",
          alerta: !!d.alerta,
          dias_restantes: d.dias_restantes,
          creada: d.diario,
          nota: `Pendiente en la nota de diario ${d.diario}.`,
          resumen: "",
          area: d.area || "",
          enlaces: d.enlaces || [d.diario],
          ruta_relativa: d.ruta_relativa,
          solo_tab_origen: true
        });
      }
    });

    RECURRENTES.forEach(r => {
      const alertaRec = (r.dias_alerta !== undefined && r.dias_alerta !== null) ? Number(r.dias_alerta) : diasAlerta;
      if (r.id && !ALL_ITEMS.has(r.id)) {
        ALL_ITEMS.set(r.id, {
          id: r.id,
          titulo: r.titulo,
          status: "algún día",
          base_status: "algún día",
          origen_tipo: "recurrente",
          proyecto: `Recurrente · ${r.frecuencia || "Periódica"}`,
          fecha_vencimiento: r.fecha_iso || "",
          base_fecha: r.fecha_iso || "",
          fecha_etiqueta: r.fecha_etiqueta || "",
          alerta: false,
          dias_restantes: r.dias_restantes,
          creada: "",
          nota: `Tarea recurrente (${r.frecuencia || "Periódica"}${r.regla_recurrencia ? " · regla " + r.regla_recurrencia : ""}).${alertaRec !== diasAlerta ? " Aviso anticipado: " + alertaRec + " días." : ""}${r.detalle ? " " + r.detalle : ""}`,
          resumen: "",
          area: r.area || "",
          enlaces: r.enlaces || ["RECURRENTES"],
          ruta_relativa: r.ruta_relativa || "020 PROYECTOS/RECURRENTES.md",
          solo_tab_origen: true,
          regla_recurrencia: r.regla_recurrencia || "",
          modo_recurrencia: r.modo_recurrencia || "fija",
          dias_alerta_item: alertaRec
        });
      }
    });
  }

  function recalcularFechasEnVivo() {
    if (!DATA) return;
    const diasAlerta = Number(DATA.dias_alerta) || 7;
    const hoy = getHoyLocal();
    const hoyIso = formatIsoLocal(hoy);
    const badgeEl = document.getElementById("live-date-badge");
    if (badgeEl) badgeEl.textContent = hoyIso === DATA.fecha_referencia ? hoyIso : `Hoy ${hoyIso}`;

    const ov = loadOverrides();
    let ovChanged = false;
    Object.keys(ov).forEach(id => {
      const item = ALL_ITEMS.get(id);
      const entry = ov[id];
      if (!item) {
        if (entry.status === "hecha") {
          delete ov[id];
          ovChanged = true;
        }
        return;
      }
      const hasNota = Boolean(entry.nota && String(entry.nota).trim());
      const sameStatus = !entry.status || entry.status === item.base_status;
      const sameDate = entry.fecha === undefined || entry.fecha === item.base_fecha;
      const recAvanzada = item.origen_tipo === "recurrente" && entry.status === "hecha" && entry.base_fecha && item.base_fecha !== entry.base_fecha;
      const yaHechaIgual = item.base_status === "hecha" && (!entry.status || entry.status === "hecha") && !hasNota && sameDate;
      if (yaHechaIgual || recAvanzada || (!hasNota && sameStatus && sameDate)) {
        delete ov[id];
        ovChanged = true;
      }
    });
    if (ovChanged) saveOverrides(ov);

    // Capas en orden determinista: DATA < sync_queue (antiguo->nuevo) < overrides (borrador)
    const queueLayers = new Map();
    const inbox = getInbox();
    if (inbox) {
      inbox.loadQueue().forEach(qEntry => {
        if (!qEntry || !qEntry.items) return;
        const st = qEntry.state === "queued" ? "queued" : "sent";
        Object.entries(qEntry.items).forEach(([id, entry]) => {
          const prev = queueLayers.get(id) || {};
          queueLayers.set(id, { ...prev, ...entry, _sync_state: st });
        });
      });
    }

    ALL_ITEMS.forEach(item => {
      const qEntry = queueLayers.get(item.id);
      const ovEntry = ov[item.id];
      const entry = ovEntry ? { ...(qEntry || {}), ...ovEntry } : qEntry;
      const margen = (item.dias_alerta_item !== undefined && item.dias_alerta_item !== null) ? Number(item.dias_alerta_item) : diasAlerta;
      item.has_override = Boolean(ovEntry);
      item.sync_state = ovEntry ? "local" : (qEntry ? qEntry._sync_state : "");
      item.local_nota = (entry && entry.nota) ? String(entry.nota).trim() : "";
      const effDate = entry && entry.fecha !== undefined ? entry.fecha : item.base_fecha;
      item.fecha_vencimiento = effDate;
      if (effDate) {
        const info = formatearFechaCortaJS(effDate, hoy, margen);
        item.dias_restantes = info.diff;
        item.fecha_etiqueta = info.etiqueta;
        item.alerta = info.alerta;
      } else {
        item.dias_restantes = null;
        item.fecha_etiqueta = "";
        item.alerta = false;
      }
      if (entry && entry.status) {
        item.status = entry.status;
      } else if (item.origen_tipo !== "personal" && !effDate) {
        item.status = "algún día";
      } else if (item.origen_tipo === "recurrente" && item.dias_restantes !== null && item.dias_restantes <= margen) {
        item.status = item.dias_restantes <= 0 ? "urgente" : "cuanto antes";
      } else {
        item.status = calcularStatusEfectivoJS(item.base_status, item.dias_restantes);
      }
      if (item.solo_tab_origen) {
        const entra = (item.dias_restantes !== null && item.dias_restantes <= margen) || Boolean(entry && entry.status === "hecha");
        const idx = TASKS.findIndex(t => t.id === item.id);
        if (entra && idx === -1) {
          if (!entry) item.status = item.dias_restantes <= 0 ? "urgente" : "cuanto antes";
          TASKS.push(item);
        } else if (!entra && idx !== -1) {
          TASKS.splice(idx, 1);
        }
      }
    });

    PROJECTS.forEach(p => (p.tareas || []).forEach(pt => {
      const m = ALL_ITEMS.get(pt.id);
      if (m) {
        pt.fecha_vencimiento = m.fecha_vencimiento;
        pt.fecha_etiqueta = m.fecha_etiqueta;
        pt.dias_restantes = m.dias_restantes;
        pt.en_kanban = m.dias_restantes !== null && m.dias_restantes <= diasAlerta;
        pt.hecha_local = m.status === "hecha";
      }
    }));

    DIARIO.forEach(d => {
      const m = ALL_ITEMS.get(d.id);
      if (m) {
        d.fecha_vencimiento = m.fecha_vencimiento;
        d.fecha_etiqueta = m.fecha_etiqueta;
        d.dias_restantes = m.dias_restantes;
        d.en_kanban = m.dias_restantes !== null && m.dias_restantes <= diasAlerta;
        d.hecha_local = m.status === "hecha";
      }
    });

    RECURRENTES.forEach(r => {
      const m = r.id ? ALL_ITEMS.get(r.id) : null;
      const alertaRec = (r.dias_alerta !== undefined && r.dias_alerta !== null) ? Number(r.dias_alerta) : diasAlerta;
      if (m) {
        r.fecha_iso = m.fecha_vencimiento;
        r.dias_restantes = m.dias_restantes;
        r.fecha_etiqueta = m.fecha_etiqueta;
        r.en_kanban = m.dias_restantes !== null && m.dias_restantes <= alertaRec;
        r.hecha_local = m.status === "hecha";
      } else if (r.fecha_iso) {
        const info = formatearFechaCortaJS(r.fecha_iso, hoy, alertaRec);
        r.dias_restantes = info.diff;
        r.fecha_etiqueta = info.etiqueta;
      }
    });
  }

  function isItemInFlight(item) {
    return Boolean(item && (item.sync_state === "sent" || item.sync_state === "queued"));
  }

  function applyOverride(id, changes) {
    const item = ALL_ITEMS.get(id);
    if (!item) return;
    if (isItemInFlight(item)) {
      showToast("⏳ Esta tarea ya está en camino a Starky; espera confirmación (~2 min)", "ok");
      return;
    }
    const ov = loadOverrides();
    ov[id] = {
      ...(ov[id] || {
        titulo: item.titulo,
        ruta_relativa: item.ruta_relativa,
        origen_tipo: item.origen_tipo,
        base_fecha: item.base_fecha
      }),
      ...changes,
      ts: new Date().toISOString()
    };
    saveOverrides(ov);
    recalcularFechasEnVivo();
    render();
    if (selectedId === id) openDetail(id);
  }

  function toggleDoneQuick(event, id) {
    event.stopPropagation();
    const item = ALL_ITEMS.get(id);
    if (!item) return;
    if (isItemInFlight(item)) {
      showToast("⏳ Cambio ya enviado a Starky; sincronizando (~2 min)", "ok");
      return;
    }
    if (item.status === "hecha") {
      const ov = loadOverrides();
      delete ov[id];
      saveOverrides(ov);
      recalcularFechasEnVivo();
      render();
      if (selectedId === id) openDetail(id);
      return;
    }
    applyOverride(id, { status: "hecha" });
  }

  function aplazarItem(id, modo) {
    const item = ALL_ITEMS.get(id);
    if (!item) return;
    if (isItemInFlight(item)) {
      showToast("⏳ Esta tarea ya está en camino a Starky; espera confirmación (~2 min)", "ok");
      return;
    }
    const hoy = getHoyLocal();
    if (modo === "sin_fecha") {
      if (item.origen_tipo === "recurrente") return;
      if (item.origen_tipo !== "personal") {
        const ov = loadOverrides();
        if (ov[id]) { delete ov[id].status; saveOverrides(ov); }
        applyOverride(id, { fecha: "" });
        return;
      }
      applyOverride(id, { fecha: "", status: "algún día" });
      return;
    }
    const dias = modo === "manana" ? 1 : (modo === "semana" ? 7 : 30);
    const target = new Date(hoy.getFullYear(), hoy.getMonth(), hoy.getDate() + dias);
    const isoTarget = formatIsoLocal(target);
    if (item.origen_tipo !== "personal") {
      const ov = loadOverrides();
      if (ov[id]) { delete ov[id].status; saveOverrides(ov); }
      applyOverride(id, { fecha: isoTarget });
      return;
    }
    const margen = (item.dias_alerta_item !== undefined && item.dias_alerta_item !== null)
      ? Number(item.dias_alerta_item)
      : ((DATA && Number(DATA.dias_alerta)) || 7);
    const destStatus = dias <= margen ? "cuanto antes" : (modo === "mes" ? "trimestre" : "algún día");
    applyOverride(id, { fecha: isoTarget, status: destStatus });
  }

  function guardarNotaDetalle() {
    if (!selectedId) return;
    const item = ALL_ITEMS.get(selectedId);
    if (!item || item.origen_tipo !== "personal") return;
    if (isItemInFlight(item)) {
      showToast("⏳ Esta tarea ya está en camino a Starky; espera confirmación (~2 min)", "ok");
      return;
    }
    const inp = document.getElementById("detail-note-input");
    const nota = inp ? inp.value.trim().slice(0, 500) : "";
    if (!nota) {
      const ov = loadOverrides();
      if (ov[selectedId]) {
        delete ov[selectedId].nota;
        saveOverrides(ov);
        recalcularFechasEnVivo();
        render();
        openDetail(selectedId);
      }
      return;
    }
    applyOverride(selectedId, { nota });
    showToast("📝 Nota guardada en el cambio local", "ok");
  }

  function resetItemOverride() {
    if (!selectedId) return;
    const ov = loadOverrides();
    delete ov[selectedId];
    saveOverrides(ov);
    recalcularFechasEnVivo();
    render();
    openDetail(selectedId);
  }

  function limpiarTodosOverrides() {
    const ovCount = Object.keys(loadOverrides()).length;
    if (ovCount > 0) {
      saveOverrides({});
    } else {
      const inbox = getInbox();
      if (inbox) inbox.discardQueuedOnly();
    }
    inicializarDatos();
    recalcularFechasEnVivo();
    closeDetail();
    render();
  }

  async function enviarCambiosAStarky() {
    const inbox = getInbox();
    if (!inbox || sendInFlight) return;
    const ov = loadOverrides();
    if (!Object.keys(ov).length) return;

    const cfg = loadCfg();
    if (!cfg.repo || !cfg.token) {
      openSettings();
      setSettingsFeedback("Configura tu repositorio privado y token con permiso Contents: Read and write para enviar directo.", "err");
      return;
    }

    sendInFlight = true;
    const btn = document.getElementById("btn-send-starky");
    if (btn) {
      btn.disabled = true;
      btn.textContent = "⏳ Enviando…";
    }

    try {
      const fechaCliente = formatIsoLocal(getHoyLocal());
      const res = await inbox.enqueueAndSend(cfg, ov, ALL_ITEMS, fechaCliente);
      if (res.status === "sent") {
        saveOverrides({});
        closeDetail();
        recalcularFechasEnVivo();
        render();
        showToast(`🚀 Enviado a Starky (${res.count}) · se aplicará en ≤ 2 min`, "ok");
        scheduleSyncPolls();
        if (inbox.getQueueCounts().queued > 0) {
          reintentarColaPendiente(true);
        }
      } else if (res.status === "queued") {
        saveOverrides({});
        closeDetail();
        recalcularFechasEnVivo();
        render();
        showToast("📶 Sin conexión: guardado en cola y se enviará al volver la red", "ok");
      } else if (res.status === "unconfigured") {
        openSettings();
        setSettingsFeedback(res.error, "err");
      } else if (res.status === "error") {
        showToast(`⚠️ ${res.error}`, "err");
      }
    } finally {
      sendInFlight = false;
      if (btn) {
        btn.disabled = false;
        btn.textContent = SEND_BTN_LABEL;
      }
    }
  }

  async function reintentarColaPendiente(silencioso) {
    const inbox = getInbox();
    if (!inbox) return;
    const before = inbox.getQueueCounts();
    if (before.queued === 0) return;

    const btn = document.getElementById("btn-retry-queue");
    if (btn) {
      btn.disabled = true;
      btn.textContent = "⏳ Reintentando…";
    }
    try {
      const res = await inbox.flushQueue(loadCfg());
      recalcularFechasEnVivo();
      render();
      if (res.sent > 0) {
        showToast(`🚀 Cola enviada a Starky (${res.sent} lote${res.sent === 1 ? "" : "s"}) · ≤ 2 min`, "ok");
        scheduleSyncPolls();
      } else if (!silencioso && res.error) {
        showToast(`⚠️ ${res.error}`, "err");
      }
    } finally {
      if (btn) {
        btn.disabled = false;
        btn.textContent = "📶 Reintentar cola";
      }
    }
  }

  async function copiarCambiosParaStarky() {
    const ov = loadOverrides();
    const ids = Object.keys(ov);
    if (!ids.length) return;
    const lineas = ["Starky, actualiza estas tareas del tablero (y sincroniza diario + Drive + Google Calendar):"];
    ids.forEach(id => {
      const e = ov[id];
      const partes = [];
      if (e.status === "hecha") {
        partes.push(e.origen_tipo === "recurrente" ? "marcar como HECHA (y avanzar al siguiente ciclo)" : "marcar como HECHA");
      } else if (e.status && e.origen_tipo === "personal") {
        partes.push(`pasar a "${e.status}"`);
      }
      if (e.fecha !== undefined) {
        partes.push(
          e.fecha
            ? (e.origen_tipo === "recurrente" ? `aplazar a nueva fecha: ${e.fecha}` : `nueva fecha due: ${e.fecha}`)
            : "quitar fecha de vencimiento"
        );
      }
      if (!partes.length && e.nota) {
        partes.push("añadir nota de actualización");
      }
      const notaTxt = e.nota && String(e.nota).trim() ? ` — Nota: "${String(e.nota).trim()}"` : "";
      lineas.push(`- ${partes.join(" y ")}: "${e.titulo}" (${e.ruta_relativa})${notaTxt}`);
    });
    const texto = lineas.join("\n");
    const btn = document.getElementById("btn-copy-starky");
    let copiado = false;
    if (navigator.clipboard && navigator.clipboard.writeText) {
      try {
        await navigator.clipboard.writeText(texto);
        copiado = true;
      } catch (_err) {
        copiado = false;
      }
    }
    if (btn) {
      btn.textContent = copiado ? "✅ ¡Copiado!" : "⚠️ Sin permiso portapapeles";
      if (copyTimer) clearTimeout(copyTimer);
      copyTimer = setTimeout(() => { btn.textContent = COPY_BTN_LABEL; }, 2600);
    }
    if (!copiado) showToast("⚠️ El navegador bloqueó el portapapeles", "err");
  }

  function setTab(tab) {
    currentTab = tab;
    ["kanban", "proyectos", "diario", "recurrentes", "hechas"].forEach(t => {
      const btn = document.getElementById("tab-" + t);
      const view = document.getElementById("view-" + t);
      if (btn) btn.classList.toggle("active", t === tab);
      if (view) view.classList.toggle("hidden", t !== tab);
    });
    const toolbar = document.getElementById("kanban-toolbar");
    if (toolbar) toolbar.classList.toggle("hidden", tab !== "kanban");
    render();
  }

  function setMobileCol(colKey) { mobileCol = colKey; render(); }
  function setOriginFilter(orig) { originFilter = orig; render(); }
  function setAreaFilter(area) { areaFilter = area; render(); }
  function toggleExpand() { expandedAll = !expandedAll; render(); }
  function toggleProject(n) {
    if (expandedProjects.has(n)) expandedProjects.delete(n);
    else expandedProjects.add(n);
    render();
  }

  function onDragStart(ev, id) {
    draggedId = id;
    if (ev.dataTransfer) ev.dataTransfer.setData("text/plain", id);
  }

  function openDetail(id) {
    const item = ALL_ITEMS.get(id);
    if (!item) return;
    selectedId = id;
    const orig = item.origen_tipo === "proyecto"
      ? `Proyecto · ${item.proyecto}`
      : ((item.origen_tipo === "diario" || item.origen_tipo === "recurrente") ? item.proyecto : "Tarea personal");
    const areaTxt = item.area ? ` · ${item.area}` : "";
    document.getElementById("detail-title").textContent = item.titulo;
    document.getElementById("detail-meta").textContent = `${orig}${areaTxt} · columna: ${item.status}${item.fecha_vencimiento ? " · fecha: " + item.fecha_vencimiento : ""}`;
    document.getElementById("detail-desc").textContent = item.nota || item.titulo;
    document.getElementById("detail-path").textContent = item.ruta_relativa || "";
    document.getElementById("detail-links").innerHTML = pillAreaJS(item.area)
      + (item.enlaces || []).map(l => `<span class="pill">[[${esc(l)}]]</span>`).join("");

    const statusBtns = item.origen_tipo === "personal"
      ? [
          { k: "urgente", l: "🔴 Urgente" },
          { k: "cuanto antes", l: "🟡 Cuanto antes" },
          { k: "trimestre", l: "🟣 Trimestre" },
          { k: "algún día", l: "🔵 Algún día" },
          { k: "hecha", l: "✅ Completada" }
        ]
      : [
          { k: "hecha", l: item.origen_tipo === "recurrente" ? "✅ Completar ciclo actual" : "✅ Completada" }
        ];
    document.getElementById("detail-status-actions").innerHTML = statusBtns
      .map(b => `<button type="button" data-ov-status="${esc(b.k)}" class="act-btn ${item.status === b.k ? "active" : ""}">${b.l}</button>`)
      .join("");

    const sinFechaBtn = item.origen_tipo === "recurrente"
      ? ""
      : `<button type="button" data-aplazar="sin_fecha" class="act-btn">💤 Sin fecha (Algún día)</button>`;
    document.getElementById("detail-date-actions").innerHTML = `
      <button type="button" data-aplazar="manana" class="act-btn">⏭️ Mañana (+1d)</button>
      <button type="button" data-aplazar="semana" class="act-btn">📅 En 1 semana (+7d)</button>
      <button type="button" data-aplazar="mes" class="act-btn">🗓️ Próximo mes${item.origen_tipo === "personal" ? " (Trimestre)" : " (+30d)"}</button>
      ${sinFechaBtn}
    `;

    const noteWrap = document.getElementById("detail-note-wrap");
    const noteInput = document.getElementById("detail-note-input");
    const btnSaveNote = document.getElementById("btn-save-note");
    if (noteWrap && noteInput) {
      const esPersonal = item.origen_tipo === "personal";
      const enVuelo = isItemInFlight(item);
      noteWrap.classList.toggle("hidden", !esPersonal);
      if (esPersonal) {
        noteInput.value = item.local_nota || "";
        noteInput.disabled = enVuelo;
        if (btnSaveNote) btnSaveNote.disabled = enVuelo;
      }
    }

    document.getElementById("detail-reset-btn").classList.toggle("hidden", !item.has_override);
    document.getElementById("detail-backdrop").classList.remove("hidden");
    render();
  }

  function closeDetail() {
    selectedId = null;
    const el = document.getElementById("detail-backdrop");
    if (el) el.classList.add("hidden");
    if (DATA) render();
  }

  function openSettings() {
    const cfg = loadCfg();
    document.getElementById("cfg-repo").value = cfg.repo;
    document.getElementById("cfg-file").value = cfg.file;
    document.getElementById("cfg-token").value = cfg.token;
    setSettingsFeedback("", "");
    document.getElementById("settings-backdrop").classList.remove("hidden");
  }

  function closeSettings() {
    document.getElementById("settings-backdrop").classList.add("hidden");
  }

  function esHoyOVencida(t) {
    return t.status !== "hecha" && (t.status === "urgente" || (t.dias_restantes !== null && t.dias_restantes <= 0));
  }

  function renderAreaFilters(activas) {
    const bar = document.getElementById("area-filter-bar");
    if (!bar) return;
    const counts = new Map();
    activas.forEach(t => { if (t.area) counts.set(t.area, (counts.get(t.area) || 0) + 1); });
    if (counts.size === 0) {
      bar.innerHTML = "";
      return;
    }
    if (areaFilter !== "all" && !counts.has(areaFilter)) areaFilter = "all";
    const chips = [
      `<span class="area-lbl">Área:</span>`,
      `<button type="button" data-area="all" class="flt-btn ${areaFilter === "all" ? "active" : ""}">Todas</button>`
    ];
    Array.from(counts.entries())
      .sort((a, b) => b[1] - a[1])
      .forEach(([area, cnt]) => {
        const meta = areaStyle(area);
        chips.push(
          `<button type="button" data-area="${esc(area)}" class="flt-btn ${areaFilter === area ? "active" : ""}">${esc(meta.icon)} ${esc(area)} <span class="mono">${Number(cnt) || 0}</span></button>`
        );
      });
    bar.innerHTML = chips.join("");
  }

  function render() {
    if (!DATA) return;
    const q = (document.getElementById("search-input").value || "").toLowerCase().trim();
    ["hoy", "all", "personal", "proyecto", "diario", "recurrente"].forEach(k => {
      const el = document.getElementById("flt-" + k);
      if (el) el.classList.toggle("active", k === originFilter);
    });
    const expBtn = document.getElementById("btn-expand");
    if (expBtn) expBtn.textContent = expandedAll ? "Modo compacto" : "Ver todas sin scroll";

    const mobNav = document.getElementById("mobile-col-nav");
    if (mobNav) mobNav.classList.toggle("hidden", currentTab !== "kanban" || originFilter === "hoy");

    const activas = TASKS.filter(t => t.status !== "hecha");
    const countsByCol = {
      urgente: activas.filter(t => t.status === "urgente").length,
      "cuanto antes": activas.filter(t => t.status === "cuanto antes").length,
      trimestre: activas.filter(t => t.status === "trimestre").length,
      "algún día": activas.filter(t => t.status === "algún día").length
    };
    const hoyCount = activas.filter(esHoyOVencida).length;
    const hechasList = Array.from(ALL_ITEMS.values()).filter(t => t.status === "hecha");
    const openProj = PROJECTS.reduce((acc, p) => acc + (p.tareas || []).filter(t => !t.hecha_local).length, 0);
    const openDiario = DIARIO.filter(d => !d.hecha_local).length;

    document.getElementById("badge-activas").textContent = activas.length;
    document.getElementById("badge-proyectos").textContent = openProj;
    document.getElementById("badge-diario").textContent = openDiario;
    document.getElementById("badge-rec").textContent = RECURRENTES.length;
    document.getElementById("badge-hechas").textContent = hechasList.length;
    document.getElementById("count-hoy").textContent = hoyCount;

    COLUMNS.forEach(c => {
      const btn = document.getElementById("mcol-" + c.slug);
      const cnt = document.getElementById("mcount-" + c.slug);
      if (btn) btn.classList.toggle("active", c.key === mobileCol);
      if (cnt) cnt.textContent = countsByCol[c.key];
    });

    document.getElementById("kpi-urg").textContent = countsByCol.urgente;
    document.getElementById("kpi-pronto").textContent = countsByCol["cuanto antes"];
    document.getElementById("kpi-trim").textContent = countsByCol.trimestre;
    document.getElementById("kpi-algun").textContent = countsByCol["algún día"];
    document.getElementById("kpi-proj").textContent = `${PROJECTS.length} (${openProj})`;

    renderAreaFilters(activas);

    const filtered = activas.filter(t => {
      if (q && !(
        t.titulo.toLowerCase().includes(q)
        || (t.nota || "").toLowerCase().includes(q)
        || (t.proyecto || "").toLowerCase().includes(q)
        || (t.area || "").toLowerCase().includes(q)
      )) return false;
      if (areaFilter !== "all" && t.area !== areaFilter) return false;
      if (originFilter === "hoy") return esHoyOVencida(t);
      return originFilter === "all" || t.origen_tipo === originFilter;
    });

    const listCls = expandedAll ? "col-list" : "col-list compact";
    const colsVisibles = originFilter === "hoy" ? COLUMNS.filter(c => c.key === "urgente") : COLUMNS;
    document.getElementById("view-kanban").innerHTML = colsVisibles.map(col => {
      const items = filtered.filter(t => t.status === col.key);
      const cards = items.length === 0
        ? `<div class="empty-box">Sin tareas en ${esc(col.label)}</div>`
        : items.map(t => {
            const areaPill = pillAreaJS(t.area);
            const origPill = t.origen_tipo === "proyecto"
              ? `<span class="pill primary">${esc(t.proyecto)}</span>`
              : (t.origen_tipo === "diario"
                ? `<span class="pill">${esc(t.proyecto)}</span>`
                : (t.origen_tipo === "recurrente"
                  ? `<span class="pill indigo">🔁 ${esc((t.proyecto || "Recurrente").replace(/^Recurrente · /, ""))}</span>`
                  : ""));
            const dateCls = t.dias_restantes !== null && t.dias_restantes <= 0 ? "danger" : (t.alerta ? "warn" : "");
            const datePill = t.fecha_etiqueta ? `<span class="pill mono ${dateCls}">${esc(t.fecha_etiqueta)}</span>` : "";
            const ovPill = t.sync_state === "local"
              ? `<span class="pill primary">⏳ Local${t.local_nota ? " 📝" : ""}</span>`
              : (t.sync_state === "sent"
                ? `<span class="pill ok">📤 Enviado</span>`
                : (t.sync_state === "queued" ? `<span class="pill warn">📶 En cola</span>` : ""));
            const resHtml = t.resumen ? `<div class="card-summary">${esc(t.resumen)}</div>` : "";
            return `<div draggable="${t.origen_tipo === "personal" && !isItemInFlight(t) ? "true" : "false"}" data-task-id="${esc(t.id)}" class="task-card ${selectedId === t.id ? "selected" : ""} ${t.sync_state ? "has-override" : ""}">
              <button type="button" data-done-id="${esc(t.id)}" class="chk-btn" title="Marcar completada">✓</button>
              <div class="card-body">
                <div class="card-title">${esc(t.titulo)}</div>
                ${resHtml}
                ${(areaPill || origPill || datePill || ovPill) ? `<div class="card-meta">${areaPill}${origPill}${datePill}${ovPill}</div>` : ""}
              </div>
            </div>`;
          }).join("");
      const hideMob = originFilter !== "hoy" && col.key !== mobileCol ? "mobile-hidden" : "";
      return `<div class="kanban-col ${col.cls} ${hideMob}" data-drop-col="${esc(col.key)}">
        <div class="col-head"><div class="col-head-lbl"><span class="dot" style="background:${col.dot}"></span><span>${esc(col.label)}</span></div><span class="mono col-count">${items.length}</span></div>
        <div class="${listCls}">${cards}</div>
      </div>`;
    }).join("");

    const fProjs = PROJECTS
      .map(p => ({ ...p, tareas: (p.tareas || []).filter(t => !t.hecha_local && (!q || t.titulo.toLowerCase().includes(q) || p.nombre.toLowerCase().includes(q))) }))
      .filter(p => p.tareas.length > 0);
    document.getElementById("view-proyectos").innerHTML = fProjs.length === 0
      ? `<div class="empty-box">No hay tareas abiertas en proyectos.</div>`
      : fProjs.map(p => {
          const open = q ? true : expandedProjects.has(p.nombre);
          const hechasNum = Number(p.hechas) || 0;
          const rows = open
            ? `<div class="proj-items">` + p.tareas.map(t => `<div data-task-id="${esc(t.id)}" class="row-item" style="cursor:pointer"><div class="row-main"><button type="button" data-done-id="${esc(t.id)}" class="chk-btn">✓</button><span style="font-weight:500">${esc(t.titulo)}</span></div><span class="pill mono ${t.en_kanban ? "warn" : ""}">${esc(t.fecha_etiqueta || "sin fecha")}</span></div>`).join("") + `</div>`
            : "";
          return `<div class="proj-box"><button type="button" data-proj-toggle="${esc(p.nombre)}" class="proj-head"><span>${open ? "▾" : "▸"} ${esc(p.nombre)}</span><span class="mono muted-text">${p.tareas.length} abiertas · ${hechasNum} hechas</span></button>${rows}</div>`;
        }).join("");

    const fDiario = DIARIO.filter(d => !d.hecha_local && (!q || d.titulo.toLowerCase().includes(q) || d.diario.includes(q)));
    document.getElementById("view-diario").innerHTML = fDiario.length === 0
      ? `<div class="empty-box">No hay tareas exclusivas en diario.</div>`
      : fDiario.map(d => `<div data-task-id="${esc(d.id)}" class="row-item proj-box" style="cursor:pointer"><div class="row-main"><button type="button" data-done-id="${esc(d.id)}" class="chk-btn">✓</button><div class="row-text"><div style="font-weight:600">${esc(d.titulo)}</div><div class="mono muted-text">900 DIARIO/${esc(d.diario)}.md</div></div></div><span class="pill mono ${d.en_kanban ? "warn" : ""}">${esc(d.fecha_etiqueta)}</span></div>`).join("");

    const fRec = RECURRENTES.filter(r => !q || r.titulo.toLowerCase().includes(q) || (r.detalle || "").toLowerCase().includes(q) || (r.frecuencia || "").toLowerCase().includes(q) || (r.area || "").toLowerCase().includes(q));
    const diasAlerta = Number(DATA.dias_alerta) || 7;
    document.getElementById("view-recurrentes").innerHTML = fRec.length === 0
      ? `<div class="empty-box">Sin hitos recurrentes.</div>`
      : fRec.map(r => {
          const areaPill = pillAreaJS(r.area);
          const reglaPill = r.regla_recurrencia ? `<span class="pill indigo mono">🔁 ${esc(r.regla_recurrencia)}</span>` : "";
          const alertaNum = (r.dias_alerta !== undefined && r.dias_alerta !== null) ? Number(r.dias_alerta) : diasAlerta;
          const avisoPill = (!Number.isNaN(alertaNum) && alertaNum !== diasAlerta) ? `<span class="pill mono">🔔 ${esc(alertaNum)}d</span>` : "";
          const dateCls = r.dias_restantes !== null && r.dias_restantes <= 0 ? "danger" : (r.en_kanban ? "warn" : "");
          const chkCls = r.hecha_local ? "chk-btn done" : "chk-btn";
          const titCls = r.hecha_local ? "strike" : "";
          const taskAttr = r.id ? `data-task-id="${esc(r.id)}" style="cursor:pointer"` : "";
          const btnHtml = r.id ? `<button type="button" data-done-id="${esc(r.id)}" class="${chkCls}" title="Completar ciclo actual">✓</button>` : "";
          return `<div ${taskAttr} class="row-item proj-box"><div class="row-main">${btnHtml}<div class="row-text"><div class="${titCls}" style="font-weight:600">${esc(r.titulo)}</div><div class="row-submeta">${areaPill}${reglaPill}${avisoPill}${r.detalle ? `<span class="muted-text" style="font-size:12px">${esc(r.detalle)}</span>` : ""}</div></div></div><div class="row-right"><span class="pill mono ${dateCls}">${esc(r.fecha_etiqueta)}</span><div class="mono muted-text" style="margin-top:2px">${esc(r.frecuencia)}</div></div></div>`;
        }).join("");

    const fHechas = hechasList.filter(t => !q || t.titulo.toLowerCase().includes(q));
    document.getElementById("view-hechas").innerHTML = fHechas.length === 0
      ? `<div class="empty-box">No hay tareas completadas.</div>`
      : fHechas.map(t => {
          const estadoHecha = t.sync_state === "local"
            ? "⏳ Local"
            : (t.sync_state === "sent"
              ? "📤 Enviado"
              : (t.sync_state === "queued" ? "📶 En cola" : "Hecha · " + esc(t.fecha_etiqueta || t.creada)));
          return `<div data-task-id="${esc(t.id)}" class="row-item proj-box" style="cursor:pointer"><div class="row-main"><button type="button" data-done-id="${esc(t.id)}" class="chk-btn done">✓</button><span class="strike">${esc(t.titulo)}</span></div><span class="pill ok mono">${estadoHecha}</span></div>`;
        }).join("");

    const ovCount = Object.keys(loadOverrides()).length;
    const qCounts = getInbox() ? getInbox().getQueueCounts() : { queued: 0, sent: 0, total: 0 };
    const syncBar = document.getElementById("sync-bar");
    const badge = document.getElementById("sync-count-badge");
    const txt = document.getElementById("sync-bar-txt");
    const btnSend = document.getElementById("btn-send-starky");
    const btnCopy = document.getElementById("btn-copy-starky");
    const btnRetry = document.getElementById("btn-retry-queue");
    const btnClear = document.getElementById("btn-clear-overrides");

    if (ovCount > 0) {
      syncBar.classList.remove("hidden");
      badge.textContent = `${ovCount} ${ovCount === 1 ? "cambio local" : "cambios locales"}`;
      if (txt) txt.textContent = qCounts.queued > 0
        ? `Listos para enviar (+ ${qCounts.queued} lote en cola offline)`
        : "Envía directo al VPS (≤ 2 min) o copia para Starky";
      if (btnSend) btnSend.classList.remove("hidden");
      if (btnCopy) btnCopy.classList.remove("hidden");
      if (btnRetry) btnRetry.classList.add("hidden");
      if (btnClear) btnClear.textContent = "↺ Restaurar";
    } else if (qCounts.queued > 0) {
      syncBar.classList.remove("hidden");
      badge.textContent = `📶 ${qCounts.queued} en cola offline`;
      if (txt) txt.textContent = "Se enviará automáticamente al volver la conexión";
      if (btnSend) btnSend.classList.add("hidden");
      if (btnCopy) btnCopy.classList.add("hidden");
      if (btnRetry) btnRetry.classList.remove("hidden");
      if (btnClear) btnClear.textContent = "🗑️ Descartar cola";
    } else {
      syncBar.classList.add("hidden");
    }

    if (qCounts.sent > 0 && DATA) {
      actualizarPillSync(`📤 enviando (${qCounts.sent}) · ~2m`, "primary");
    } else if (qCounts.queued > 0 && DATA) {
      actualizarPillSync(`📶 cola (${qCounts.queued})`, "warn");
    } else if (DATA) {
      actualizarPillSync(lastSyncPill.text, lastSyncPill.cls);
    }
  }

  async function sincronizarDesdeGitHub(opts) {
    const silencioso = !!(opts && opts.silencioso);
    const cfg = loadCfg();
    if (!cfg.repo || !cfg.token) {
      if (!silencioso) {
        openSettings();
        setSettingsFeedback("Configura tu repositorio privado y token de solo lectura.", "err");
      }
      return false;
    }
    if (syncInFlight) return false;
    syncInFlight = true;
    const syncBtn = document.getElementById("btn-sync-now");
    if (syncBtn) syncBtn.classList.add("spinning");

    const inbox = getInbox();
    let repoLimpio = cfg.repo.replace(/^https?:\/\/github\.com\//i, "").replace(/\.git$/i, "").replace(/^\/+|\/+$/g, "");
    let archivoLimpio = cfg.file.replace(/^\/+/, "");
    if (inbox) {
      const norm = inbox.normalizeAndValidateRepo(cfg.repo);
      const normFile = inbox.normalizeAndValidateFile(cfg.file);
      if (!norm.ok || !normFile.ok) {
        const errMsg = !norm.ok ? norm.error : normFile.error;
        syncInFlight = false;
        if (syncBtn) syncBtn.classList.remove("spinning");
        if (!silencioso) {
          setSettingsFeedback(errMsg, "err");
          showToast(`⚠️ ${errMsg}`, "err");
        }
        return false;
      }
      repoLimpio = norm.repo;
      archivoLimpio = normFile.file;
    }
    const url = `https://api.github.com/repos/${repoLimpio}/contents/${archivoLimpio}?t=${Date.now()}`;

    try {
      const resp = await fetch(url, {
        method: "GET",
        cache: "no-store",
        headers: {
          Authorization: `Bearer ${cfg.token}`,
          Accept: "application/vnd.github.raw+json"
        }
      });

      if (resp.status === 401 || resp.status === 403) {
        throw new Error("Token inválido o sin permiso sobre ese repositorio privado.");
      }
      if (resp.status === 404) {
        throw new Error("Repositorio o archivo JSON no encontrado (comprueba usuario/repo y nombre del JSON).");
      }
      if (!resp.ok) {
        throw new Error(`GitHub respondió HTTP ${resp.status}.`);
      }

      const payload = await resp.json();
      if (!validarPayloadTablero(payload)) {
        throw new Error("El archivo descargado no tiene el formato válido de tablero-tareas.json.");
      }

      lastSyncMs = Date.now();
      saveJson(CACHE_KEY, { data: payload, syncedAt: new Date().toISOString(), source: "github" });
      cargarDatosEnMemoria(payload, { offline: false, source: "github" });
      if (!silencioso) {
        setSettingsFeedback(`Conectado correctamente (${payload.resumen ? payload.resumen.activas_kanban : payload.tareas.length} tareas activas).`, "ok");
        showToast("✅ Tablero actualizado desde tu repo privado", "ok");
      }
      return true;
    } catch (err) {
      const msg = err && err.message ? err.message : "Sin conexión con GitHub.";
      const cache = loadJson(CACHE_KEY, null);
      if (cache && validarPayloadTablero(cache.data)) {
        cargarDatosEnMemoria(cache.data, { offline: true, source: cache.source || "github" });
      }
      if (!silencioso) {
        setSettingsFeedback(msg, "err");
        showToast(`⚠️ ${msg}`, "err");
      }
      return false;
    } finally {
      syncInFlight = false;
      if (syncBtn) syncBtn.classList.remove("spinning");
    }
  }

  function importarArchivoLocal(file) {
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      try {
        const payload = JSON.parse(String(reader.result || ""));
        if (!validarPayloadTablero(payload)) {
          throw new Error("Formato de tablero-tareas.json no válido.");
        }
        saveJson(CACHE_KEY, { data: payload, syncedAt: new Date().toISOString(), source: "archivo" });
        cargarDatosEnMemoria(payload, { offline: false, source: "archivo" });
        closeSettings();
        showToast("✅ Archivo tablero-tareas.json cargado", "ok");
      } catch (err) {
        setSettingsFeedback(err.message || "Error al leer el JSON.", "err");
        showToast("⚠️ No se pudo leer el JSON", "err");
      }
    };
    reader.readAsText(file, "utf-8");
  }

  function cerrarSesionYBorrarTodo() {
    cancelPollTimers();
    const inbox = getInbox();
    if (inbox) inbox.clearAllSyncState();
    try {
      localStorage.removeItem(CFG_KEY);
      localStorage.removeItem(CACHE_KEY);
      localStorage.removeItem(STORAGE_KEY);
    } catch (_err) {}
    closeDetail();
    closeSettings();
    mostrarPantallaVacia();
    showToast("🔒 Sesión cerrada y datos borrados de este navegador", "ok");
  }

  function toggleTheme() {
    const root = document.documentElement;
    const explicit = root.getAttribute("data-theme");
    const prefersDark = !!(window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches);
    const currentlyDark = explicit ? explicit === "dark" : prefersDark;
    const next = currentlyDark ? "light" : "dark";
    root.setAttribute("data-theme", next);
    try { localStorage.setItem(THEME_KEY, next); } catch (_err) {}
  }

  function bindEvents() {
    ["kanban", "proyectos", "diario", "recurrentes", "hechas"].forEach(t => {
      const btn = document.getElementById("tab-" + t);
      if (btn) btn.addEventListener("click", () => setTab(t));
    });
    ["hoy", "all", "personal", "proyecto", "diario", "recurrente"].forEach(k => {
      const btn = document.getElementById("flt-" + k);
      if (btn) btn.addEventListener("click", () => setOriginFilter(k));
    });
    COLUMNS.forEach(c => {
      const btn = document.getElementById("mcol-" + c.slug);
      if (btn) btn.addEventListener("click", () => setMobileCol(c.key));
    });

    document.getElementById("search-input").addEventListener("input", render);
    document.getElementById("btn-expand").addEventListener("click", toggleExpand);
    document.getElementById("theme-btn").addEventListener("click", toggleTheme);
    document.getElementById("btn-sync-now").addEventListener("click", () => sincronizarDesdeGitHub({ silencioso: false }));
    document.getElementById("btn-settings").addEventListener("click", openSettings);
    document.getElementById("btn-setup-connect").addEventListener("click", openSettings);
    document.getElementById("btn-setup-import").addEventListener("click", () => document.getElementById("file-json-input").click());
    document.getElementById("btn-import-json").addEventListener("click", () => document.getElementById("file-json-input").click());
    document.getElementById("file-json-input").addEventListener("change", ev => {
      const f = ev.target.files && ev.target.files[0];
      importarArchivoLocal(f);
      ev.target.value = "";
    });

    document.getElementById("btn-close-detail").addEventListener("click", closeDetail);
    document.getElementById("detail-backdrop").addEventListener("click", ev => {
      if (ev.target === ev.currentTarget) closeDetail();
    });
    document.getElementById("detail-reset-btn").addEventListener("click", resetItemOverride);
    const btnSaveNote = document.getElementById("btn-save-note");
    if (btnSaveNote) btnSaveNote.addEventListener("click", guardarNotaDetalle);
    const noteInp = document.getElementById("detail-note-input");
    if (noteInp) {
      noteInp.addEventListener("keydown", ev => {
        if (ev.key === "Enter") {
          ev.preventDefault();
          guardarNotaDetalle();
        }
      });
    }
    document.getElementById("detail-status-actions").addEventListener("click", ev => {
      const el = eventElement(ev.target);
      const btn = el && el.closest("[data-ov-status]");
      if (btn && selectedId) applyOverride(selectedId, { status: btn.getAttribute("data-ov-status") });
    });
    document.getElementById("detail-date-actions").addEventListener("click", ev => {
      const el = eventElement(ev.target);
      const btn = el && el.closest("[data-aplazar]");
      if (btn && selectedId) aplazarItem(selectedId, btn.getAttribute("data-aplazar"));
    });

    document.getElementById("btn-close-settings").addEventListener("click", closeSettings);
    document.getElementById("settings-backdrop").addEventListener("click", ev => {
      if (ev.target === ev.currentTarget) closeSettings();
    });
    document.getElementById("settings-form").addEventListener("submit", async ev => {
      ev.preventDefault();
      const prevCfg = loadCfg();
      const repo = document.getElementById("cfg-repo").value.trim();
      const file = document.getElementById("cfg-file").value.trim() || "tablero-tareas.json";
      const token = document.getElementById("cfg-token").value.trim();
      const inbox = getInbox();
      if (inbox) {
        inbox.clearVerifiedCache();
        if (prevCfg.repo && prevCfg.repo !== repo) {
          cancelPollTimers();
          inbox.clearQueue();
        }
      }
      saveJson(CFG_KEY, { repo, file, token });
      const ok = await sincronizarDesdeGitHub({ silencioso: false });
      if (ok) setTimeout(closeSettings, 650);
    });
    document.getElementById("btn-settings-sync").addEventListener("click", () => {
      const prevCfg = loadCfg();
      const repo = document.getElementById("cfg-repo").value.trim();
      const file = document.getElementById("cfg-file").value.trim() || "tablero-tareas.json";
      const token = document.getElementById("cfg-token").value.trim();
      const inbox = getInbox();
      if (inbox) {
        inbox.clearVerifiedCache();
        if (prevCfg.repo && prevCfg.repo !== repo) {
          cancelPollTimers();
          inbox.clearQueue();
        }
      }
      saveJson(CFG_KEY, { repo, file, token });
      sincronizarDesdeGitHub({ silencioso: false });
    });
    document.getElementById("btn-logout-wipe").addEventListener("click", cerrarSesionYBorrarTodo);

    document.getElementById("btn-send-starky").addEventListener("click", () => { enviarCambiosAStarky(); });
    document.getElementById("btn-retry-queue").addEventListener("click", () => { reintentarColaPendiente(false); });
    document.getElementById("btn-copy-starky").addEventListener("click", () => { copiarCambiosParaStarky(); });
    document.getElementById("btn-clear-overrides").addEventListener("click", limpiarTodosOverrides);

    document.getElementById("area-filter-bar").addEventListener("click", ev => {
      const el = eventElement(ev.target);
      const btn = el && el.closest("[data-area]");
      if (btn) setAreaFilter(btn.getAttribute("data-area"));
    });

    const boardShell = document.getElementById("board-shell");
    boardShell.addEventListener("click", ev => {
      const el = eventElement(ev.target);
      if (!el) return;
      const doneBtn = el.closest("[data-done-id]");
      if (doneBtn) {
        toggleDoneQuick(ev, doneBtn.getAttribute("data-done-id"));
        return;
      }
      const projBtn = el.closest("[data-proj-toggle]");
      if (projBtn) {
        toggleProject(projBtn.getAttribute("data-proj-toggle"));
        return;
      }
      const taskEl = el.closest("[data-task-id]");
      if (taskEl) {
        openDetail(taskEl.getAttribute("data-task-id"));
      }
    });

    const kanbanEl = document.getElementById("view-kanban");
    kanbanEl.addEventListener("dragstart", ev => {
      const el = eventElement(ev.target);
      const card = el && el.closest("[data-task-id]");
      if (card) onDragStart(ev, card.getAttribute("data-task-id"));
    });
    kanbanEl.addEventListener("dragover", ev => {
      const el = eventElement(ev.target);
      const col = el && el.closest("[data-drop-col]");
      if (col) {
        ev.preventDefault();
        col.classList.add("drag-over");
      }
    });
    kanbanEl.addEventListener("dragleave", ev => {
      const el = eventElement(ev.target);
      const col = el && el.closest("[data-drop-col]");
      if (col && !col.contains(ev.relatedTarget)) col.classList.remove("drag-over");
    });
    kanbanEl.addEventListener("drop", ev => {
      const el = eventElement(ev.target);
      const col = el && el.closest("[data-drop-col]");
      if (col) {
        ev.preventDefault();
        col.classList.remove("drag-over");
        const id = draggedId || (ev.dataTransfer ? ev.dataTransfer.getData("text/plain") : "");
        const item = id ? ALL_ITEMS.get(id) : null;
        if (item && item.origen_tipo === "personal" && !isItemInFlight(item)) {
          applyOverride(id, { status: col.getAttribute("data-drop-col") });
        }
        draggedId = null;
      }
    });

    window.addEventListener("keydown", e => {
      if (e.key === "Escape") {
        closeDetail();
        closeSettings();
        return;
      }
      if (e.key === "/") {
        const active = document.activeElement;
        const tag = active && active.tagName ? active.tagName.toUpperCase() : "";
        const modalAbierto = !document.getElementById("detail-backdrop").classList.contains("hidden")
          || !document.getElementById("settings-backdrop").classList.contains("hidden");
        if (modalAbierto || tag === "INPUT" || tag === "TEXTAREA" || (active && active.isContentEditable)) return;
        e.preventDefault();
        document.getElementById("search-input").focus();
      }
    });

    window.addEventListener("online", () => {
      reintentarColaPendiente(true);
    });

    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") {
        if (DATA) {
          recalcularFechasEnVivo();
          render();
        }
        reintentarColaPendiente(true);
        const cfg = loadCfg();
        const inbox = getInbox();
        const hasPendingSent = Boolean(inbox && inbox.getQueueCounts().sent > 0);
        if (cfg.repo && cfg.token && (hasPendingSent || Date.now() - lastSyncMs > 45000)) {
          sincronizarDesdeGitHub({ silencioso: true });
        }
      }
    });
  }

  function registerSW() {
    if ("serviceWorker" in navigator) {
      navigator.serviceWorker.register("./sw.js").catch(() => {});
    }
  }

  function init() {
    try {
      const savedTheme = localStorage.getItem(THEME_KEY);
      if (savedTheme) document.documentElement.setAttribute("data-theme", savedTheme);
    } catch (_err) {}

    bindEvents();
    registerSW();

    const cache = loadJson(CACHE_KEY, null);
    if (cache && validarPayloadTablero(cache.data)) {
      cargarDatosEnMemoria(cache.data, { offline: !navigator.onLine, source: cache.source || "github" });
    } else {
      mostrarPantallaVacia();
    }

    const cfg = loadCfg();
    if (cfg.repo && cfg.token) {
      reintentarColaPendiente(true);
      sincronizarDesdeGitHub({ silencioso: true });
      scheduleSyncPolls();
    }
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
