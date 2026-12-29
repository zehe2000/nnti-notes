import { StorageManager } from "./storage.js?v=5";

const PDFJS_VERSION = "4.8.69";
const PDFJS_MODULE_URL = `https://cdn.jsdelivr.net/npm/pdfjs-dist@${PDFJS_VERSION}/build/pdf.mjs`;
const PDFJS_WORKER_URL = `https://cdn.jsdelivr.net/npm/pdfjs-dist@${PDFJS_VERSION}/build/pdf.worker.mjs`;

let pdfjsLibPromise = null;
async function getPdfJs() {
  if (!pdfjsLibPromise) {
    pdfjsLibPromise = import(PDFJS_MODULE_URL).then((mod) => {
      mod.GlobalWorkerOptions.workerSrc = PDFJS_WORKER_URL;
      return mod;
    });
  }
  return pdfjsLibPromise;
}

const DEFAULT_PAGE_W = 840;
const DEFAULT_PAGE_H = 1188;
const RENDER_SCALE = 2;

const DEFAULT_SWATCHES = [
  "#0f172a", // Adaptive Neutral (Schwarz im Hellmodus, Weiß im Darkmode)
  "#3b82f6", // Blau
  "#ef4444", // Rot
  "#22c55e", // Grün
  "#facc15", // Gelb
  "#f97316", // Orange
  "#a855f7", // Lila
];

const PRESET_COLORS = [
  "#0f172a", "#f8fafc", "#64748b", "#ef4444", "#f97316", "#f59e0b",
  "#facc15", "#84cc16", "#22c55e", "#10b981", "#14b8a6", "#06b6d4",
  "#0ea5e9", "#3b82f6", "#2563eb", "#6366f1", "#8b5cf6", "#a855f7",
  "#d946ef", "#ec4899", "#f43f5e", "#78350f", "#1e3a8a", "#064e3b",
];

const SCALE_SPEC = {
  pen: { min: 1, max: 50, defaultVal: 5, label: "Stiftstärke" },
  highlighter: { min: 5, max: 80, defaultVal: 24, label: "Markerbreite" },
  eraser: { min: 5, max: 100, defaultVal: 24, label: "Radierergröße" },
};

function loadSavedToolSettings() {
  try {
    return JSON.parse(localStorage.getItem("master_notes_tool_prefs") || "{}") || {};
  } catch {
    return {};
  }
}

const savedPrefs = loadSavedToolSettings();

// --- App State ---
const state = {
  darkMode: savedPrefs.darkMode !== undefined ? Boolean(savedPrefs.darkMode) : true,
  tool: "pen", // 'pen' | 'highlighter' | 'eraser' | 'lasso' | 'pan'
  lastDrawTool: "pen",
  sizeControls: "idle",
  eraserMode: savedPrefs.eraserMode || "stroke", // 'stroke' | 'area'
  scales: {
    pen: Number(savedPrefs.penScale) || SCALE_SPEC.pen.defaultVal,
    highlighter: Number(savedPrefs.highlighterScale) || SCALE_SPEC.highlighter.defaultVal,
    eraser: Number(savedPrefs.eraserScale) || SCALE_SPEC.eraser.defaultVal,
  },
  swatches:
    Array.isArray(savedPrefs.swatches) && savedPrefs.swatches.length === DEFAULT_SWATCHES.length
      ? [...savedPrefs.swatches]
      : [...DEFAULT_SWATCHES],
  activeSwatchIndex: Number(savedPrefs.activeSwatchIndex) || 0,
  lastPenSwatchIndex: Number(savedPrefs.lastPenSwatchIndex) || 0,
  lastHighlighterSwatchIndex:
    savedPrefs.lastHighlighterSwatchIndex !== undefined
      ? Number(savedPrefs.lastHighlighterSwatchIndex)
      : 4, // Yellow slot
  color: DEFAULT_SWATCHES[0],
  editingSwatchIndex: null,
  penOnly: savedPrefs.penOnly !== undefined ? Boolean(savedPrefs.penOnly) : true,
  selectedCourse: localStorage.getItem("master_selected_course") || "NNTI",
  searchQuery: "",
  currentDoc: null,
  pdfDoc: null,
  activePageIndex: 0,
  pageViews: [],
  undoStacks: new Map(),
  redoStacks: new Map(),
  saveTimer: null,
  pendingSaveTarget: null, // { doc, pageIndex }
  activeDrawingCount: 0,
  lassoSelection: null,
};

state.color = state.swatches[state.activeSwatchIndex] || state.swatches[0];

function persistToolSettings() {
  localStorage.setItem(
    "master_notes_tool_prefs",
    JSON.stringify({
      darkMode: state.darkMode,
      eraserMode: state.eraserMode,
      penScale: state.scales.pen,
      highlighterScale: state.scales.highlighter,
      eraserScale: state.scales.eraser,
      swatches: state.swatches,
      activeSwatchIndex: state.activeSwatchIndex,
      lastPenSwatchIndex: state.lastPenSwatchIndex,
      lastHighlighterSwatchIndex: state.lastHighlighterSwatchIndex,
      penOnly: state.penOnly,
    })
  );
}

// Smart Darkmode ink contrast: standard black ink renders bright white on dark note paper!
const DARK_NEUTRALS = new Set(["#0f172a", "#000000", "#111827", "#1e293b"]);
const LIGHT_NEUTRALS = new Set(["#ffffff", "#f8fafc", "#f1f5f9"]);

function resolveDisplayColor(rawColor, tool = "pen", forDarkPaper = state.darkMode) {
  const lower = (rawColor || "#0f172a").toLowerCase();
  if (tool === "highlighter") return rawColor;
  if (forDarkPaper && DARK_NEUTRALS.has(lower)) return "#f8fafc";
  if (!forDarkPaper && LIGHT_NEUTRALS.has(lower)) return "#0f172a";
  return rawColor;
}

function getPenWidthPt(scaleVal = state.scales.pen) {
  return Math.round((0.55 + scaleVal * 0.36) * 100) / 100;
}

function getHighlighterWidthPt(scaleVal = state.scales.highlighter) {
  return Math.round(scaleVal * 0.65 * 100) / 100;
}

function getEraserRadiusPt(scaleVal = state.scales.eraser) {
  return Math.max(2.5, Math.round(scaleVal * 0.52 * 100) / 100);
}

function getStrokeWidthPt(stroke) {
  if (typeof stroke.widthPt === "number") return stroke.widthPt;
  return stroke.tool === "highlighter" ? (stroke.size || 2.6) * 5.2 : stroke.size || 2.6;
}

function getStrokeBBox(stroke) {
  if (stroke._bbox) return stroke._bbox;
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  const pts = stroke.points || [];
  for (let i = 0; i < pts.length; i++) {
    const x = pts[i][0];
    const y = pts[i][1];
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  }
  const pad = getStrokeWidthPt(stroke) * 0.6 + 2;
  stroke._bbox = { minX: minX - pad, minY: minY - pad, maxX: maxX + pad, maxY: maxY + pad };
  return stroke._bbox;
}

const el = {
  sidebar: document.getElementById("sidebar"),
  sidebarBackdrop: document.getElementById("sidebarBackdrop"),
  openSidebarBtn: document.getElementById("openSidebarBtn"),
  closeSidebarBtn: document.getElementById("closeSidebarBtn"),
  emptyOpenSidebarBtn: document.getElementById("emptyOpenSidebarBtn"),
  emptyNewNoteBtn: document.getElementById("emptyNewNoteBtn"),
  connectionModeBadge: document.getElementById("connectionModeBadge"),
  courseTabs: document.getElementById("courseTabs"),
  addCourseBtn: document.getElementById("addCourseBtn"),
  docSearchInput: document.getElementById("docSearchInput"),
  notebooksList: document.getElementById("notebooksList"),
  assignmentsList: document.getElementById("assignmentsList"),
  slidesList: document.getElementById("slidesList"),
  activeDocTitle: document.getElementById("activeDocTitle"),
  pageIndicator: document.getElementById("pageIndicator"),
  emptyState: document.getElementById("emptyState"),
  pagesContainer: document.getElementById("pagesContainer"),
  viewport: document.getElementById("viewport"),
  workspace: document.querySelector(".workspace"),
  darkModeToggleBtn: document.getElementById("darkModeToggleBtn"),
  syncStatus: document.getElementById("syncStatus"),
  syncStatusText: document.getElementById("syncStatusText"),
  undoBtn: document.getElementById("undoBtn"),
  redoBtn: document.getElementById("redoBtn"),
  penOnlyToggle: document.getElementById("penOnlyToggle"),
  insertPageMenuBtn: document.getElementById("insertPageMenuBtn"),
  insertPageDropdown: document.getElementById("insertPageDropdown"),
  importPdfInput: document.getElementById("importPdfInput"),
  // Sub-toolbar
  subToolbar: document.getElementById("subToolbar"),
  subColorsWrap: document.getElementById("subColorsWrap"),
  colorGroup: document.getElementById("colorGroup"),
  colorEditPopover: document.getElementById("colorEditPopover"),
  colorPresetGrid: document.getElementById("colorPresetGrid"),
  swatchColorPickerInput: document.getElementById("swatchColorPickerInput"),
  resetSwatchesBtn: document.getElementById("resetSwatchesBtn"),
  subEraserModeWrap: document.getElementById("subEraserModeWrap"),
  eraserModeStrokeBtn: document.getElementById("eraserModeStrokeBtn"),
  eraserModeAreaBtn: document.getElementById("eraserModeAreaBtn"),
  subSizeWrap: document.getElementById("subSizeWrap"),
  sizeSliderLabel: document.getElementById("sizeSliderLabel"),
  sizeDecBtn: document.getElementById("sizeDecBtn"),
  sizeRangeInput: document.getElementById("sizeRangeInput"),
  sizeIncBtn: document.getElementById("sizeIncBtn"),
  sizeNumberInput: document.getElementById("sizeNumberInput"),
  sizePreviewDot: document.getElementById("sizePreviewDot"),
  subEraserExtraWrap: document.getElementById("subEraserExtraWrap"),
  clearPageStrokesBtn: document.getElementById("clearPageStrokesBtn"),
  subLassoWrap: document.getElementById("subLassoWrap"),
  lassoHintText: document.getElementById("lassoHintText"),
  lassoToolbarActions: document.getElementById("lassoToolbarActions"),
  lassoDeleteBtn: document.getElementById("lassoDeleteBtn"),
  lassoDuplicateBtn: document.getElementById("lassoDuplicateBtn"),
  lassoClearSelBtn: document.getElementById("lassoClearSelBtn"),
  // Modals
  newNotebookBtn: document.getElementById("newNotebookBtn"),
  newNotebookModal: document.getElementById("newNotebookModal"),
  notebookCourseSelect: document.getElementById("notebookCourseSelect"),
  notebookTitleInput: document.getElementById("notebookTitleInput"),
  notebookPaperSelect: document.getElementById("notebookPaperSelect"),
  cancelNotebookBtn: document.getElementById("cancelNotebookBtn"),
  createNotebookConfirmBtn: document.getElementById("createNotebookConfirmBtn"),
  cloudSettingsBtn: document.getElementById("cloudSettingsBtn"),
  cloudModal: document.getElementById("cloudModal"),
  closeCloudModalBtn: document.getElementById("closeCloudModalBtn"),
  saveCloudConfigBtn: document.getElementById("saveCloudConfigBtn"),
  ghRepoInput: document.getElementById("ghRepoInput"),
  ghTokenInput: document.getElementById("ghTokenInput"),
  ghDisconnectBtn: document.getElementById("ghDisconnectBtn"),
  ghAuthStatus: document.getElementById("ghAuthStatus"),
};

