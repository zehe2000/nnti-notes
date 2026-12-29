// Offline-first storage (IndexedDB, 0ms immediate persistence) + Local PC Server + GitHub Private Repo Sync
const DB_NAME = "nnti_live_notes_db";
const DB_VERSION = 1;
const DEFAULT_GH_REPO = "zehe2000/nnti-notes-private";
const DEFAULT_COURSES = ["NNTI", "IAM", "DTSP"];

function openDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains("documents")) {
        db.createObjectStore("documents", { keyPath: "id" });
      }
      if (!db.objectStoreNames.contains("pdfs")) {
        db.createObjectStore("pdfs", { keyPath: "id" });
      }
      if (!db.objectStoreNames.contains("catalog")) {
        db.createObjectStore("catalog", { keyPath: "id" });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function idbGet(storeName, key) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, "readonly");
    const req = tx.objectStore(storeName).get(key);
    req.onsuccess = () => resolve(req.result || null);
    req.onerror = () => reject(req.error);
  });
}

async function idbGetAll(storeName) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, "readonly");
    const req = tx.objectStore(storeName).getAll();
    req.onsuccess = () => resolve(req.result || []);
    req.onerror = () => reject(req.error);
  });
}

async function idbPut(storeName, value) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, "readwrite");
    tx.objectStore(storeName).put(value);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

function serializeCleanDoc(doc, dirtyFlag) {
  return {
    id: doc.id,
    title: doc.title,
    course: doc.course || inferCourseFromPath(doc.pdfPath),
    category: doc.category || "notebooks",
    pdfPath: doc.pdfPath || null,
    updatedAt: doc.updatedAt || Date.now(),
    dirty: Boolean(dirtyFlag),
    pages: (doc.pages || []).map((p) => ({
      id: p.id,
      type: p.type,
      pdfPage: p.pdfPage,
      paper: p.paper,
      width: p.width,
      height: p.height,
      strokes: (p.strokes || []).map((s) => ({
        tool: s.tool,
        color: s.color,
        widthPt: s.widthPt,
        size: s.size,
        points: s.points,
      })),
    })),
  };
}

export class StorageManager {
  constructor(onStatusChange) {
    this.onStatusChange = onStatusChange || (() => {});
    this.localApiAvailable = false;
    this.ghConfig = this.loadGhConfig();
    this.ghTreeCache = null;
    this.ghSyncInFlight = false;
    // Map<docId, { doc, liveMeta, pagePngBlob }> so switching documents NEVER drops a pending save!
    this.pendingGhTasks = new Map();
    this.customCourses = this.loadCustomCourses();

    window.addEventListener("online", () => this.flushDirtyDocuments());
  }

  loadCustomCourses() {
    try {
      const saved = JSON.parse(localStorage.getItem("master_courses_list") || "null");
      if (Array.isArray(saved) && saved.length > 0) {
        return Array.from(new Set([...DEFAULT_COURSES, ...saved]));
      }
    } catch {
      // ignore
    }
    return [...DEFAULT_COURSES];
  }

  addCourse(courseName) {
    const clean = (courseName || "").trim();
    if (!clean) return;
    if (!this.customCourses.includes(clean)) {
      this.customCourses.push(clean);
      localStorage.setItem("master_courses_list", JSON.stringify(this.customCourses));
    }
  }

