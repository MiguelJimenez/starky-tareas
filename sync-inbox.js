"use strict";

(function () {
  const QUEUE_KEY = "starky_tareas_sync_queue_v1";
  const SENT_TTL_MS = 10 * 60 * 1000;
  const MAX_NOTA_LEN = 500;
  const RE_REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
  const RE_FILE_SEG = /^[A-Za-z0-9_.-]+$/;

  const verifiedRepos = new Set();
  let isFlushing = false;

  function normalizeAndValidateRepo(raw) {
    const cleaned = String(raw || "")
      .trim()
      .replace(/^https?:\/\/github\.com\//i, "")
      .replace(/\.git$/i, "")
      .replace(/^\/+|\/+$/g, "");
    if (!cleaned || !RE_REPO.test(cleaned)) {
      return { ok: false, repo: "", error: "Formato de repositorio inválido (usa usuario/repo)." };
    }
    const parts = cleaned.split("/");
    if (parts.some(p => p === "." || p === "..")) {
      return { ok: false, repo: "", error: "Repositorio contiene segmentos prohibidos." };
    }
    return { ok: true, repo: cleaned, error: "" };
  }

  function normalizeAndValidateFile(raw) {
    const cleaned = String(raw || "tablero-tareas.json").trim().replace(/^\/+/, "");
    if (!cleaned || cleaned.includes("\\") || cleaned.includes("?") || cleaned.includes("#")) {
      return { ok: false, file: "", error: "Ruta de archivo JSON inválida." };
    }
    const segs = cleaned.split("/");
    if (segs.some(s => !s || s === "." || s === ".." || !RE_FILE_SEG.test(s))) {
      return { ok: false, file: "", error: "Ruta de archivo JSON con segmentos no permitidos." };
    }
    return { ok: true, file: cleaned, error: "" };
  }

  function clearVerifiedCache() {
    verifiedRepos.clear();
  }

  function loadQueue() {
    try {
      const raw = localStorage.getItem(QUEUE_KEY);
      if (!raw) return [];
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [];
    } catch (_err) {
      return [];
    }
  }

  function saveQueue(q) {
    try {
      localStorage.setItem(QUEUE_KEY, JSON.stringify(Array.isArray(q) ? q : []));
    } catch (_err) {}
  }

  function clearQueue() {
    try {
      localStorage.removeItem(QUEUE_KEY);
    } catch (_err) {}
  }

  function clearAllSyncState() {
    clearQueue();
    clearVerifiedCache();
  }

  function utf8ToBase64(str) {
    const bytes = new TextEncoder().encode(str);
    let bin = "";
    for (let i = 0; i < bytes.length; i++) {
      bin += String.fromCharCode(bytes[i]);
    }
    return btoa(bin);
  }

  function makeHeaders(token, hasBody) {
    const h = {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28"
    };
    if (hasBody) h["Content-Type"] = "application/json";
    return h;
  }

  function makeOpId(fechaCliente) {
    const now = new Date();
    const d = (fechaCliente && /^\d{4}-\d{2}-\d{2}$/.test(fechaCliente))
      ? fechaCliente.replace(/-/g, "")
      : `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, "0")}${String(now.getDate()).padStart(2, "0")}`;
    const hh = String(now.getHours()).padStart(2, "0");
    const mm = String(now.getMinutes()).padStart(2, "0");
    const ss = String(now.getSeconds()).padStart(2, "0");
    let rand = "";
    if (window.crypto && window.crypto.getRandomValues) {
      const buf = new Uint8Array(2);
      window.crypto.getRandomValues(buf);
      rand = Array.from(buf).map(b => b.toString(16).padStart(2, "0")).join("");
    } else {
      rand = Math.random().toString(16).slice(2, 6).padEnd(4, "0");
    }
    return `${d}-${hh}${mm}${ss}-${rand}`;
  }

  async function verifyPrivateRepo(cfg) {
    const token = String((cfg && cfg.token) || "").trim();
    if (!token) return { ok: false, error: "Falta el token PAT en ⚙️ Ajustes.", permError: true };
    const norm = normalizeAndValidateRepo(cfg && cfg.repo);
    if (!norm.ok) return { ok: false, error: norm.error, permError: true };

    const cacheKey = `${norm.repo}:${token.slice(-6)}`;
    if (verifiedRepos.has(cacheKey)) {
      return { ok: true, repo: norm.repo, private: true };
    }

    const res = await fetch(`https://api.github.com/repos/${norm.repo}`, {
      method: "GET",
      headers: makeHeaders(token, false),
      cache: "no-store"
    });
    if (res.status === 401 || res.status === 403) {
      return { ok: false, error: "Token inválido o sin acceso a ese repositorio privado.", permError: true };
    }
    if (res.status === 404) {
      return { ok: false, error: "Repositorio privado no encontrado en GitHub.", permError: true };
    }
    if (!res.ok) {
      return { ok: false, error: `GitHub respondió HTTP ${res.status} al verificar privacidad.`, permError: false };
    }
    const meta = await res.json();
    if (!meta || meta.private !== true) {
      return { ok: false, error: "BLOQUEADO POR PRIVACIDAD: el repositorio NO es privado.", permError: true };
    }
    verifiedRepos.add(cacheKey);
    return { ok: true, repo: norm.repo, private: true };
  }

  function buildInboxPayload(overrides, itemsMap, fechaCliente) {
    const opId = makeOpId(fechaCliente);
    const acciones = [];

    Object.entries(overrides || {}).forEach(([id, entry]) => {
      if (!entry || typeof entry !== "object") return;
      const item = itemsMap ? itemsMap.get(id) : null;
      const origen = String(entry.origen_tipo || (item && item.origen_tipo) || "personal");
      const nota = origen === "personal"
        ? String(entry.nota || "").trim().slice(0, MAX_NOTA_LEN)
        : "";
      const baseFecha = String(entry.base_fecha !== undefined ? entry.base_fecha : ((item && item.base_fecha) || ""));
      const hasFecha = entry.fecha !== undefined;
      const quitarFecha = hasFecha && entry.fecha === "";
      const nuevaFecha = hasFecha && entry.fecha ? String(entry.fecha) : null;

      let accion = "";
      let status = null;
      if (entry.status === "hecha") {
        accion = "completar";
        status = "hecha";
      } else if (quitarFecha) {
        accion = origen === "personal" ? "mover" : "aplazar";
        status = origen === "personal" ? (entry.status || "algún día") : null;
      } else if (nuevaFecha) {
        if (origen === "personal" && entry.status) {
          accion = "actualizar";
          status = entry.status;
        } else {
          accion = "aplazar";
        }
      } else if (entry.status && origen === "personal") {
        accion = "mover";
        status = entry.status;
      } else if (nota && origen === "personal") {
        accion = "actualizar";
      } else {
        return;
      }

      acciones.push({
        id,
        titulo: String(entry.titulo || (item && item.titulo) || id),
        ruta_relativa: String(entry.ruta_relativa || (item && item.ruta_relativa) || ""),
        origen_tipo: origen,
        accion,
        status,
        fecha: nuevaFecha,
        base_fecha: baseFecha,
        quitar_fecha: quitarFecha,
        nota
      });
    });

    return {
      schema_version: 1,
      op_id: opId,
      enviado_en_utc: new Date().toISOString(),
      fecha_cliente: fechaCliente,
      origen: "starky-tareas-pwa",
      acciones
    };
  }

  async function uploadInboxPayload(cfg, payload) {
    const check = await verifyPrivateRepo(cfg);
    if (!check.ok) {
      const err = new Error(check.error);
      err.permError = Boolean(check.permError);
      throw err;
    }

    const path = `inbox/${payload.op_id}.json`;
    const body = {
      message: `pwa: lote ${payload.op_id} (${payload.acciones.length} cambio${payload.acciones.length === 1 ? "" : "s"})`,
      content: utf8ToBase64(JSON.stringify(payload, null, 2) + "\n")
    };

    const res = await fetch(`https://api.github.com/repos/${check.repo}/contents/${path}`, {
      method: "PUT",
      headers: makeHeaders(cfg.token.trim(), true),
      body: JSON.stringify(body)
    });

    if (res.status === 401 || res.status === 403) {
      const err = new Error("Tu token actual es solo lectura. Activa Contents: Read and write en tu repo privado de GitHub (o usa 📋 Copiar orden).");
      err.permError = true;
      throw err;
    }
    if (res.status === 404) {
      const err = new Error("No se encontró el repositorio privado al enviar (comprueba ⚙️ Ajustes).");
      err.permError = true;
      throw err;
    }
    if (res.status === 422) {
      // Solo es idempotente si confirmamos con GET que este mismo op_id ya está en inbox/
      const chk = await fetch(`https://api.github.com/repos/${check.repo}/contents/${path}`, {
        method: "GET",
        headers: makeHeaders(cfg.token.trim(), false),
        cache: "no-store"
      });
      if (chk.ok) {
        return { ok: true, alreadyExists: true, path, commit: "ya-en-inbox" };
      }
      const txt = await res.text().catch(() => "");
      const err = new Error(`GitHub rechazó el envío (HTTP 422): ${txt.slice(0, 120)}`);
      err.permError = true;
      throw err;
    }
    if (!res.ok) {
      const txt = await res.text().catch(() => "");
      const err = new Error(`Error GitHub HTTP ${res.status}: ${txt.slice(0, 120)}`);
      err.httpStatus = res.status;
      throw err;
    }

    const data = await res.json();
    return {
      ok: true,
      path,
      commit: data && data.commit && data.commit.sha ? String(data.commit.sha).slice(0, 8) : ""
    };
  }

  async function enqueueAndSend(cfg, overrides, itemsMap, fechaCliente) {
    const cleanCfg = {
      repo: String((cfg && cfg.repo) || "").trim(),
      token: String((cfg && cfg.token) || "").trim()
    };
    if (!cleanCfg.repo || !cleanCfg.token) {
      return { status: "unconfigured", error: "Configura tu repositorio privado y token en ⚙️ Ajustes." };
    }
    const norm = normalizeAndValidateRepo(cleanCfg.repo);
    if (!norm.ok) {
      return { status: "error", error: norm.error, permError: true };
    }

    const payload = buildInboxPayload(overrides, itemsMap, fechaCliente);
    if (!payload.acciones.length) {
      return { status: "empty", error: "No hay cambios enviables." };
    }

    const nowMs = Date.now();
    const clonedItems = JSON.parse(JSON.stringify(overrides || {}));

    if (!navigator.onLine) {
      const q = loadQueue();
      q.push({ op_id: payload.op_id, state: "queued", created_at: nowMs, sent_at: null, payload, items: clonedItems });
      saveQueue(q);
      return { status: "queued", op_id: payload.op_id, offline: true, count: payload.acciones.length };
    }

    try {
      const res = await uploadInboxPayload(cleanCfg, payload);
      const q = loadQueue();
      q.push({ op_id: payload.op_id, state: "sent", created_at: nowMs, sent_at: Date.now(), payload, items: clonedItems });
      saveQueue(q);
      return { status: "sent", op_id: payload.op_id, commit: res.commit, count: payload.acciones.length };
    } catch (err) {
      const msg = String((err && err.message) || err || "Error de conexión");
      if (err && err.permError) {
        return { status: "error", error: msg, permError: true };
      }
      const q = loadQueue();
      q.push({ op_id: payload.op_id, state: "queued", created_at: nowMs, sent_at: null, payload, items: clonedItems });
      saveQueue(q);
      return { status: "queued", op_id: payload.op_id, warning: msg, count: payload.acciones.length };
    }
  }

  async function flushQueue(cfg) {
    const q = loadQueue();
    const queuedIdx = q.reduce((acc, e, i) => {
      if (e && e.state === "queued") acc.push(i);
      return acc;
    }, []);
    if (!queuedIdx.length || isFlushing || !navigator.onLine) {
      return { sent: 0, remaining: queuedIdx.length, error: null, permError: false };
    }
    const cleanCfg = {
      repo: String((cfg && cfg.repo) || "").trim(),
      token: String((cfg && cfg.token) || "").trim()
    };
    if (!cleanCfg.repo || !cleanCfg.token) {
      return { sent: 0, remaining: queuedIdx.length, error: "Falta configuración", permError: true };
    }

    isFlushing = true;
    let sent = 0;
    let lastError = null;
    let permError = false;
    try {
      const pendingTargets = loadQueue()
        .filter(e => e && e.state === "queued" && e.op_id && e.payload)
        .map(e => ({ op_id: e.op_id, payload: e.payload }));

      for (let i = 0; i < pendingTargets.length; i++) {
        const target = pendingTargets[i];
        try {
          await uploadInboxPayload(cleanCfg, target.payload);
          // Recargar cola fresca tras el await para no pisar lotes encolados ni conciliados concurrentemente
          const fresh = loadQueue();
          const idx = fresh.findIndex(e => e && e.op_id === target.op_id && e.state === "queued");
          if (idx !== -1) {
            fresh[idx].state = "sent";
            fresh[idx].sent_at = Date.now();
            saveQueue(fresh);
          }
          sent += 1;
        } catch (err) {
          lastError = String((err && err.message) || err || "Error de red");
          permError = Boolean(err && err.permError);
          if (permError) break;
        }
      }
    } finally {
      isFlushing = false;
    }

    const remaining = loadQueue().filter(e => e && e.state === "queued").length;
    return { sent, remaining, error: lastError, permError };
  }

  function _entryConverged(entry, allItems) {
    const items = entry && entry.items ? entry.items : {};
    const ids = Object.keys(items);
    if (!ids.length) return true;
    return ids.every(id => {
      const ov = items[id];
      const remote = allItems ? allItems.get(id) : null;
      if (!remote) return ov && ov.status === "hecha";
      if (ov && ov.nota && String(ov.nota).trim()) return false;
      const recAvanzada = remote.origen_tipo === "recurrente" && ov.status === "hecha" && ov.base_fecha && remote.base_fecha !== ov.base_fecha;
      if (recAvanzada) return true;
      if (remote.base_status === "hecha" && ov.status === "hecha") return true;
      const sameStatus = !ov.status || ov.status === remote.base_status;
      const sameDate = ov.fecha === undefined || ov.fecha === remote.base_fecha;
      return sameStatus && sameDate;
    });
  }

  function reconcileQueue(datosRemotos, allItems) {
    const q = loadQueue();
    if (!q.length) return { confirmedCount: 0, expiredCount: 0, pendingSentCount: 0, queuedCount: 0 };

    const ackList = datosRemotos && Array.isArray(datosRemotos.inbox_procesados_recientes)
      ? datosRemotos.inbox_procesados_recientes
      : [];
    const ackSet = new Set(ackList);
    const now = Date.now();

    let confirmedCount = 0;
    let expiredCount = 0;
    const kept = [];
    q.forEach(entry => {
      if (!entry || typeof entry !== "object") return;
      if (entry.state === "queued") {
        kept.push(entry);
        return;
      }
      const acked = ackSet.has(entry.op_id);
      const expired = (now - (entry.sent_at || entry.created_at || 0)) > SENT_TTL_MS;
      const converged = _entryConverged(entry, allItems);
      if (acked || converged) {
        confirmedCount += 1;
      } else if (expired) {
        expiredCount += 1;
      } else {
        kept.push(entry);
      }
    });

    if (kept.length !== q.length) saveQueue(kept);
    return {
      confirmedCount,
      expiredCount,
      pendingSentCount: kept.filter(e => e.state === "sent").length,
      queuedCount: kept.filter(e => e.state === "queued").length
    };
  }

  function getQueueCounts() {
    const q = loadQueue();
    let queued = 0;
    let sent = 0;
    q.forEach(e => {
      if (!e) return;
      if (e.state === "queued") queued += 1;
      else if (e.state === "sent") sent += 1;
    });
    return { queued, sent, total: queued + sent };
  }

  function discardQueuedOnly() {
    const kept = loadQueue().filter(e => e && e.state !== "queued");
    saveQueue(kept);
  }

  window.StarkyTareasInbox = {
    QUEUE_KEY,
    SENT_TTL_MS,
    normalizeAndValidateRepo,
    normalizeAndValidateFile,
    clearVerifiedCache,
    loadQueue,
    saveQueue,
    clearQueue,
    clearAllSyncState,
    discardQueuedOnly,
    verifyPrivateRepo,
    buildInboxPayload,
    enqueueAndSend,
    flushQueue,
    reconcileQueue,
    getQueueCounts
  };
})();