const storage = new StorageManager((kind, text) => {
  el.syncStatus.className = `sync-status ${kind}`;
  el.syncStatusText.textContent = text;
});

const pageObserver = new IntersectionObserver(
  (entries) => {
    for (const entry of entries) {
      if (entry.isIntersecting) {
        const idx = Number(entry.target.dataset.pageIndex);
        const pv = state.pageViews[idx];
        if (pv && !pv.bgRendered) {
          renderPageBackground(pv);
        }
      }
    }
  },
  { root: el.viewport, rootMargin: "1200px 0px" }
);

let lastCatalogItems = [];

// --- Boot ---
async function boot() {
  if ("serviceWorker" in navigator) {
    navigator.serviceWorker
      .register("./sw.js?v=8")
      .then((reg) => reg.update().catch(() => {}))
      .catch(() => {});
  }

  if (window.innerWidth <= 1024) {
    setSidebarOpen(false);
  }

  try {
    applyDarkModeUI(false);
    if (el.penOnlyToggle) {
      el.penOnlyToggle.classList.toggle("active", state.penOnly);
      el.penOnlyToggle.textContent = state.penOnly ? "🖊️ Nur S-Pen" : "👆 Finger + Stift";
    }
    buildColorPresetGrid();
    renderColorSwatches();
    bindUIEvents();
    updateEraserModeUI();
    refreshSubToolbarUI();
  } catch (uiErr) {
    console.error("UI Init Warnung:", uiErr);
  }

  await storage.init();
  if (el.connectionModeBadge) {
    el.connectionModeBadge.textContent = storage.getModeLabel();
  }
  await refreshCatalogUI(false);

  if (!storage.localApiAvailable && !storage.isCloudAuthenticated()) {
    el.cloudSettingsBtn?.click();
  }

  const lastDocId = localStorage.getItem("nnti_last_doc_id");
  if (lastDocId) {
    const item = lastCatalogItems.find((x) => x.id === lastDocId);
    if (item) {
      openCatalogItem(item).catch(() => {});
    }
  }
}

// --- Dark Mode ---
function applyDarkModeUI(rerenderPages = true) {
  document.body.classList.toggle("dark-mode", state.darkMode);
  if (el.darkModeToggleBtn) {
    el.darkModeToggleBtn.classList.toggle("active", state.darkMode);
    el.darkModeToggleBtn.textContent = state.darkMode ? "🌙 Dark" : "☀️ Hell";
  }
  renderColorSwatches();
  updateSizePreviewDot();

  if (rerenderPages && state.pageViews.length > 0) {
    for (const pv of state.pageViews) {
      if (pv.page.type !== "pdf") {
        pv.bgRendered = false;
        pv.renderingPromise = null;
        renderPageBackground(pv);
      }
      renderPageStrokes(pv);
    }
  }
}

// --- Swatches & 2nd-Click Color Popover ---
function renderColorSwatches() {
  el.colorGroup.innerHTML = "";
  state.swatches.forEach((hex, idx) => {
    const btn = document.createElement("button");
    btn.className = `color-swatch ${idx === state.activeSwatchIndex ? "active" : ""}`;
    const displayHex = resolveDisplayColor(hex, state.tool === "highlighter" ? "highlighter" : "pen");
    btn.style.background = displayHex;
    btn.title =
      idx === state.activeSwatchIndex
        ? "Erneut antippen, um diese Farbe zu ändern"
        : "Farbe auswählen (2. Klick ändert Farbe)";

    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      if (state.activeSwatchIndex === idx) {
        // 2nd click on the ALREADY active color dot -> open color editor popover!
        openColorEditPopover(idx, btn);
        return;
      }
      closeColorEditPopover();
      selectSwatchIndex(idx);
    });

    el.colorGroup.appendChild(btn);
  });
}

function selectSwatchIndex(idx) {
  state.activeSwatchIndex = idx;
  state.color = state.swatches[idx];

  if (state.tool === "lasso" && state.lassoSelection) {
    renderColorSwatches();
    recolorLassoSelection(state.color);
    return;
  }

  if (state.tool === "pen") state.lastPenSwatchIndex = idx;
  if (state.tool === "highlighter") state.lastHighlighterSwatchIndex = idx;
  renderColorSwatches();
  updateSizePreviewDot();
  persistToolSettings();

  if (state.tool === "eraser" || state.tool === "pan") {
    setActiveTool(state.lastDrawTool || "pen");
  }
}

function buildColorPresetGrid() {
  el.colorPresetGrid.innerHTML = "";
  for (const hex of PRESET_COLORS) {
    const dot = document.createElement("button");
    dot.className = "preset-dot";
    dot.style.background = hex;
    dot.addEventListener("click", (e) => {
      e.stopPropagation();
      applyEditedSwatchColor(hex);
      closeColorEditPopover();
    });
    el.colorPresetGrid.appendChild(dot);
  }
}

function openColorEditPopover(swatchIdx, anchorBtn) {
  state.editingSwatchIndex = swatchIdx;
  const currentHex = state.swatches[swatchIdx] || "#2563eb";
  el.swatchColorPickerInput.value = currentHex.startsWith("#") && currentHex.length === 7 ? currentHex : "#2563eb";
  el.colorEditPopover.classList.remove("hidden");

  const rect = anchorBtn.getBoundingClientRect();
  const popW = 236;
  const left = Math.max(8, Math.min(window.innerWidth - popW - 8, rect.left + rect.width / 2 - popW / 2));
  el.colorEditPopover.style.left = `${left}px`;
  el.colorEditPopover.style.top = `${rect.bottom + 8}px`;
}

function closeColorEditPopover() {
  state.editingSwatchIndex = null;
  el.colorEditPopover.classList.add("hidden");
}

function applyEditedSwatchColor(newHex) {
  if (state.editingSwatchIndex === null) return;
  state.swatches[state.editingSwatchIndex] = newHex;
  state.activeSwatchIndex = state.editingSwatchIndex;
  state.color = newHex;
  if (state.tool === "pen") state.lastPenSwatchIndex = state.activeSwatchIndex;
  if (state.tool === "highlighter") state.lastHighlighterSwatchIndex = state.activeSwatchIndex;
  renderColorSwatches();
  updateSizePreviewDot();
  persistToolSettings();

  if (state.tool === "lasso" && state.lassoSelection) {
    recolorLassoSelection(newHex);
  }
}

// --- Course Tabs & Catalog Rendering ---
function renderCourseTabs() {
  const courses = storage.getCourses();
  el.courseTabs.innerHTML = "";

  const allChip = document.createElement("button");
  allChip.className = `course-chip ${state.selectedCourse === "ALL" ? "active" : ""}`;
  allChip.textContent = "Alle";
  allChip.addEventListener("click", () => selectCourse("ALL"));
  el.courseTabs.appendChild(allChip);

  for (const c of courses) {
    const chip = document.createElement("button");
    chip.className = `course-chip ${state.selectedCourse === c ? "active" : ""}`;
    chip.textContent = c;
    chip.addEventListener("click", () => selectCourse(c));
    el.courseTabs.appendChild(chip);
  }
}

function selectCourse(course) {
  state.selectedCourse = course;
  localStorage.setItem("master_selected_course", course);
  renderCourseTabs();
  renderFilteredDocLists();
}

async function refreshCatalogUI(skipNetwork = false) {
  lastCatalogItems = await storage.getCatalog(skipNetwork);
  const courses = storage.getCourses();
  if (state.selectedCourse !== "ALL" && !courses.includes(state.selectedCourse)) {
    state.selectedCourse = courses[0] || "ALL";
  }
  renderCourseTabs();
  renderFilteredDocLists();
}

function renderFilteredDocLists() {
  const q = state.searchQuery.trim().toLowerCase();
  const filtered = lastCatalogItems.filter((item) => {
    const courseOk = state.selectedCourse === "ALL" || item.course === state.selectedCourse;
    const searchOk =
      !q ||
      item.title.toLowerCase().includes(q) ||
      (item.course || "").toLowerCase().includes(q);
    return courseOk && searchOk;
  });

  const showCourseTag = state.selectedCourse === "ALL";
  renderDocList(
    el.notebooksList,
    filtered.filter((i) => i.category === "notebooks"),
    "Noch keine eigenen Notizen",
    showCourseTag
  );
  renderDocList(
    el.assignmentsList,
    filtered.filter((i) => i.category === "assignments"),
    "Keine Übungen in diesem Fach",
    showCourseTag
  );
  renderDocList(
    el.slidesList,
    filtered.filter((i) => i.category === "slides"),
    "Keine Vorlesungen in diesem Fach",
    showCourseTag
  );
}

function renderDocList(ul, items, emptyText, showCourseTag) {
  ul.innerHTML = "";
  if (items.length === 0) {
    const li = document.createElement("li");
    li.style.cssText = "font-size:0.77rem;color:var(--text-muted);padding:4px 8px;";
    li.textContent = emptyText;
    ul.appendChild(li);
    return;
  }

  for (const item of items) {
    const li = document.createElement("li");
    li.className = `doc-item ${state.currentDoc?.id === item.id ? "active" : ""}`;

    const left = document.createElement("div");
    left.className = "doc-item-left";

    if (showCourseTag && item.course) {
      const tag = document.createElement("span");
      tag.className = "course-mini-tag";
      tag.textContent = item.course;
      left.appendChild(tag);
    }

    const span = document.createElement("span");
    span.className = "doc-item-name";
    span.textContent = item.title;
    left.appendChild(span);
    li.appendChild(left);

    if (item.hasNotes) {
      const dot = document.createElement("span");
      dot.className = "annotated-dot";
      dot.title = "Enthält handschriftliche Notizen";
      li.appendChild(dot);
    }

    li.addEventListener("click", () => {
      openCatalogItem(item);
      if (window.innerWidth <= 1024) setSidebarOpen(false);
    });
    ul.appendChild(li);
  }
}

function setSidebarOpen(open) {
  if (open) {
    el.sidebar.classList.remove("closed");
    el.workspace.classList.remove("full");
    if (window.innerWidth <= 1024) {
      el.sidebarBackdrop.classList.remove("hidden");
    }
  } else {
    el.sidebar.classList.add("closed");
    el.workspace.classList.add("full");
    el.sidebarBackdrop.classList.add("hidden");
  }
}