  loadGhConfig() {
    if (window.location.hash && window.location.hash.includes("gh_token=")) {
      const params = new URLSearchParams(window.location.hash.replace(/^#/, ""));
      const hashToken = (params.get("gh_token") || "").trim();
      const hashRepo = (params.get("gh_repo") || DEFAULT_GH_REPO).trim();
      history.replaceState(null, "", window.location.pathname + window.location.search);
      if (hashToken) {
        const cfg = { repo: hashRepo, token: hashToken };
        localStorage.setItem("nnti_gh_config", JSON.stringify(cfg));
        return cfg;
      }
    }

    try {
      const parsed = JSON.parse(localStorage.getItem("nnti_gh_config") || "null");
      if (parsed?.token) {
        return { repo: parsed.repo || DEFAULT_GH_REPO, token: parsed.token };
      }
    } catch {
      // Ignore
    }
    return { repo: DEFAULT_GH_REPO, token: "" };
  }

  saveGhConfig(repo, token) {
    const cleanRepo = (repo || DEFAULT_GH_REPO).trim().replace(/^\/+|\/+$/g, "");
    const cleanToken = (token || "").trim();
    this.ghConfig = { repo: cleanRepo || DEFAULT_GH_REPO, token: cleanToken };
    this.ghTreeCache = null;
    if (cleanToken) {
      localStorage.setItem("nnti_gh_config", JSON.stringify(this.ghConfig));
    } else {
      localStorage.removeItem("nnti_gh_config");
    }
  }

  isCloudAuthenticated() {
    return Boolean(this.ghConfig?.repo && this.ghConfig?.token);
  }

  ghHeaders(extra = {}) {
    return {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${this.ghConfig.token}`,
      "X-GitHub-Api-Version": "2022-11-28",
      ...extra,
    };
  }

  async verifyGhConnection() {
    if (!this.isCloudAuthenticated()) {
      throw new Error("Bitte zuerst deinen GitHub Token eintragen.");
    }
    const res = await fetch(`https://api.github.com/repos/${this.ghConfig.repo}`, {
      headers: this.ghHeaders(),
      cache: "no-store",
    });
    if (!res.ok) {
      if (res.status === 401) throw new Error("Token ungültig (401). Bitte prüfe deinen GitHub Token.");
      if (res.status === 404) {
        throw new Error(
          `Kein Zugriff auf ${this.ghConfig.repo} (404). Prüfe, ob der Token Zugriff auf dieses private Repo hat.`
        );
      }
      throw new Error(`GitHub Fehler: HTTP ${res.status}`);
    }
    const info = await res.json();
    return { fullName: info.full_name, private: info.private };
  }

  async init() {
    if (!window.location.hostname.endsWith("github.io")) {
      try {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 1000);
        const res = await fetch("./api/ping", { signal: ctrl.signal, cache: "no-store" });
        clearTimeout(timer);
        if (res.ok) {
          const data = await res.json();
          this.localApiAvailable = Boolean(data?.ok);
        }
      } catch {
        this.localApiAvailable = false;
      }
    }

    await this.flushDirtyDocuments();
  }

  getModeLabel() {
    const parts = [];
    if (this.localApiAvailable) parts.push("PC-Live");
    if (this.isCloudAuthenticated()) parts.push("Cloud & Drive 🔒");
    if (parts.length === 0) return "Offline (Token fehlt)";
    return parts.join(" + ");
  }

  async fetchGhHeadAndTree(force = false) {
    const repo = this.ghConfig.repo;
    const refRes = await fetch(`https://api.github.com/repos/${repo}/git/ref/heads/main`, {
      headers: this.ghHeaders(),
      cache: "no-store",
    });
    if (!refRes.ok) throw new Error(`Konnte Branch main nicht lesen (${refRes.status})`);
    const refData = await refRes.json();
    const headCommitSha = refData.object.sha;

    const commitRes = await fetch(
      `https://api.github.com/repos/${repo}/git/commits/${headCommitSha}`,
      { headers: this.ghHeaders(), cache: "no-store" }
    );
    if (!commitRes.ok) throw new Error(`Konnte Commit nicht lesen (${commitRes.status})`);
    const commitData = await commitRes.json();
    const treeSha = commitData.tree.sha;

    if (force || !this.ghTreeCache || this.ghTreeCache.treeSha !== treeSha) {
      const treeRes = await fetch(
        `https://api.github.com/repos/${repo}/git/trees/${treeSha}?recursive=1`,
        { headers: this.ghHeaders(), cache: "no-store" }
      );
      if (treeRes.ok) {
        const treeData = await treeRes.json();
        const map = new Map();
        for (const entry of treeData.tree || []) {
          if (entry.type === "blob") {
            map.set(entry.path, entry.sha);
          }
        }
        this.ghTreeCache = { treeSha, headCommitSha, files: map };
      }
    } else {
      this.ghTreeCache.headCommitSha = headCommitSha;
    }

    return { headCommitSha, treeSha, files: this.ghTreeCache?.files || new Map() };
  }

  async fetchGhBlobBytes(repoPath) {
    const { files } = await this.fetchGhHeadAndTree(false);
    let blobSha = files.get(repoPath);
    if (!blobSha) {
      const refreshed = await this.fetchGhHeadAndTree(true);
      blobSha = refreshed.files.get(repoPath);
    }
    if (!blobSha) return null;

    const res = await fetch(
      `https://api.github.com/repos/${this.ghConfig.repo}/git/blobs/${blobSha}`,
      { headers: this.ghHeaders() }
    );
    if (!res.ok) throw new Error(`GitHub Blob Download fehlgeschlagen (${res.status})`);
    const data = await res.json();
    return base64ToArrayBuffer(data.content || "");
  }

  async fetchGhBlobJson(repoPath) {
    const buf = await this.fetchGhBlobBytes(repoPath);
    if (!buf) return null;
    const text = new TextDecoder("utf-8").decode(buf);
    return JSON.parse(text);
  }

  async createGhBlob(contentString, encoding = "utf-8") {
    const res = await fetch(`https://api.github.com/repos/${this.ghConfig.repo}/git/blobs`, {
      method: "POST",
      headers: this.ghHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({ content: contentString, encoding }),
    });
    if (!res.ok) throw new Error(`GitHub Blob Fehler (${res.status})`);
    const data = await res.json();
    return data.sha;
  }

  // --- Catalog & Courses ---
  async getCatalog(skipNetwork = false) {
    const byId = new Map();

    const cachedCatalog = await idbGetAll("catalog");
    for (const item of cachedCatalog) {
      const norm = normalizeCatalogItem(item);
      byId.set(norm.id, norm);
      this.addCourse(norm.course);
    }

    const localDocs = await idbGetAll("documents");
    for (const doc of localDocs) {
      const hasStrokes = (doc.pages || []).some((p) => (p.strokes || []).length > 0);
      const existing = byId.get(doc.id) || {};
      const course = doc.course || existing.course || inferCourseFromPath(doc.pdfPath);
      this.addCourse(course);
      byId.set(doc.id, {
        id: doc.id,
        title: doc.title || existing.title || doc.id,
        course,
        category: doc.category || existing.category || "notebooks",
        pdfPath: doc.pdfPath || existing.pdfPath || null,
        hasNotes: hasStrokes || Boolean(existing.hasNotes),
        updatedAt: Math.max(doc.updatedAt || 0, existing.updatedAt || 0),
      });
    }

    if (!skipNetwork && this.localApiAvailable) {
      try {
        const res = await fetch("./api/catalog", { cache: "no-store" });
        if (res.ok) {
          const data = await res.json();
          for (const rawItem of data.items || []) {
            const item = normalizeCatalogItem(rawItem);
            this.addCourse(item.course);
            const prev = byId.get(item.id);
            const merged = {
              ...prev,
              ...item,
              hasNotes: Boolean(item.hasNotes || prev?.hasNotes),
              updatedAt: Math.max(item.updatedAt || 0, prev?.updatedAt || 0),
            };
            byId.set(item.id, merged);
            await idbPut("catalog", merged);
          }
        }
      } catch {
        // Ignore
      }
    }

    if (!skipNetwork && this.isCloudAuthenticated() && navigator.onLine) {
      try {
        const { files } = await this.fetchGhHeadAndTree(true);

        if (files.has("catalog.json")) {
          const catJson = await this.fetchGhBlobJson("catalog.json");
          for (const c of catJson?.courses || []) {
            this.addCourse(c);
          }
          for (const rawItem of catJson?.items || []) {
            const item = normalizeCatalogItem(rawItem);
            this.addCourse(item.course);
            const prev = byId.get(item.id);
            const hasSavedDoc = files.has(`documents/${safeDocFileName(item.id)}`);
            const merged = {
              ...prev,
              ...item,
              hasNotes: Boolean(item.hasNotes || prev?.hasNotes || hasSavedDoc),
              updatedAt: Math.max(item.updatedAt || 0, prev?.updatedAt || 0),
            };
            byId.set(item.id, merged);
            await idbPut("catalog", merged);
          }
        }

        // Also discover any standalone saved documents in `documents/*.json`
        const trackedPdfPaths = new Set(
          Array.from(byId.values())
            .map((x) => x.pdfPath)
            .filter(Boolean)
        );

        for (const path of files.keys()) {
          if (path.startsWith("pdfs/") && path.toLowerCase().endsWith(".pdf")) {
            const relPdf = path.slice("pdfs/".length);
            if (trackedPdfPaths.has(relPdf)) continue;
            const parsed = parseRelPdfPath(relPdf);
            this.addCourse(parsed.course);
            const hasSavedDoc = files.has(`documents/${safeDocFileName(parsed.id)}`);
            const prev = byId.get(parsed.id);
            const merged = {
              id: parsed.id,
              title: prev?.title || parsed.title,
              course: prev?.course || parsed.course,
              category: prev?.category || parsed.category,
              pdfPath: relPdf,
              hasNotes: Boolean(prev?.hasNotes || hasSavedDoc),
              updatedAt: prev?.updatedAt || 0,
            };
            byId.set(parsed.id, merged);
            await idbPut("catalog", merged);
          }
        }
      } catch (err) {
        console.warn("GitHub Katalog konnte nicht geladen werden:", err);
      }
    }

    return Array.from(byId.values()).sort((a, b) =>
      a.title.localeCompare(b.title, "de", { numeric: true })
    );
  }