// --- Opening & Creating Documents (Flushes Pending Save First!) ---
async function openCatalogItem(item) {
  await flushPendingSaveNow();
  clearLassoSelection();
  el.syncStatus.className = "sync-status saving";
  el.syncStatusText.textContent = "Lädt…";

  try {
    let doc = await storage.loadDocument(item.id);
    let pdfDoc = null;

    const pdfPath = doc?.pdfPath || item.pdfPath;
    const course = doc?.course || item.course || "NNTI";
    if (pdfPath) {
      const pdfBytes = await storage.loadPdfBytes(item.id, pdfPath);
      const pdfjs = await getPdfJs();
      pdfDoc = await pdfjs.getDocument({ data: pdfBytes }).promise;

      if (!doc) {
        const pages = [];
        for (let p = 1; p <= pdfDoc.numPages; p++) {
          const pdfPage = await pdfDoc.getPage(p);
          const vp = pdfPage.getViewport({ scale: 1 });
          const normScale = DEFAULT_PAGE_W / vp.width;
          pages.push({
            id: `pdf-${p}`,
            type: "pdf",
            pdfPage: p,
            paper: "none",
            width: Math.round(vp.width * normScale),
            height: Math.round(vp.height * normScale),
            strokes: [],
          });
        }
        doc = {
          id: item.id,
          title: item.title,
          course,
          category: item.category || "assignments",
          pdfPath,
          pages,
          updatedAt: Date.now(),
        };
      } else {
        doc.course = course;
      }
    } else if (!doc) {
      doc = createBlankNotebookObject(item.title, course, "grid", item.id);
    } else {
      doc.course = course;
    }

    state.currentDoc = doc;
    state.pdfDoc = pdfDoc;
    state.activePageIndex = 0;
    state.undoStacks.clear();
    state.redoStacks.clear();
    localStorage.setItem("nnti_last_doc_id", doc.id);

    renderDocumentWorkspace();
    await refreshCatalogUI(true);
    el.syncStatus.className = "sync-status synced";
    el.syncStatusText.textContent = "Bereit ✓";
  } catch (err) {
    console.error(err);
    el.syncStatus.className = "sync-status error";
    el.syncStatusText.textContent = "Fehler beim Öffnen";
    alert(`Konnte Dokument nicht laden: ${err.message}`);
  }
}

function createBlankNotebookObject(title, course = "NNTI", paper = "grid", customId = null) {
  const slug = `${course}_${title}`
    .toLowerCase()
    .replace(/[^a-z0-9äöüß]+/gi, "_")
    .replace(/^_+|_+$/g, "");
  const id = customId || `note_${slug || "notiz"}_${Date.now().toString(36)}`;
  return {
    id,
    title,
    course,
    category: "notebooks",
    pdfPath: null,
    pages: [
      {
        id: `blank-${Date.now().toString(36)}`,
        type: "blank",
        paper,
        width: DEFAULT_PAGE_W,
        height: DEFAULT_PAGE_H,
        strokes: [],
      },
    ],
    updatedAt: Date.now(),
  };
}

// --- Workspace & Page Rendering ---
function renderDocumentWorkspace() {
  pageObserver.disconnect();
  clearLassoSelection();
  state.pageViews = [];
  el.pagesContainer.innerHTML = "";

  const doc = state.currentDoc;
  if (!doc) {
    el.emptyState.classList.remove("hidden");
    return;
  }

  el.emptyState.classList.add("hidden");
  el.activeDocTitle.textContent = `${doc.course ? `[${doc.course}] ` : ""}${doc.title}`;

  doc.pages.forEach((page, idx) => {
    const wrapper = document.createElement("div");
    wrapper.className = "page-wrapper";
    wrapper.dataset.pageIndex = String(idx);

    const headerBar = document.createElement("div");
    headerBar.className = "page-header-bar";
    const label = document.createElement("span");
    const kindText =
      page.type === "pdf"
        ? `PDF-Seite ${page.pdfPage}`
        : `Rechenseite (${paperLabel(page.paper)})`;
    label.textContent = `${doc.course || "Master"} · Seite ${idx + 1} / ${doc.pages.length} · ${kindText}`;
    headerBar.appendChild(label);

    const actions = document.createElement("div");
    actions.className = "page-header-actions";
    if (page.type === "blank" && doc.pages.length > 1) {
      const delBtn = document.createElement("button");
      delBtn.className = "mini-link-btn danger";
      delBtn.textContent = "Seite löschen";
      delBtn.addEventListener("click", () => deleteInsertedPage(idx));
      actions.appendChild(delBtn);
    }
    headerBar.appendChild(actions);
    wrapper.appendChild(headerBar);

    const card = document.createElement("div");
    card.className = `page-card ${idx === state.activePageIndex ? "active-page" : ""}`;
    card.style.aspectRatio = `${page.width} / ${page.height}`;

    const bgCanvas = document.createElement("canvas");
    bgCanvas.className = `bg-canvas ${page.type === "pdf" ? "pdf-bg" : "paper-bg"}`;
    const inkCanvas = document.createElement("canvas");
    inkCanvas.className = "ink-canvas";
    const activeCanvas = document.createElement("canvas");
    activeCanvas.className = "active-canvas";
    updateCanvasTouchAction(activeCanvas);

    for (const c of [bgCanvas, inkCanvas, activeCanvas]) {
      c.width = page.width * RENDER_SCALE;
      c.height = page.height * RENDER_SCALE;
    }

    card.append(bgCanvas, inkCanvas, activeCanvas);
    wrapper.appendChild(card);

    const betweenBar = document.createElement("div");
    betweenBar.className = "insert-between-bar";
    const addGridChip = document.createElement("button");
    addGridChip.className = "insert-chip";
    addGridChip.textContent = "+ Karoseite hier einfügen";
    addGridChip.addEventListener("click", () => insertPageAfter(idx, "grid"));

    const addBlankChip = document.createElement("button");
    addBlankChip.className = "insert-chip";
    addBlankChip.textContent = "+ Blankoseite";
    addBlankChip.addEventListener("click", () => insertPageAfter(idx, "blank"));

    betweenBar.append(addGridChip, addBlankChip);
    wrapper.appendChild(betweenBar);

    el.pagesContainer.appendChild(wrapper);

    const pv = {
      index: idx,
      page,
      wrapper,
      card,
      bgCanvas,
      inkCanvas,
      activeCanvas,
      floatingLassoBar: null,
      bgRendered: false,
      renderingPromise: null,
      redrawScheduled: false,
    };
    state.pageViews.push(pv);

    renderPageStrokes(pv);
    attachDrawingEvents(pv);
    pageObserver.observe(wrapper);
  });

  updateActivePageUI(state.activePageIndex);
  updateUndoRedoButtons();
}

function paperLabel(paper) {
  switch (paper) {
    case "grid": return "Kariert";
    case "dots": return "Gepunktet";
    case "lined": return "Liniert";
    default: return "Blanko";
  }
}

async function renderPageBackground(pv, forceLight = false) {
  if (!forceLight && (pv.bgRendered || pv.renderingPromise)) return pv.renderingPromise;

  const job = (async () => {
    const ctx = pv.bgCanvas.getContext("2d");
    const w = pv.bgCanvas.width;
    const h = pv.bgCanvas.height;

    if (pv.page.type === "pdf" && state.pdfDoc) {
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, w, h);
      const pdfPage = await state.pdfDoc.getPage(pv.page.pdfPage);
      const baseVp = pdfPage.getViewport({ scale: 1 });
      const scale = w / baseVp.width;
      const viewport = pdfPage.getViewport({ scale });
      await pdfPage.render({ canvasContext: ctx, viewport }).promise;
    } else {
      const useDark = state.darkMode && !forceLight;
      ctx.fillStyle = useDark ? "#181c24" : "#ffffff";
      ctx.fillRect(0, 0, w, h);
      drawPaperPattern(ctx, w, h, pv.page.paper || "grid", useDark);
    }

    if (!forceLight) pv.bgRendered = true;
  })();

  if (!forceLight) pv.renderingPromise = job;
  return job;
}

function drawPaperPattern(ctx, w, h, paper, isDark) {
  const step = 28 * RENDER_SCALE;
  ctx.save();

  if (paper === "grid") {
    ctx.strokeStyle = isDark ? "#283142" : "#e2e8f0";
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let x = step; x < w; x += step) {
      ctx.moveTo(x + 0.5, 0);
      ctx.lineTo(x + 0.5, h);
    }
    for (let y = step; y < h; y += step) {
      ctx.moveTo(0, y + 0.5);
      ctx.lineTo(w, y + 0.5);
    }
    ctx.stroke();
  } else if (paper === "lined") {
    const lineStep = 34 * RENDER_SCALE;
    ctx.strokeStyle = isDark ? "#2d3748" : "#cbd5e1";
    ctx.lineWidth = 1.2;
    ctx.beginPath();
    for (let y = lineStep * 2; y < h; y += lineStep) {
      ctx.moveTo(0, y + 0.5);
      ctx.lineTo(w, y + 0.5);
    }
    ctx.stroke();
    ctx.strokeStyle = isDark ? "rgba(248, 113, 113, 0.28)" : "rgba(239, 68, 68, 0.35)";
    ctx.beginPath();
    ctx.moveTo(76 * RENDER_SCALE, 0);
    ctx.lineTo(76 * RENDER_SCALE, h);
    ctx.stroke();
  } else if (paper === "dots") {
    ctx.fillStyle = isDark ? "#475569" : "#94a3b8";
    for (let x = step; x < w; x += step) {
      for (let y = step; y < h; y += step) {
        ctx.beginPath();
        ctx.arc(x, y, 1.3 * RENDER_SCALE, 0, Math.PI * 2);
        ctx.fill();
      }
    }
  }
  ctx.restore();
}

// --- High-Speed Batched Vector Stroke Rendering (~50x faster for 120Hz Erasing!) ---
function schedulePageStrokesRedraw(pv) {
  if (pv.redrawScheduled) return;
  pv.redrawScheduled = true;
  requestAnimationFrame(() => {
    pv.redrawScheduled = false;
    renderPageStrokes(pv);
  });
}

function renderPageStrokes(pv, targetCtx = null, forDarkPaper = state.darkMode) {
  const ctx = targetCtx || pv.inkCanvas.getContext("2d");
  if (!targetCtx) {
    ctx.clearRect(0, 0, pv.inkCanvas.width, pv.inkCanvas.height);
  }
  const strokes = pv.page.strokes || [];
  // Draw highlighters first (underneath pen ink) so pen text always stays razor-sharp!
  for (let i = 0; i < strokes.length; i++) {
    if (strokes[i].tool === "highlighter") {
      drawStrokeOnContext(ctx, strokes[i], forDarkPaper);
    }
  }
  for (let i = 0; i < strokes.length; i++) {
    if (strokes[i].tool !== "highlighter") {
      drawStrokeOnContext(ctx, strokes[i], forDarkPaper);
    }
  }
}

function drawStrokeOnContext(ctx, stroke, forDarkPaper = state.darkMode) {
  const pts = stroke.points;
  if (!pts || pts.length === 0) return;

  const baseWidth = getStrokeWidthPt(stroke);
  const displayColor = resolveDisplayColor(stroke.color, stroke.tool, forDarkPaper);

  ctx.save();
  ctx.scale(RENDER_SCALE, RENDER_SCALE);
  ctx.lineCap = "round";
  ctx.lineJoin = "round";

  if (stroke.tool === "highlighter") {
    ctx.globalAlpha = forDarkPaper ? 0.38 : 0.36;
    ctx.globalCompositeOperation = forDarkPaper ? "source-over" : "multiply";
    ctx.strokeStyle = displayColor;
    ctx.lineWidth = baseWidth;
    traceSmoothPath(ctx, pts);
    ctx.stroke();
  } else {
    ctx.strokeStyle = displayColor;
    ctx.fillStyle = displayColor;

    if (pts.length === 1) {
      const r = Math.max(0.5, (baseWidth * (0.65 + (pts[0][2] ?? 0.5) * 0.7)) / 2);
      ctx.beginPath();
      ctx.arc(pts[0][0], pts[0][1], r, 0, Math.PI * 2);
      ctx.fill();
    } else {
      // Batch contiguous segments of similar pressure into a single GPU stroke call!
      let currentBatchWidth = -1;
      let pathOpen = false;

      for (let i = 1; i < pts.length; i++) {
        const p0 = pts[i - 1];
        const p1 = pts[i];
        const prevMidX = i === 1 ? p0[0] : (pts[i - 2][0] + p0[0]) / 2;
        const prevMidY = i === 1 ? p0[1] : (pts[i - 2][1] + p0[1]) / 2;
        const midX = (p0[0] + p1[0]) / 2;
        const midY = (p0[1] + p1[1]) / 2;

        const pressure = p1[2] ?? 0.5;
        const widthFactor = 0.62 + Math.min(1.25, Math.max(0.15, pressure)) * 0.78;
        const segWidth = baseWidth * widthFactor;

        if (!pathOpen || Math.abs(segWidth - currentBatchWidth) > 0.26) {
          if (pathOpen) ctx.stroke();
          ctx.beginPath();
          ctx.lineWidth = segWidth;
          currentBatchWidth = segWidth;
          ctx.moveTo(prevMidX, prevMidY);
          pathOpen = true;
        }
        ctx.quadraticCurveTo(p0[0], p0[1], midX, midY);
      }
      if (pathOpen) ctx.stroke();
    }
  }
  ctx.restore();
}

function traceSmoothPath(ctx, pts) {
  ctx.beginPath();
  if (pts.length === 1) {
    ctx.moveTo(pts[0][0], pts[0][1]);
    ctx.lineTo(pts[0][0] + 0.1, pts[0][1] + 0.1);
    return;
  }
  ctx.moveTo(pts[0][0], pts[0][1]);
  for (let i = 1; i < pts.length - 1; i++) {
    const midX = (pts[i][0] + pts[i + 1][0]) / 2;
    const midY = (pts[i][1] + pts[i + 1][1]) / 2;
    ctx.quadraticCurveTo(pts[i][0], pts[i][1], midX, midY);
  }
  const last = pts[pts.length - 1];
  ctx.lineTo(last[0], last[1]);
}

// --- Sub-Toolbar, Numeric Scale & Tool Switching ---
function setActiveTool(newTool) {
  closeColorEditPopover();
  if (state.tool === "lasso" && newTool !== "lasso") {
    clearLassoSelection();
  }
  if (state.tool === "pen" || state.tool === "highlighter") {
    state.lastDrawTool = state.tool;
  }

  state.tool = newTool;
  state.sizeControls = "idle";
  if (newTool === "highlighter") {
    state.activeSwatchIndex = state.lastHighlighterSwatchIndex;
    state.color = state.swatches[state.activeSwatchIndex] || "#facc15";
  } else if (newTool === "pen") {
    state.activeSwatchIndex = state.lastPenSwatchIndex;
    state.color = state.swatches[state.activeSwatchIndex] || "#0f172a";
  }

  renderColorSwatches();
  document
    .querySelectorAll(".tool-btn")
    .forEach((b) => b.classList.toggle("active", b.dataset.tool === newTool));
  state.pageViews.forEach((pv) => updateCanvasTouchAction(pv.activeCanvas));
  refreshSubToolbarUI();
  persistToolSettings();
}

function updateEraserModeUI() {
  el.eraserModeStrokeBtn.classList.toggle("active", state.eraserMode === "stroke");
  el.eraserModeAreaBtn.classList.toggle("active", state.eraserMode === "area");
}

function refreshSubToolbarUI() {
  const t = state.tool;
  const showSizeControls = Boolean(SCALE_SPEC[t]) && state.sizeControls === "open";
  el.subSizeWrap.classList.toggle("hidden", !showSizeControls);
  document.querySelectorAll('[aria-controls="subSizeWrap"]').forEach((button) => {
    button.setAttribute("aria-expanded", String(showSizeControls && button.dataset.tool === t));
  });

  if (t === "pan") {
    el.subToolbar.classList.add("hidden");
    return;
  }
  el.subToolbar.classList.remove("hidden");

  const hasLassoSel = Boolean(state.lassoSelection && state.lassoSelection.indices.size > 0);
  el.subColorsWrap.classList.toggle(
    "hidden",
    !(t === "pen" || t === "highlighter" || (t === "lasso" && hasLassoSel))
  );
  el.subEraserModeWrap.classList.toggle("hidden", t !== "eraser");
  el.subEraserExtraWrap.classList.toggle("hidden", t !== "eraser");
  el.subLassoWrap.classList.toggle("hidden", t !== "lasso");

  if (t === "lasso") {
    el.lassoHintText.classList.toggle("hidden", hasLassoSel);
    el.lassoToolbarActions.classList.toggle("hidden", !hasLassoSel);
  }

  if (SCALE_SPEC[t]) {
    const spec = SCALE_SPEC[t];
    const val = state.scales[t];
    el.sizeSliderLabel.textContent = spec.label;
    el.sizeRangeInput.min = String(spec.min);
    el.sizeRangeInput.max = String(spec.max);
    el.sizeRangeInput.value = String(val);
    el.sizeNumberInput.min = String(spec.min);
    el.sizeNumberInput.max = String(spec.max);
    el.sizeNumberInput.value = String(val);
    updateSizePreviewDot();
  }
}

function setCurrentToolScale(rawVal) {
  const t = state.tool;
  const spec = SCALE_SPEC[t];
  if (!spec) return;
  const clamped = Math.max(spec.min, Math.min(spec.max, Math.round(Number(rawVal) || spec.defaultVal)));
  state.scales[t] = clamped;
  el.sizeRangeInput.value = String(clamped);
  el.sizeNumberInput.value = String(clamped);
  updateSizePreviewDot();
  persistToolSettings();
}

function updateSizePreviewDot() {
  const t = state.tool;
  const dot = el.sizePreviewDot;
  if (t === "eraser") {
    const diam = Math.max(5, Math.min(24, Math.round(getEraserRadiusPt() * 0.65)));
    dot.style.width = `${diam}px`;
    dot.style.height = `${diam}px`;
    dot.style.background = "rgba(239, 68, 68, 0.2)";
    dot.style.border = "1.5px solid #ef4444";
  } else if (t === "highlighter") {
    const diam = Math.max(5, Math.min(24, Math.round(getHighlighterWidthPt() * 0.55)));
    dot.style.width = `${diam}px`;
    dot.style.height = `${diam}px`;
    dot.style.background = state.color;
    dot.style.opacity = "0.6";
    dot.style.border = "none";
  } else {
    const diam = Math.max(2, Math.min(24, Math.round(getPenWidthPt() * 1.3)));
    dot.style.width = `${diam}px`;
    dot.style.height = `${diam}px`;
    dot.style.background = resolveDisplayColor(state.color, "pen", false);
    dot.style.opacity = "1";
    dot.style.border = "none";
  }
}

// --- Drawing input ---
function shouldAcceptPointer(e) {
  if (state.tool === "pan") return false;
  if (e.pointerType === "pen" || e.pointerType === "mouse") return true;
  if (e.pointerType === "touch") return !state.penOnly;
  return true;
}

const isSamsungInternet = /\bSamsungBrowser\//.test(navigator.userAgent);

function isPenEraserHeld(e) {
  if (e.pointerType !== "pen") return false;
  if ((e.buttons & (2 | 32)) !== 0) return true;

  // Samsung Internet on the Tab S6 Lite reports button 0 on moves while
  // the side button is held and -1 after release. Both can have buttons=1.
  return isSamsungInternet && e.type === "pointermove" && e.button === 0 && e.buttons === 1;
}

function hasPenContact(e) {
  // Some Android browsers report the primary button even when the pen is hovering.
  return e.pressure > 0;
}

function configureActiveCanvasStyle(canvas, tool) {
  if (tool === "highlighter") {
    canvas.style.opacity = state.darkMode ? "0.4" : "0.36";
    canvas.style.mixBlendMode = state.darkMode ? "normal" : "multiply";
  } else {
    canvas.style.opacity = "1";
    canvas.style.mixBlendMode = "normal";
  }
}

function drawEraserCursor(ctx, canvas, x, y) {
  const r = getEraserRadiusPt();
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.save();
  ctx.scale(RENDER_SCALE, RENDER_SCALE);
  ctx.beginPath();
  ctx.arc(x, y, r, 0, Math.PI * 2);
  if (state.eraserMode === "area") {
    ctx.fillStyle = "rgba(59, 130, 246, 0.16)";
    ctx.fill();
    ctx.lineWidth = 1.6;
    ctx.strokeStyle = "rgba(59, 130, 246, 0.92)";
  } else {
    ctx.fillStyle = "rgba(239, 68, 68, 0.16)";
    ctx.fill();
    ctx.lineWidth = 1.6;
    ctx.strokeStyle = "rgba(239, 68, 68, 0.9)";
  }
  ctx.stroke();
  ctx.restore();
}

// Instant 0.01ms GPU visual punch-out on inkCanvas during Area Erasing!
function punchOutInkCapsuleGPU(pv, fromPt, toPt, radius) {
  const ctx = pv.inkCanvas.getContext("2d");
  ctx.save();
  ctx.scale(RENDER_SCALE, RENDER_SCALE);
  ctx.globalCompositeOperation = "destination-out";
  ctx.strokeStyle = "#000000";
  ctx.fillStyle = "#000000";
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  ctx.lineWidth = radius * 2;

  if (!fromPt || (fromPt[0] === toPt[0] && fromPt[1] === toPt[1])) {
    ctx.beginPath();
    ctx.arc(toPt[0], toPt[1], radius, 0, Math.PI * 2);
    ctx.fill();
  } else {
    ctx.beginPath();
    ctx.moveTo(fromPt[0], fromPt[1]);
    ctx.lineTo(toPt[0], toPt[1]);
    ctx.stroke();
  }
  ctx.restore();
}