  getCourses() {
    return [...this.customCourses];
  }

  async loadPdfBytes(docId, pdfPath) {
    const cached = await idbGet("pdfs", docId);
    if (cached?.bytes) {
      return cached.bytes.slice(0);
    }

    if (this.localApiAvailable && pdfPath) {
      const res = await fetch(`./api/pdf?path=${encodeURIComponent(pdfPath)}`);
      if (res.ok) {
        const bytes = await res.arrayBuffer();
        await idbPut("pdfs", { id: docId, bytes: bytes.slice(0) });
        return bytes;
      }
    }

    if (this.isCloudAuthenticated() && pdfPath) {
      const cleanRel = pdfPath.replace(/^\/+/, "");
      const bytes = await this.fetchGhBlobBytes(`pdfs/${cleanRel}`);
      if (bytes) {
        await idbPut("pdfs", { id: docId, bytes: bytes.slice(0) });
        return bytes;
      }
    }

    if (!this.isCloudAuthenticated() && !this.localApiAvailable) {
      throw new Error("Bitte zuerst unten links unter „☁️ Cloud-Sync“ deinen GitHub Token verbinden.");
    }
    throw new Error("PDF konnte nicht gefunden werden.");
  }

  async saveImportedPdfBytes(docId, pdfPath, arrayBuffer) {
    await idbPut("pdfs", { id: docId, bytes: arrayBuffer.slice(0) });

    if (this.localApiAvailable) {
      try {
        await fetch(`./api/upload-pdf?path=${encodeURIComponent(pdfPath)}`, {
          method: "POST",
          headers: { "Content-Type": "application/pdf" },
          body: arrayBuffer.slice(0),
        });
      } catch {
        // Ignore
      }
    }

    if (this.isCloudAuthenticated() && navigator.onLine) {
      try {
        const b64 = arrayBufferToBase64(arrayBuffer);
        const blobSha = await this.createGhBlob(b64, "base64");
        await this.commitTreeEntries(
          [{ path: `pdfs/${pdfPath.replace(/^\/+/, "")}`, mode: "100644", type: "blob", sha: blobSha }],
          `Upload PDF: ${pdfPath}`
        );
      } catch (err) {
        console.warn("PDF Upload zu GitHub fehlgeschlagen:", err);
      }
    }
  }