function drawIncrementalSegment(ctx, stroke, fromIdx) {
  const pts = stroke.points;
  if (!pts || pts.length === 0) return;

  const baseWidth = getStrokeWidthPt(stroke);
  const isHighlighter = stroke.tool === "highlighter";
  const displayColor = resolveDisplayColor(stroke.color, stroke.tool, state.darkMode);

  ctx.save();
  ctx.scale(RENDER_SCALE, RENDER_SCALE);
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  ctx.globalAlpha = 1.0;
  ctx.globalCompositeOperation = "source-over";
  ctx.strokeStyle = displayColor;
  ctx.fillStyle = displayColor;

  if (pts.length === 1) {
    const p0 = pts[0];
    const r = isHighlighter
      ? baseWidth / 2
      : Math.max(0.5, (baseWidth * (0.65 + (p0[2] ?? 0.5) * 0.7)) / 2);
    ctx.beginPath();
    ctx.arc(p0[0], p0[1], r, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
    return;
  }

  for (let i = Math.max(1, fromIdx); i < pts.length; i++) {
    const p0 = pts[i - 1];
    const p1 = pts[i];
    const prevMidX = i === 1 ? p0[0] : (pts[i - 2][0] + p0[0]) / 2;
    const prevMidY = i === 1 ? p0[1] : (pts[i - 2][1] + p0[1]) / 2;
    const midX = (p0[0] + p1[0]) / 2;
    const midY = (p0[1] + p1[1]) / 2;

    if (isHighlighter) {
      ctx.lineWidth = baseWidth;
    } else {
      const pressure = p1[2] ?? 0.5;
      const widthFactor = 0.62 + Math.min(1.25, Math.max(0.15, pressure)) * 0.78;
      ctx.lineWidth = baseWidth * widthFactor;
    }

    ctx.beginPath();
    ctx.moveTo(prevMidX, prevMidY);
    ctx.quadraticCurveTo(p0[0], p0[1], midX, midY);
    ctx.stroke();
  }

  ctx.restore();
}

function attachDrawingEvents(pv) {
  const canvas = pv.activeCanvas;
  const activeCtx = canvas.getContext("2d");

  let activePointerId = null;
  let currentStroke = null;
  let drawnPointIndex = 0;
  let effectiveTool = null;
  let erasedAnyInDrag = false;
  let snapshotBeforeErase = null;
  let lastEraserPt = null;

  let lassoPoly = null;
  let lassoMoving = false;
  let lassoLastDragPt = null;
  let lassoMovedAny = false;
  let snapshotBeforeLassoMove = null;

  const preventTouchScrollWhilePenDown = (ev) => {
    const hasStylusTouch =
      ev.touches &&
      Array.from(ev.touches).some((t) => t.touchType === "stylus");
    if (state.activeDrawingCount > 0 || (hasStylusTouch && state.tool !== "pan")) {
      if (ev.cancelable) ev.preventDefault();
    }
  };
  canvas.addEventListener("touchstart", preventTouchScrollWhilePenDown, { passive: false });
  canvas.addEventListener("touchmove", preventTouchScrollWhilePenDown, { passive: false });

  canvas.addEventListener("contextmenu", (e) => e.preventDefault());

  canvas.addEventListener("pointerleave", () => {
    if (activePointerId === null && (!state.lassoSelection || state.lassoSelection.pageIndex !== pv.index)) {
      activeCtx.clearRect(0, 0, canvas.width, canvas.height);
    }
  });

  const startTool = (tool, pt) => {
    effectiveTool = tool;
    configureActiveCanvasStyle(canvas, effectiveTool);

    if (effectiveTool === "lasso") {
      const sel = state.lassoSelection;
      if (
        sel &&
        sel.pageIndex === pv.index &&
        sel.indices.size > 0 &&
        isPointInBBox(pt[0], pt[1], sel.bbox, 10)
      ) {
        lassoMoving = true;
        lassoMovedAny = false;
        lassoLastDragPt = pt;
        snapshotBeforeLassoMove = cloneStrokes(pv.page.strokes);
        hideFloatingLassoBar(pv);
      } else {
        clearLassoSelection();
        lassoMoving = false;
        lassoPoly = [[pt[0], pt[1]]];
        drawLassoLoop(activeCtx, canvas, lassoPoly);
      }
      return;
    }

    if (state.lassoSelection) {
      clearLassoSelection();
    }
    activeCtx.clearRect(0, 0, canvas.width, canvas.height);

    if (effectiveTool === "eraser") {
      erasedAnyInDrag = false;
      snapshotBeforeErase = cloneStrokes(pv.page.strokes);
      lastEraserPt = pt;
      drawEraserCursor(activeCtx, canvas, pt[0], pt[1]);
      if (applyEraserStep(pv, null, pt)) {
        erasedAnyInDrag = true;
      }
    } else {
      pushUndoState(pv.page.id, cloneStrokes(pv.page.strokes));
      const widthPt =
        effectiveTool === "highlighter" ? getHighlighterWidthPt() : getPenWidthPt();
      currentStroke = {
        tool: effectiveTool,
        color: state.color,
        widthPt,
        points: [pt],
      };
      drawnPointIndex = 0;
      drawIncrementalSegment(activeCtx, currentStroke, 0);
    }
  };

  const startContact = (e, tool) => {
    closeColorEditPopover();
    e.preventDefault();
    activePointerId = e.pointerId;
    state.activeDrawingCount++;

    try {
      canvas.setPointerCapture(e.pointerId);
    } catch {
      // Capture can fail after the pointer has been released.
    }

    updateActivePageUI(pv.index);
    startTool(tool, getLogicalPoint(e, pv));
  };

  canvas.addEventListener("pointerdown", (e) => {
    if (activePointerId !== null || !shouldAcceptPointer(e)) return;
    if (e.pointerType === "mouse" && e.button !== 0) return;
    if (e.pointerType === "pen" && !hasPenContact(e)) return;
    startContact(e, isPenEraserHeld(e) ? "eraser" : state.tool);
  });

  canvas.addEventListener("pointermove", (e) => {
    if (e.pointerType === "pen") {
      const eraserHeld = isPenEraserHeld(e);
      const contact = hasPenContact(e);
      if (e.pointerId === activePointerId && !contact) {
        finishContact(e);
      }
      if (activePointerId === null) {
        // If the barrel button is already held, touching down can arrive as pointermove.
        if (contact && eraserHeld && shouldAcceptPointer(e)) {
          startContact(e, "eraser");
        } else if (!state.lassoSelection || state.lassoSelection.pageIndex !== pv.index) {
          activeCtx.clearRect(0, 0, canvas.width, canvas.height);
          if (!contact && (eraserHeld || state.tool === "eraser") && shouldAcceptPointer(e)) {
            configureActiveCanvasStyle(canvas, "eraser");
            const pt = getLogicalPoint(e, pv);
            drawEraserCursor(activeCtx, canvas, pt[0], pt[1]);
          }
        }
        return;
      }
      if (e.pointerId === activePointerId) {
        const tool = eraserHeld ? "eraser" : state.tool;
        if (effectiveTool !== tool && tool !== "pan") {
          // Close the old segment before using the new tool. Samples from before
          // the transition must not erase the path the pen just drew.
          e.preventDefault();
          finishTool();
          startTool(tool, getLogicalPoint(e, pv));
          return;
        }
      }
    }

    if (e.pointerId !== activePointerId) return;
    e.preventDefault();

    const events = typeof e.getCoalescedEvents === "function" ? e.getCoalescedEvents() : [e];
    const samples = events.length > 0 ? events : [e];

    if (effectiveTool === "lasso") {
      const latestPt = getLogicalPoint(samples[samples.length - 1], pv);
      if (lassoMoving && state.lassoSelection) {
        const dx = latestPt[0] - lassoLastDragPt[0];
        const dy = latestPt[1] - lassoLastDragPt[1];
        if (Math.abs(dx) > 0.1 || Math.abs(dy) > 0.1) {
          translateSelectedStrokes(pv, state.lassoSelection.indices, dx, dy);
          state.lassoSelection.bbox.minX += dx;
          state.lassoSelection.bbox.maxX += dx;
          state.lassoSelection.bbox.minY += dy;
          state.lassoSelection.bbox.maxY += dy;
          lassoLastDragPt = latestPt;
          lassoMovedAny = true;
          schedulePageStrokesRedraw(pv);
          drawLassoSelectionBox(pv, state.lassoSelection.bbox);
        }
      } else if (lassoPoly) {
        for (const ev of samples) {
          const pt = getLogicalPoint(ev, pv);
          const last = lassoPoly[lassoPoly.length - 1];
          if ((pt[0] - last[0]) ** 2 + (pt[1] - last[1]) ** 2 >= 2) {
            lassoPoly.push([pt[0], pt[1]]);
          }
        }
        drawLassoLoop(activeCtx, canvas, lassoPoly);
      }
      return;
    }

    if (effectiveTool === "eraser") {
      let prevPt = lastEraserPt;
      for (const ev of samples) {
        const pt = getLogicalPoint(ev, pv);
        if (applyEraserStep(pv, prevPt, pt)) {
          erasedAnyInDrag = true;
        }
        prevPt = pt;
      }
      lastEraserPt = prevPt;
      if (prevPt) {
        drawEraserCursor(activeCtx, canvas, prevPt[0], prevPt[1]);
      }
    } else if (currentStroke) {
      const startIdx = currentStroke.points.length;
      for (const ev of samples) {
        const pt = getLogicalPoint(ev, pv);
        const last = currentStroke.points[currentStroke.points.length - 1];
        const dx = pt[0] - last[0];
        const dy = pt[1] - last[1];
        if (dx * dx + dy * dy >= 0.35) {
          currentStroke.points.push(pt);
        }
      }
      if (currentStroke.points.length > startIdx) {
        drawIncrementalSegment(activeCtx, currentStroke, Math.max(1, drawnPointIndex));
        drawnPointIndex = currentStroke.points.length;
      }
    }
  });

  const finishTool = () => {
    if (effectiveTool === "lasso") {
      if (lassoMoving) {
        lassoMoving = false;
        if (lassoMovedAny && snapshotBeforeLassoMove) {
          pushUndoState(pv.page.id, snapshotBeforeLassoMove);
          renderPageStrokes(pv);
          commitEditAndSave(pv.index);
        }
        snapshotBeforeLassoMove = null;
        if (state.lassoSelection) {
          drawLassoSelectionBox(pv, state.lassoSelection.bbox);
          showFloatingLassoBar(pv, state.lassoSelection.bbox);
        }
      } else if (lassoPoly) {
        finalizeLassoPolygon(pv, lassoPoly);
        lassoPoly = null;
      }
      effectiveTool = null;
      updateUndoRedoButtons();
      return;
    }

    activeCtx.clearRect(0, 0, canvas.width, canvas.height);
    configureActiveCanvasStyle(canvas, "pen");
    lastEraserPt = null;

    if (effectiveTool === "eraser") {
      if (erasedAnyInDrag && snapshotBeforeErase) {
        pushUndoState(pv.page.id, snapshotBeforeErase);
        renderPageStrokes(pv); // Crisp vector finalize after instant GPU punch-out
        commitEditAndSave(pv.index);
      }
      snapshotBeforeErase = null;
    } else if (currentStroke) {
      getStrokeBBox(currentStroke);
      pv.page.strokes.push(currentStroke);
      currentStroke = null;
      renderPageStrokes(pv);
      commitEditAndSave(pv.index);
    }

    effectiveTool = null;
    updateUndoRedoButtons();
  };

  const finishContact = (e) => {
    if (e.pointerId !== activePointerId) return;
    activePointerId = null;
    state.activeDrawingCount--;
    finishTool();
  };

  canvas.addEventListener("pointerup", finishContact);
  canvas.addEventListener("pointercancel", finishContact);
  canvas.addEventListener("lostpointercapture", finishContact);
}

function getLogicalPoint(e, pv) {
  const rect = pv.activeCanvas.getBoundingClientRect();
  const x = ((e.clientX - rect.left) / rect.width) * pv.page.width;
  const y = ((e.clientY - rect.top) / rect.height) * pv.page.height;
  const pressure = e.pointerType === "pen" ? e.pressure || 0.5 : 0.5;
  return [
    Math.round(x * 100) / 100,
    Math.round(y * 100) / 100,
    Math.round(pressure * 100) / 100,
  ];
}

// --- 120Hz Zero-Lag Dual Eraser ---
function applyEraserStep(pv, fromPt, toPt) {
  const radius = getEraserRadiusPt();

  if (state.eraserMode === "area") {
    // 1. Instant 0.01ms GPU visual punch-out so screen responds at 120Hz with 0 lag!
    punchOutInkCapsuleGPU(pv, fromPt, toPt, radius);

    // 2. Vector geometry split along segment (with capped subdivision so JSON stays compact)
    if (!fromPt) {
      return eraseAreaVectorAt(pv, toPt[0], toPt[1], radius);
    }
    const dx = toPt[0] - fromPt[0];
    const dy = toPt[1] - fromPt[1];
    const dist = Math.hypot(dx, dy);
    const step = Math.max(2.5, radius * 0.6);
    const steps = Math.max(1, Math.ceil(dist / step));
    let changed = false;
    for (let s = 1; s <= steps; s++) {
      const t = s / steps;
      if (eraseAreaVectorAt(pv, fromPt[0] + dx * t, fromPt[1] + dy * t, radius)) {
        changed = true;
      }
    }
    return changed;
  }

  // Stroke Eraser: fast bbox reject + single rAF-throttled page redraw!
  let deleted = false;
  if (!fromPt) {
    deleted = eraseWholeStrokesVectorAt(pv, toPt[0], toPt[1], radius);
  } else {
    const dx = toPt[0] - fromPt[0];
    const dy = toPt[1] - fromPt[1];
    const dist = Math.hypot(dx, dy);
    const step = Math.max(3, radius * 0.7);
    const steps = Math.max(1, Math.ceil(dist / step));
    for (let s = 1; s <= steps; s++) {
      const t = s / steps;
      if (eraseWholeStrokesVectorAt(pv, fromPt[0] + dx * t, fromPt[1] + dy * t, radius)) {
        deleted = true;
      }
    }
  }
  if (deleted) {
    schedulePageStrokesRedraw(pv);
  }
  return deleted;
}

function eraseWholeStrokesVectorAt(pv, x, y, radius) {
  const beforeLen = pv.page.strokes.length;

  pv.page.strokes = pv.page.strokes.filter((stroke) => {
    const bb = getStrokeBBox(stroke);
    if (x < bb.minX - radius || x > bb.maxX + radius || y < bb.minY - radius || y > bb.maxY + radius) {
      return true;
    }
    const hitR = radius + getStrokeWidthPt(stroke) * 0.35;
    const r2 = hitR * hitR;
    const pts = stroke.points;
    for (let i = 0; i < pts.length; i++) {
      const p = pts[i];
      const dx = p[0] - x;
      const dy = p[1] - y;
      if (dx * dx + dy * dy <= r2) return false;
      if (i > 0) {
        const prev = pts[i - 1];
        if (distToSegmentSquared(x, y, prev[0], prev[1], p[0], p[1]) <= r2) {
          return false;
        }
      }
    }
    return true;
  });

  return pv.page.strokes.length !== beforeLen;
}

function eraseAreaVectorAt(pv, cx, cy, radius) {
  const r2 = radius * radius;
  let anyChanged = false;
  const nextStrokes = [];

  for (let sIdx = 0; sIdx < pv.page.strokes.length; sIdx++) {
    const stroke = pv.page.strokes[sIdx];
    const pts = stroke.points;
    if (!pts || pts.length === 0) continue;

    const bb = getStrokeBBox(stroke);
    if (cx < bb.minX - radius || cx > bb.maxX + radius || cy < bb.minY - radius || cy > bb.maxY + radius) {
      nextStrokes.push(stroke);
      continue;
    }

    let intersects = false;
    for (let i = 0; i < pts.length; i++) {
      const p = pts[i];
      if ((p[0] - cx) ** 2 + (p[1] - cy) ** 2 <= r2) {
        intersects = true;
        break;
      }
      if (i > 0 && distToSegmentSquared(cx, cy, pts[i - 1][0], pts[i - 1][1], p[0], p[1]) <= r2) {
        intersects = true;
        break;
      }
    }

    if (!intersects) {
      nextStrokes.push(stroke);
      continue;
    }

    anyChanged = true;

    // Only subdivide segments longer than 2.4pt that actually touch the eraser circle!
    const densePts = [pts[0]];
    const subStep = 2.4;
    for (let i = 1; i < pts.length; i++) {
      const a = pts[i - 1];
      const b = pts[i];
      const segLen = Math.hypot(b[0] - a[0], b[1] - a[1]);
      if (segLen > subStep && distToSegmentSquared(cx, cy, a[0], a[1], b[0], b[1]) <= r2) {
        const count = Math.min(40, Math.ceil(segLen / subStep));
        for (let k = 1; k <= count; k++) {
          const t = k / count;
          densePts.push([
            Math.round((a[0] + (b[0] - a[0]) * t) * 100) / 100,
            Math.round((a[1] + (b[1] - a[1]) * t) * 100) / 100,
            Math.round(((a[2] ?? 0.5) + ((b[2] ?? 0.5) - (a[2] ?? 0.5)) * t) * 100) / 100,
          ]);
        }
      } else {
        densePts.push(b);
      }
    }

    let currentRun = [];
    const wPt = getStrokeWidthPt(stroke);
    for (let i = 0; i < densePts.length; i++) {
      const p = densePts[i];
      const inside = (p[0] - cx) ** 2 + (p[1] - cy) ** 2 <= r2;
      if (inside) {
        if (currentRun.length > 0) {
          const child = { tool: stroke.tool, color: stroke.color, widthPt: wPt, points: currentRun };
          getStrokeBBox(child);
          nextStrokes.push(child);
          currentRun = [];
        }
      } else {
        currentRun.push(p);
      }
    }
    if (currentRun.length > 0) {
      const child = { tool: stroke.tool, color: stroke.color, widthPt: wPt, points: currentRun };
      getStrokeBBox(child);
      nextStrokes.push(child);
    }
  }

  if (anyChanged) {
    pv.page.strokes = nextStrokes;
    return true;
  }
  return false;
}

function distToSegmentSquared(px, py, x1, y1, x2, y2) {
  const l2 = (x2 - x1) ** 2 + (y2 - y1) ** 2;
  if (l2 === 0) return (px - x1) ** 2 + (py - y1) ** 2;
  let t = ((px - x1) * (x2 - x1) + (py - y1) * (y2 - y1)) / l2;
  t = Math.max(0, Math.min(1, t));
  const projX = x1 + t * (x2 - x1);
  const projY = y1 + t * (y2 - y1);
  return (px - projX) ** 2 + (py - projY) ** 2;
}

// --- Lasso Selection ---
function drawLassoLoop(ctx, canvas, poly) {
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  if (!poly || poly.length < 2) return;
  ctx.save();
  ctx.scale(RENDER_SCALE, RENDER_SCALE);
  ctx.beginPath();
  ctx.moveTo(poly[0][0], poly[0][1]);
  for (let i = 1; i < poly.length; i++) {
    ctx.lineTo(poly[i][0], poly[i][1]);
  }
  ctx.closePath();
  ctx.fillStyle = "rgba(59, 130, 246, 0.12)";
  ctx.fill();
  ctx.lineWidth = 1.8;
  ctx.setLineDash([6, 4]);
  ctx.strokeStyle = "#3b82f6";
  ctx.stroke();
  ctx.restore();
}

function finalizeLassoPolygon(pv, poly) {
  const ctx = pv.activeCanvas.getContext("2d");
  ctx.clearRect(0, 0, pv.activeCanvas.width, pv.activeCanvas.height);

  if (!poly || poly.length < 3) {
    clearLassoSelection();
    return;
  }

  const selected = new Set();
  pv.page.strokes.forEach((stroke, idx) => {
    const pts = stroke.points || [];
    if (pts.length === 0) return;
    let inside = 0;
    for (const p of pts) {
      if (isPointInPolygon(p[0], p[1], poly)) inside++;
    }
    if ((pts.length <= 2 && inside >= 1) || inside / pts.length >= 0.45) {
      selected.add(idx);
    }
  });

  if (selected.size === 0) {
    clearLassoSelection();
    return;
  }

  const bbox = computeStrokesBBox(pv.page.strokes, selected);
  state.lassoSelection = {
    pageIndex: pv.index,
    indices: selected,
    bbox,
  };
  drawLassoSelectionBox(pv, bbox);
  showFloatingLassoBar(pv, bbox);
  refreshSubToolbarUI();
}

function isPointInPolygon(x, y, poly) {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const xi = poly[i][0], yi = poly[i][1];
    const xj = poly[j][0], yj = poly[j][1];
    const intersect =
      yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi + 1e-12) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

function computeStrokesBBox(strokes, indexSet) {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const idx of indexSet) {
    const s = strokes[idx];
    if (!s) continue;
    const pad = getStrokeWidthPt(s) / 2 + 4;
    for (const p of s.points) {
      if (p[0] - pad < minX) minX = p[0] - pad;
      if (p[0] + pad > maxX) maxX = p[0] + pad;
      if (p[1] - pad < minY) minY = p[1] - pad;
      if (p[1] + pad > maxY) maxY = p[1] + pad;
    }
  }
  return { minX, minY, maxX, maxY };
}

function isPointInBBox(x, y, bbox, margin = 0) {
  return (
    x >= bbox.minX - margin &&
    x <= bbox.maxX + margin &&
    y >= bbox.minY - margin &&
    y <= bbox.maxY + margin
  );
}

function drawLassoSelectionBox(pv, bbox) {
  const canvas = pv.activeCanvas;
  const ctx = canvas.getContext("2d");
  ctx.clearRect(0, 0, canvas.width, canvas.height);

  ctx.save();
  ctx.scale(RENDER_SCALE, RENDER_SCALE);
  const w = bbox.maxX - bbox.minX;
  const h = bbox.maxY - bbox.minY;

  ctx.fillStyle = "rgba(59, 130, 246, 0.08)";
  ctx.fillRect(bbox.minX, bbox.minY, w, h);

  ctx.lineWidth = 1.6;
  ctx.setLineDash([6, 4]);
  ctx.strokeStyle = "#3b82f6";
  ctx.strokeRect(bbox.minX, bbox.minY, w, h);

  ctx.setLineDash([]);
  ctx.fillStyle = "#3b82f6";
  const corners = [
    [bbox.minX, bbox.minY],
    [bbox.maxX, bbox.minY],
    [bbox.minX, bbox.maxY],
    [bbox.maxX, bbox.maxY],
  ];
  for (const [cx, cy] of corners) {
    ctx.fillRect(cx - 3.5, cy - 3.5, 7, 7);
  }
  ctx.restore();
}