  async loadDocument(docId) {
    let best = await idbGet("documents", docId);

    if (this.localApiAvailable) {
      try {
        const res = await fetch(`./api/document?id=${encodeURIComponent(docId)}`, { cache: "no-store" });
        if (res.ok) {
          const remote = await res.json();
          if (remote && (!best || (remote.updatedAt || 0) > (best.updatedAt || 0))) {
            best = remote;
            await idbPut("documents", best);
          }
        }
      } catch {
        // Ignore
      }
    }

    if (this.isCloudAuthenticated() && navigator.onLine) {
      try {
        // Force fresh tree check if local has no doc yet so we never miss cloud notes
        if (!best) await this.fetchGhHeadAndTree(true);
        const safeName = safeDocFileName(docId);
        const cloudDoc = await this.fetchGhBlobJson(`documents/${safeName}`);
        if (cloudDoc && (!best || (cloudDoc.updatedAt || 0) > (best.updatedAt || 0))) {
          best = cloudDoc;
          await idbPut("documents", best);
        }
      } catch {
        // Ignore
      }
    }

    return best;
  }

  // --- 0ms Immediate Local Save (called synchronously right on pointerup / edit!) ---
  async saveLocalImmediate(doc) {
    if (!doc) return;
    doc.updatedAt = Date.now();
    doc.course = doc.course || inferCourseFromPath(doc.pdfPath);
    const clean = serializeCleanDoc(doc, true);
    await idbPut("documents", clean);

    const hasNotes = clean.pages.some((p) => p.strokes.length > 0);
    await idbPut("catalog", {
      id: clean.id,
      title: clean.title,
      course: clean.course,
      category: clean.category,
      pdfPath: clean.pdfPath,
      hasNotes,
      updatedAt: clean.updatedAt,
    });
  }