function showFloatingLassoBar(pv, bbox) {
  hideFloatingLassoBar(pv);
  const bar = document.createElement("div");
  bar.className = "lasso-floating-bar";

  const delBtn = document.createElement("button");
  delBtn.className = "danger";
  delBtn.textContent = "🗑️ Löschen";
  delBtn.addEventListener("pointerdown", (e) => e.stopPropagation());
  delBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    deleteLassoSelection();
  });

  const dupBtn = document.createElement("button");
  dupBtn.textContent = "📋 Kopieren";
  dupBtn.addEventListener("pointerdown", (e) => e.stopPropagation());
  dupBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    duplicateLassoSelection();
  });

  const closeBtn = document.createElement("button");
  closeBtn.textContent = "✕";
  closeBtn.addEventListener("pointerdown", (e) => e.stopPropagation());
  closeBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    clearLassoSelection();
  });

  bar.append(delBtn, dupBtn, closeBtn);

  const centerXPercent = (((bbox.minX + bbox.maxX) / 2) / pv.page.width) * 100;
  const clampedX = Math.max(18, Math.min(82, centerXPercent));
  const topPercent = (bbox.minY / pv.page.height) * 100;
  const bottomPercent = (bbox.maxY / pv.page.height) * 100;

  bar.style.left = `${clampedX}%`;
  if (topPercent > 8) {
    bar.style.top = `calc(${topPercent}% - 42px)`;
  } else {
    bar.style.top = `calc(${Math.min(92, bottomPercent)}% + 8px)`;
  }

  pv.card.appendChild(bar);
  pv.floatingLassoBar = bar;
}

function hideFloatingLassoBar(pv) {
  if (pv?.floatingLassoBar) {
    pv.floatingLassoBar.remove();
    pv.floatingLassoBar = null;
  }
}

function clearLassoSelection() {
  if (state.lassoSelection) {
    const pv = state.pageViews[state.lassoSelection.pageIndex];
    if (pv) {
      pv.activeCanvas.getContext("2d").clearRect(0, 0, pv.activeCanvas.width, pv.activeCanvas.height);
      hideFloatingLassoBar(pv);
    }
    state.lassoSelection = null;
    refreshSubToolbarUI();
  }
}

function translateSelectedStrokes(pv, indexSet, dx, dy) {
  for (const idx of indexSet) {
    const stroke = pv.page.strokes[idx];
    if (!stroke) continue;
    for (const p of stroke.points) {
      p[0] = Math.round((p[0] + dx) * 100) / 100;
      p[1] = Math.round((p[1] + dy) * 100) / 100;
    }
    stroke._bbox = null;
  }
}

function deleteLassoSelection() {
  const sel = state.lassoSelection;
  if (!sel || sel.indices.size === 0) return;
  const pv = state.pageViews[sel.pageIndex];
  if (!pv) return;

  pushUndoState(pv.page.id, cloneStrokes(pv.page.strokes));
  pv.page.strokes = pv.page.strokes.filter((_, idx) => !sel.indices.has(idx));
  clearLassoSelection();
  renderPageStrokes(pv);
  updateUndoRedoButtons();
  commitEditAndSave(pv.index);
}

function duplicateLassoSelection() {
  const sel = state.lassoSelection;
  if (!sel || sel.indices.size === 0) return;
  const pv = state.pageViews[sel.pageIndex];
  if (!pv) return;

  pushUndoState(pv.page.id, cloneStrokes(pv.page.strokes));
  const newIndices = new Set();
  for (const idx of sel.indices) {
    const orig = pv.page.strokes[idx];
    if (!orig) continue;
    const copy = cloneStrokes([orig])[0];
    for (const p of copy.points) {
      p[0] = Math.round((p[0] + 18) * 100) / 100;
      p[1] = Math.round((p[1] + 18) * 100) / 100;
    }
    getStrokeBBox(copy);
    newIndices.add(pv.page.strokes.length);
    pv.page.strokes.push(copy);
  }

  renderPageStrokes(pv);
  const newBBox = computeStrokesBBox(pv.page.strokes, newIndices);
  state.lassoSelection = {
    pageIndex: pv.index,
    indices: newIndices,
    bbox: newBBox,
  };
  drawLassoSelectionBox(pv, newBBox);
  showFloatingLassoBar(pv, newBBox);
  updateUndoRedoButtons();
  commitEditAndSave(pv.index);
}

function recolorLassoSelection(newColor) {
  const sel = state.lassoSelection;
  if (!sel || sel.indices.size === 0) return false;
  const pv = state.pageViews[sel.pageIndex];
  if (!pv) return false;

  pushUndoState(pv.page.id, cloneStrokes(pv.page.strokes));
  for (const idx of sel.indices) {
    if (pv.page.strokes[idx]) {
      pv.page.strokes[idx].color = newColor;
    }
  }
  renderPageStrokes(pv);
  drawLassoSelectionBox(pv, sel.bbox);
  commitEditAndSave(pv.index);
  return true;
}

// --- Undo / Redo ---
function cloneStrokes(strokes) {
  return (strokes || []).map((s) => ({
    tool: s.tool,
    color: s.color,
    widthPt: s.widthPt,
    size: s.size,
    points: s.points.map((p) => [p[0], p[1], p[2]]),
  }));
}

function pushUndoState(pageId, prevStrokes) {
  const stack = state.undoStacks.get(pageId) || [];
  stack.push(prevStrokes);
  if (stack.length > 50) stack.shift();
  state.undoStacks.set(pageId, stack);
  state.redoStacks.set(pageId, []);
  updateUndoRedoButtons();
}

function performUndo() {
  clearLassoSelection();
  const pv = state.pageViews[state.activePageIndex];
  if (!pv) return;
  const stack = state.undoStacks.get(pv.page.id) || [];
  if (stack.length === 0) return;

  const redo = state.redoStacks.get(pv.page.id) || [];
  redo.push(cloneStrokes(pv.page.strokes));
  state.redoStacks.set(pv.page.id, redo);

  pv.page.strokes = stack.pop();
  renderPageStrokes(pv);
  updateUndoRedoButtons();
  commitEditAndSave(pv.index);
}

function performRedo() {
  clearLassoSelection();
  const pv = state.pageViews[state.activePageIndex];
  if (!pv) return;
  const redo = state.redoStacks.get(pv.page.id) || [];
  if (redo.length === 0) return;

  const undo = state.undoStacks.get(pv.page.id) || [];
  undo.push(cloneStrokes(pv.page.strokes));
  state.undoStacks.set(pv.page.id, undo);

  pv.page.strokes = redo.pop();
  renderPageStrokes(pv);
  updateUndoRedoButtons();
  commitEditAndSave(pv.index);
}

function updateUndoRedoButtons() {
  const pv = state.pageViews[state.activePageIndex];
  if (!pv) {
    el.undoBtn.disabled = true;
    el.redoBtn.disabled = true;
    return;
  }
  el.undoBtn.disabled = (state.undoStacks.get(pv.page.id) || []).length === 0;
  el.redoBtn.disabled = (state.redoStacks.get(pv.page.id) || []).length === 0;
}

// --- Insert / Delete Calculation Pages ---
function insertPageAfter(index, paper = "grid") {
  const doc = state.currentDoc;
  if (!doc) return;
  const refPage = doc.pages[index] || doc.pages[doc.pages.length - 1];
  const newPage = {
    id: `extra-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
    type: "blank",
    paper,
    width: refPage ? refPage.width : DEFAULT_PAGE_W,
    height: refPage ? refPage.height : DEFAULT_PAGE_H,
    strokes: [],
  };

  doc.pages.splice(index + 1, 0, newPage);
  state.activePageIndex = index + 1;
  renderDocumentWorkspace();

  const newPv = state.pageViews[state.activePageIndex];
  if (newPv) {
    newPv.wrapper.scrollIntoView({ behavior: "smooth", block: "start" });
  }
  commitEditAndSave(state.activePageIndex);
}

function deleteInsertedPage(index) {
  const doc = state.currentDoc;
  if (!doc) return;
  const page = doc.pages[index];
  if (!page || page.type !== "blank") return;
  if ((page.strokes || []).length > 0) {
    if (!confirm("Diese Rechenseite enthält Notizen. Wirklich löschen?")) return;
  }
  doc.pages.splice(index, 1);
  state.activePageIndex = Math.max(0, Math.min(index, doc.pages.length - 1));
  renderDocumentWorkspace();
  commitEditAndSave(state.activePageIndex);
}

function updateActivePageUI(index) {
  state.activePageIndex = index;
  if (!state.currentDoc) return;
  el.pageIndicator.textContent = `Seite ${index + 1} von ${state.currentDoc.pages.length}`;
  state.pageViews.forEach((pv, idx) => {
    pv.card.classList.toggle("active-page", idx === index);
  });
  updateUndoRedoButtons();
}

function updateCanvasTouchAction(canvas) {
  const captureAll = !state.penOnly && state.tool !== "pan";
  canvas.classList.toggle("capture-all", captureAll);
}

// --- Zero-Loss Saving: 0ms Local IndexedDB + Debounced Cloud Snapshot ---
function commitEditAndSave(pageIndex) {
  const targetDoc = state.currentDoc;
  const targetPv = state.pageViews[pageIndex];
  if (!targetDoc) return;

  // 1. Save immediately in IndexedDB (0ms!) so reloads or tab closes NEVER lose a single stroke!
  storage.saveLocalImmediate(targetDoc).then(() => refreshCatalogUI(true)).catch(console.error);

  el.syncStatus.className = "sync-status saving";
  el.syncStatusText.textContent = "Lokal gesichert · Cloud…";

  if (state.saveTimer) clearTimeout(state.saveTimer);
  state.pendingSaveTarget = { doc: targetDoc, pv: targetPv, pageIndex };

  state.saveTimer = setTimeout(() => {
    flushPendingSaveNow();
  }, 700);
}

async function flushPendingSaveNow() {
  if (state.saveTimer) {
    clearTimeout(state.saveTimer);
    state.saveTimer = null;
  }
  const pending = state.pendingSaveTarget;
  if (!pending) return;
  state.pendingSaveTarget = null;

  try {
    let compositeBlob = null;
    if (pending.pv && state.currentDoc?.id === pending.doc.id) {
      await renderPageBackground(pending.pv);
      compositeBlob = await buildCompositePageBlob(pending.pv);
    }
    await storage.saveLiveState(pending.doc, pending.pageIndex, compositeBlob);
    await refreshCatalogUI(true);
  } catch (err) {
    console.error("Live-Save Fehler:", err);
  }
}

// Always export clean, legible white-background PNG snapshots for Antigravity & Google Drive!
function buildCompositePageBlob(pv) {
  const out = document.createElement("canvas");
  out.width = pv.bgCanvas.width;
  out.height = pv.bgCanvas.height;
  const ctx = out.getContext("2d");

  if (pv.page.type === "pdf") {
    ctx.drawImage(pv.bgCanvas, 0, 0);
  } else {
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, out.width, out.height);
    drawPaperPattern(ctx, out.width, out.height, pv.page.paper || "grid", false);
  }

  // Render strokes in light-paper palette onto a clean ink buffer & multiply over background
  const tempInk = document.createElement("canvas");
  tempInk.width = out.width;
  tempInk.height = out.height;
  renderPageStrokes(pv, tempInk.getContext("2d"), false);

  ctx.save();
  ctx.globalCompositeOperation = "multiply";
  ctx.drawImage(tempInk, 0, 0);
  ctx.restore();
  return new Promise((resolve) => out.toBlob((blob) => resolve(blob), "image/png"));
}

// --- UI Event Bindings ---
function bindUIEvents() {
  window.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") {
      flushPendingSaveNow();
    }
  });

  el.openSidebarBtn.addEventListener("click", () => {
    const isClosed = el.sidebar.classList.contains("closed");
    setSidebarOpen(isClosed);
  });
  el.closeSidebarBtn.addEventListener("click", () => setSidebarOpen(false));
  el.sidebarBackdrop.addEventListener("click", () => setSidebarOpen(false));
  el.emptyOpenSidebarBtn.addEventListener("click", () => setSidebarOpen(true));

  // Darkmode Toggle
  el.darkModeToggleBtn.addEventListener("click", () => {
    state.darkMode = !state.darkMode;
    applyDarkModeUI(true);
    persistToolSettings();
  });

  // Swatch Color Editor Popover events
  el.colorEditPopover.addEventListener("click", (e) => e.stopPropagation());
  el.swatchColorPickerInput.addEventListener("input", () => {
    applyEditedSwatchColor(el.swatchColorPickerInput.value);
  });
  el.resetSwatchesBtn.addEventListener("click", () => {
    state.swatches = [...DEFAULT_SWATCHES];
    state.color = state.swatches[state.activeSwatchIndex] || state.swatches[0];
    renderColorSwatches();
    updateSizePreviewDot();
    persistToolSettings();
    closeColorEditPopover();
  });
  document.addEventListener("click", () => {
    closeColorEditPopover();
    el.insertPageDropdown.classList.add("hidden");
  });

  // Add new Master Course folder
  el.addCourseBtn.addEventListener("click", () => {
    const name = prompt("Name des neuen Fachs / Ordners (z. B. Algorithmen, Seminar, Masterarbeit):");
    if (!name || !name.trim()) return;
    const clean = name.trim();
    storage.addCourse(clean);
    selectCourse(clean);
  });

  // Search filter
  el.docSearchInput.addEventListener("input", () => {
    state.searchQuery = el.docSearchInput.value;
    renderFilteredDocLists();
  });

  // Primary tools
  document.querySelectorAll(".tool-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const tool = btn.dataset.tool;
      if (tool !== state.tool) {
        setActiveTool(tool);
        if (SCALE_SPEC[tool]) state.sizeControls = "ready";
      } else if (SCALE_SPEC[tool]) {
        state.sizeControls = state.sizeControls === "ready" ? "open" : "ready";
        refreshSubToolbarUI();
      }
    });
  });

  // Eraser Mode Switch
  el.eraserModeStrokeBtn.addEventListener("click", () => {
    state.eraserMode = "stroke";
    updateEraserModeUI();
    persistToolSettings();
  });
  el.eraserModeAreaBtn.addEventListener("click", () => {
    state.eraserMode = "area";
    updateEraserModeUI();
    persistToolSettings();
  });

  // Clear entire page strokes (with Undo!)
  el.clearPageStrokesBtn.addEventListener("click", () => {
    const pv = state.pageViews[state.activePageIndex];
    if (!pv || (pv.page.strokes || []).length === 0) return;
    if (!confirm("Alle handschriftlichen Notizen auf dieser Seite löschen? (Kann rückgängig gemacht werden)")) {
      return;
    }
    pushUndoState(pv.page.id, cloneStrokes(pv.page.strokes));
    pv.page.strokes = [];
    renderPageStrokes(pv);
    updateUndoRedoButtons();
    commitEditAndSave(pv.index);
  });

  // Numeric Thickness Scale Slider + Number Input + Step Buttons
  el.sizeRangeInput.addEventListener("input", () => setCurrentToolScale(el.sizeRangeInput.value));
  el.sizeNumberInput.addEventListener("change", () => setCurrentToolScale(el.sizeNumberInput.value));
  el.sizeDecBtn.addEventListener("click", () => {
    const cur = state.scales[state.tool] || 5;
    setCurrentToolScale(cur - 1);
  });
  el.sizeIncBtn.addEventListener("click", () => {
    const cur = state.scales[state.tool] || 5;
    setCurrentToolScale(cur + 1);
  });

  // Lasso Toolbar Buttons
  el.lassoDeleteBtn.addEventListener("click", deleteLassoSelection);
  el.lassoDuplicateBtn.addEventListener("click", duplicateLassoSelection);
  el.lassoClearSelBtn.addEventListener("click", clearLassoSelection);

  // Undo / Redo + Keyboard shortcuts
  el.undoBtn.addEventListener("click", performUndo);
  el.redoBtn.addEventListener("click", performRedo);
  window.addEventListener("keydown", (e) => {
    if (e.target.tagName === "INPUT" || e.target.tagName === "SELECT") return;
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "z") {
      e.preventDefault();
      if (e.shiftKey) performRedo();
      else performUndo();
    } else if ((e.key === "Delete" || e.key === "Backspace") && state.lassoSelection) {
      e.preventDefault();
      deleteLassoSelection();
    } else if (e.key === "Escape") {
      clearLassoSelection();
      closeColorEditPopover();
    }
  });

  // Pen-only toggle
  el.penOnlyToggle.addEventListener("click", () => {
    state.penOnly = !state.penOnly;
    el.penOnlyToggle.classList.toggle("active", state.penOnly);
    el.penOnlyToggle.textContent = state.penOnly ? "🖊️ Nur S-Pen" : "👆 Finger + Stift";
    state.pageViews.forEach((pv) => updateCanvasTouchAction(pv.activeCanvas));
    persistToolSettings();
  });

  // Insert Page Dropdown
  el.insertPageMenuBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    if (!state.currentDoc) return;
    el.insertPageDropdown.classList.toggle("hidden");
  });
  el.insertPageDropdown.querySelectorAll("button").forEach((btn) => {
    btn.addEventListener("click", () => {
      insertPageAfter(state.activePageIndex, btn.dataset.paper);
    });
  });

  // Track visible page on scroll
  let scrollTick = false;
  el.viewport.addEventListener("scroll", () => {
    if (scrollTick || state.pageViews.length === 0) return;
    scrollTick = true;
    requestAnimationFrame(() => {
      scrollTick = false;
      const vpRect = el.viewport.getBoundingClientRect();
      const centerY = vpRect.top + vpRect.height * 0.38;
      let closestIdx = state.activePageIndex;
      let bestDist = Infinity;
      for (const pv of state.pageViews) {
        const r = pv.card.getBoundingClientRect();
        const mid = (r.top + r.bottom) / 2;
        const d = Math.abs(mid - centerY);
        if (d < bestDist) {
          bestDist = d;
          closestIdx = pv.index;
        }
      }
      if (closestIdx !== state.activePageIndex) {
        updateActivePageUI(closestIdx);
      }
    });
  });

  // New Notebook Modal
  const openNewNoteModal = () => {
    const courses = storage.getCourses();
    el.notebookCourseSelect.innerHTML = "";
    for (const c of courses) {
      const opt = document.createElement("option");
      opt.value = c;
      opt.textContent = c;
      if (c === state.selectedCourse) opt.selected = true;
      el.notebookCourseSelect.appendChild(opt);
    }
    el.notebookTitleInput.value = "";
    el.newNotebookModal.classList.remove("hidden");
    setTimeout(() => el.notebookTitleInput.focus(), 50);
  };
  el.newNotebookBtn.addEventListener("click", openNewNoteModal);
  el.emptyNewNoteBtn.addEventListener("click", openNewNoteModal);
  el.cancelNotebookBtn.addEventListener("click", () => el.newNotebookModal.classList.add("hidden"));
  el.createNotebookConfirmBtn.addEventListener("click", async () => {
    await flushPendingSaveNow();
    const course = el.notebookCourseSelect.value || "NNTI";
    const title = el.notebookTitleInput.value.trim() || `Notiz ${new Date().toLocaleDateString("de-DE")}`;
    const paper = el.notebookPaperSelect.value;
    const doc = createBlankNotebookObject(title, course, paper);
    el.newNotebookModal.classList.add("hidden");
    state.currentDoc = doc;
    state.pdfDoc = null;
    state.activePageIndex = 0;
    localStorage.setItem("nnti_last_doc_id", doc.id);
    renderDocumentWorkspace();
    commitEditAndSave(0);
    if (window.innerWidth <= 1024) setSidebarOpen(false);
  });

  // Import custom PDF
  el.importPdfInput.addEventListener("change", async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    await flushPendingSaveNow();
    const targetCourse = state.selectedCourse === "ALL" ? "NNTI" : state.selectedCourse;
    const bytes = await file.arrayBuffer();
    const cleanName = file.name.replace(/\.pdf$/i, "");
    const slug = `${targetCourse}_${cleanName}`.toLowerCase().replace(/[^a-z0-9]+/gi, "_");
    const docId = `imported_${slug}`;
    const pdfPath = `${targetCourse}/Imported/${file.name}`;

    await storage.saveImportedPdfBytes(docId, pdfPath, bytes);
    await openCatalogItem({
      id: docId,
      title: cleanName,
      course: targetCourse,
      category: "assignments",
      pdfPath,
    });
    e.target.value = "";
  });

  // Cloud Settings Modal
  const refreshCloudModalUI = () => {
    el.ghRepoInput.value = storage.ghConfig?.repo || "zehe2000/nnti-notes-private";
    el.ghTokenInput.value = storage.ghConfig?.token || "";
    if (storage.isCloudAuthenticated()) {
      el.ghAuthStatus.textContent = `✅ Verbunden mit ${storage.ghConfig.repo}`;
      el.ghDisconnectBtn.classList.remove("hidden");
    } else {
      el.ghAuthStatus.textContent = "Noch kein GitHub Token hinterlegt";
      el.ghDisconnectBtn.classList.add("hidden");
    }
    el.connectionModeBadge.textContent = storage.getModeLabel();
  };

  el.cloudSettingsBtn.addEventListener("click", () => {
    refreshCloudModalUI();
    el.cloudModal.classList.remove("hidden");
  });
  el.closeCloudModalBtn.addEventListener("click", () => el.cloudModal.classList.add("hidden"));

  el.ghDisconnectBtn.addEventListener("click", () => {
    storage.saveGhConfig(el.ghRepoInput.value, "");
    refreshCloudModalUI();
  });

  el.saveCloudConfigBtn.addEventListener("click", async () => {
    const origText = el.saveCloudConfigBtn.textContent;
    el.saveCloudConfigBtn.textContent = "Prüfe Verbindung…";
    el.saveCloudConfigBtn.disabled = true;
    try {
      storage.saveGhConfig(el.ghRepoInput.value, el.ghTokenInput.value);
      if (storage.isCloudAuthenticated()) {
        await storage.verifyGhConnection();
      }
      refreshCloudModalUI();
      await storage.flushDirtyDocuments();
      await refreshCatalogUI(false);
      el.cloudModal.classList.add("hidden");
    } catch (err) {
      alert(err.message);
    } finally {
      el.saveCloudConfigBtn.textContent = origText;
      el.saveCloudConfigBtn.disabled = false;
    }
  });
}

boot();