  // --- Cloud & Live Snapshot Push (debounced after immediate local save) ---
  async saveLiveState(doc, activePageIndex, pagePngBlob) {
    if (!doc) return;
    const cleanDoc = serializeCleanDoc(doc, true);
    await idbPut("documents", cleanDoc);

    const hasNotes = cleanDoc.pages.some((p) => p.strokes.length > 0);
    await idbPut("catalog", {
      id: cleanDoc.id,
      title: cleanDoc.title,
      course: cleanDoc.course,
      category: cleanDoc.category,
      pdfPath: cleanDoc.pdfPath,
      hasNotes,
      updatedAt: cleanDoc.updatedAt,
    });

    this.onStatusChange("saving", "Synchronisiert…");

    const activePage = cleanDoc.pages[activePageIndex] || cleanDoc.pages[0];
    const liveMeta = {
      docId: cleanDoc.id,
      title: cleanDoc.title,
      course: cleanDoc.course,
      category: cleanDoc.category,
      activePageIndex,
      activePageNumber: activePageIndex + 1,
      totalPages: cleanDoc.pages.length,
      pageId: activePage?.id || "page-1",
      pageType: activePage?.type || "blank",
      updatedAt: cleanDoc.updatedAt,
      updatedIso: new Date(cleanDoc.updatedAt).toISOString(),
    };

    let localOk = false;
    if (this.localApiAvailable) {
      try {
        const pngBase64 = pagePngBlob ? await blobToBase64(pagePngBlob) : null;
        const res = await fetch("./api/save-live", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            document: { ...cleanDoc, dirty: false },
            liveMeta,
            pagePngBase64: pngBase64,
          }),
        });
        if (res.ok) localOk = true;
      } catch {
        // Ignore
      }
    }

    if (this.isCloudAuthenticated() && navigator.onLine) {
      this.enqueueGhSync(cleanDoc.id, { doc: cleanDoc, liveMeta, pagePngBlob });
    } else if (localOk) {
      cleanDoc.dirty = false;
      await idbPut("documents", cleanDoc);
      this.onStatusChange("synced", "Gespeichert ✓");
    } else {
      this.onStatusChange("offline", "Lokal im Gerät gesichert ✓");
    }
  }

  enqueueGhSync(docId, task) {
    this.pendingGhTasks.set(docId, task);
    if (!this.ghSyncInFlight) {
      this.processGhQueue();
    }
  }

  async processGhQueue() {
    if (this.ghSyncInFlight) return;
    this.ghSyncInFlight = true;

    while (this.pendingGhTasks.size > 0) {
      const [docId, task] = this.pendingGhTasks.entries().next().value;
      this.pendingGhTasks.delete(docId);
      try {
        await this.pushTaskToGitHub(task.doc, task.liveMeta, task.pagePngBlob);
        const latestInDb = await idbGet("documents", docId);
        if (latestInDb && latestInDb.updatedAt <= task.doc.updatedAt) {
          latestInDb.dirty = false;
          await idbPut("documents", latestInDb);
        }
        if (this.pendingGhTasks.size === 0) {
          this.onStatusChange("synced", "Live gespeichert ✓");
        }
      } catch (err) {
        console.warn("GitHub Live-Sync Fehler:", err);
        if (this.pendingGhTasks.size === 0) {
          this.onStatusChange("offline", "Im Gerät gesichert (Cloud-Retry)");
        }
      }
    }

    this.ghSyncInFlight = false;
  }

  async pushTaskToGitHub(doc, liveMeta, pagePngBlob) {
    const cleanDoc = { ...doc, dirty: false };
    const safeFile = safeDocFileName(doc.id);
    const allCatalog = await idbGetAll("catalog");

    const blobJobs = [
      this.createGhBlob(JSON.stringify(cleanDoc, null, 2), "utf-8").then((sha) => ({
        path: `documents/${safeFile}`,
        sha,
      })),
      this.createGhBlob(
        JSON.stringify({ courses: this.customCourses, items: allCatalog }, null, 2),
        "utf-8"
      ).then((sha) => ({
        path: "catalog.json",
        sha,
      })),
    ];

    if (liveMeta) {
      blobJobs.push(
        this.createGhBlob(JSON.stringify(liveMeta, null, 2), "utf-8").then((sha) => ({
          path: "_live/status.json",
          sha,
        }))
      );
    }

    if (pagePngBlob && liveMeta) {
      const b64 = await blobToBase64(pagePngBlob);
      const safeFolder = safeFile.replace(/\.json$/, "");
      const pageNum = String(liveMeta.activePageNumber).padStart(3, "0");
      blobJobs.push(
        this.createGhBlob(b64, "base64").then((sha) => [
          { path: "_live/current_page.png", sha },
          { path: `pages/${safeFolder}/page_${pageNum}.png`, sha },
        ])
      );
    }

    const resolved = await Promise.all(blobJobs);
    const treeEntries = resolved.flat().map((entry) => ({
      path: entry.path,
      mode: "100644",
      type: "blob",
      sha: entry.sha,
    }));

    const pageInfo = liveMeta ? ` (Seite ${liveMeta.activePageNumber})` : "";
    await this.commitTreeEntries(treeEntries, `Live sync [${doc.course}]: ${doc.title}${pageInfo}`);
  }

  async commitTreeEntries(treeEntries, message) {
    const repo = this.ghConfig.repo;

    for (let attempt = 0; attempt < 3; attempt++) {
      const { headCommitSha, treeSha } = await this.fetchGhHeadAndTree(attempt > 0);

      const newTreeRes = await fetch(`https://api.github.com/repos/${repo}/git/trees`, {
        method: "POST",
        headers: this.ghHeaders({ "Content-Type": "application/json" }),
        body: JSON.stringify({ base_tree: treeSha, tree: treeEntries }),
      });
      if (!newTreeRes.ok) throw new Error(`GitHub Tree Fehler (${newTreeRes.status})`);
      const newTree = await newTreeRes.json();

      const commitRes = await fetch(`https://api.github.com/repos/${repo}/git/commits`, {
        method: "POST",
        headers: this.ghHeaders({ "Content-Type": "application/json" }),
        body: JSON.stringify({
          message,
          tree: newTree.sha,
          parents: [headCommitSha],
        }),
      });
      if (!commitRes.ok) throw new Error(`GitHub Commit Fehler (${commitRes.status})`);
      const newCommit = await commitRes.json();

      const refRes = await fetch(`https://api.github.com/repos/${repo}/git/refs/heads/main`, {
        method: "PATCH",
        headers: this.ghHeaders({ "Content-Type": "application/json" }),
        body: JSON.stringify({ sha: newCommit.sha, force: false }),
      });

      if (refRes.ok) {
        if (this.ghTreeCache) {
          this.ghTreeCache.headCommitSha = newCommit.sha;
          this.ghTreeCache.treeSha = newTree.sha;
          for (const e of treeEntries) {
            this.ghTreeCache.files.set(e.path, e.sha);
          }
        }
        return;
      }

      if (refRes.status !== 422 || attempt === 2) {
        throw new Error(`GitHub Branch Update Fehler (${refRes.status})`);
      }
    }
  }

  async flushDirtyDocuments() {
    if (!this.localApiAvailable && !(this.isCloudAuthenticated() && navigator.onLine)) return;
    const allDocs = await idbGetAll("documents");
    const dirty = allDocs.filter((d) => d.dirty);
    for (const doc of dirty) {
      let ok = false;
      if (this.localApiAvailable) {
        try {
          const res = await fetch("./api/save-live", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ document: { ...doc, dirty: false }, liveMeta: null, pagePngBase64: null }),
          });
          if (res.ok) ok = true;
        } catch {
          // ignore
        }
      }
      if (this.isCloudAuthenticated() && navigator.onLine) {
        try {
          await this.pushTaskToGitHub(doc, null, null);
          ok = true;
        } catch {
          // ignore
        }
      }
      if (ok) {
        doc.dirty = false;
        await idbPut("documents", doc);
      }
    }
  }
}

function inferCourseFromPath(pdfPath) {
  if (!pdfPath) return "NNTI";
  const parts = pdfPath.replace(/^\/+/, "").split("/");
  if (parts[0] === "Assignments" || parts[0] === "Lecture_Slides" || parts[0] === "Imported") {
    if (parts[0] === "Imported" && parts.length >= 3) return parts[1];
    return "NNTI";
  }
  return parts[0] || "NNTI";
}

function normalizeCatalogItem(item) {
  return {
    ...item,
    course: item.course || inferCourseFromPath(item.pdfPath),
    category: item.category || "notebooks",
  };
}

function parseRelPdfPath(relPdf) {
  const parts = relPdf.split("/");
  const fileName = parts[parts.length - 1];
  const stem = fileName.replace(/\.pdf$/i, "");

  if (parts[0] === "Assignments" || parts[0] === "Lecture_Slides") {
    const category = parts[0] === "Lecture_Slides" ? "slides" : "assignments";
    return {
      id: slugifyId(category, stem),
      title: stem,
      course: "NNTI",
      category,
    };
  }

  const course = parts[0] === "Imported" && parts.length >= 3 ? parts[1] : parts[0];
  const lowerRel = relPdf.toLowerCase();
  const isSlide =
    lowerRel.includes("lecture") ||
    lowerRel.includes("slides") ||
    lowerRel.includes("vorlesung") ||
    lowerRel.includes("material") ||
    lowerRel.includes("objectivism");
  const category = isSlide ? "slides" : "assignments";
  return {
    id: slugifyId(`${course}_${category}`, stem),
    title: stem,
    course,
    category,
  };
}

function slugifyId(prefix, stem) {
  return `${prefix}_${stem}`
    .replace(/[^a-zA-Z0-9äöüÄÖÜß_-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .toLowerCase();
}

function safeDocFileName(docId) {
  const clean = String(docId).replace(/[^a-zA-Z0-9äöüÄÖÜß_.-]+/g, "_").replace(/^_+|_+$/g, "");
  return `${clean || "doc"}.json`;
}

function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => {
      const str = String(reader.result || "");
      const idx = str.indexOf(",");
      resolve(idx >= 0 ? str.slice(idx + 1) : str);
    };
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

function arrayBufferToBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  const chunkSize = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

function base64ToArrayBuffer(b64) {
  const clean = b64.replace(/\s+/g, "");
  const bin = atob(clean);
  const len = bin.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    bytes[i] = bin.charCodeAt(i);
  }
  return bytes.buffer;
}
