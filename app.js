const DB_NAME = "fieldnotes-tickets";
const DB_VERSION = 1;
const PHOTO_STORE = "photos";
const DAY_NAMES = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];
const RATE_OPTIONS = [15, 30, 70];
const STORAGE_KEY = "fieldnotes-data-v1";
const $ = (selector) => document.querySelector(selector);
const $$ = (selector) => [...document.querySelectorAll(selector)];
const money = (value) => new Intl.NumberFormat(undefined, { style: "currency", currency: "USD" }).format(value || 0);
const jobPriceLabel = (job) => job.price == null || job.price === "" ? "Price needed" : money(job.price);
const localDateString = (date) => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
const parseLocalDate = (value) => {
  const [year, month, day] = value.split("-").map(Number);
  return new Date(year, month - 1, day, 12);
};
const uid = () => globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random().toString(36).slice(2)}`;

let needsMigration = false;
let data = loadData();
let reportMode = "minimal";
let referenceRate = 15;
let currentEditId = null;
let stagedPhoto = null;
let stagedPhotoUrl = null;
let cameraStream = null;
let replacementJobId = null;
let toastTimer;
let dbPromise;
let tesseractScriptPromise;
let tesseractWorkerPromise;

const TESSERACT_SCRIPT_URL = "https://cdn.jsdelivr.net/npm/tesseract.js@6.0.1/dist/tesseract.min.js";

function loadData() {
  try {
    const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || "{}");
    const today = new Date();
    const monday = new Date(today);
    monday.setDate(today.getDate() - ((today.getDay() + 6) % 7));
    monday.setHours(12, 0, 0, 0);
    const anchor = new Date(2020, 0, 6, 12);
    const periods = Math.floor((monday - anchor) / (14 * 86400000));
    anchor.setDate(anchor.getDate() + periods * 14);
    const loaded = {
      jobs: Array.isArray(saved.jobs) ? saved.jobs : [],
      anchorDate: saved.anchorDate || localDateString(anchor),
      nextJobNumber: Number(saved.nextJobNumber) || 1,
      photoMeta: saved.photoMeta && typeof saved.photoMeta === "object" && !Array.isArray(saved.photoMeta) ? saved.photoMeta : {},
      ...("sets" in saved ? { sets: saved.sets, selectedSetId: saved.selectedSetId } : {
        completedSets: Array.isArray(saved.completedSets) ? saved.completedSets.filter(isValidDateString) : []
      })
    };
    if (!("sets" in saved)) {
      needsMigration = true;
      return migrateLegacyData(loaded);
    }
    return loaded;
  } catch (error) {
    console.error("Could not read saved job data.", error);
    return migrateLegacyData({ jobs: [], anchorDate: localDateString(new Date()), nextJobNumber: 1, photoMeta: {}, completedSets: [] });
  }
}

function saveData(nextData = data) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(nextData));
    data = nextData;
    return true;
  } catch (error) {
    console.error("Could not save job data.", error);
    showToast("Could not save changes. Check device storage.");
    return false;
  }
}

function openDatabase() {
  if (!("indexedDB" in window)) return Promise.reject(new Error("Local photo storage is unavailable in this browser."));
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const request = indexedDB.open(DB_NAME, DB_VERSION);
      request.onupgradeneeded = () => {
        if (!request.result.objectStoreNames.contains(PHOTO_STORE)) request.result.createObjectStore(PHOTO_STORE);
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error || new Error("Could not open photo storage."));
    });
  }
  return dbPromise;
}

async function savePhoto(blob) {
  const db = await openDatabase();
  const id = uid();
  await new Promise((resolve, reject) => {
    const transaction = db.transaction(PHOTO_STORE, "readwrite");
    transaction.objectStore(PHOTO_STORE).put(blob, id);
    transaction.oncomplete = resolve;
    transaction.onerror = () => reject(transaction.error || new Error("Could not save ticket photo."));
    transaction.onabort = () => reject(transaction.error || new Error("Photo save was interrupted."));
  });
  return id;
}

async function getPhoto(id) {
  if (!id) return null;
  const db = await openDatabase();
  return new Promise((resolve, reject) => {
    const request = db.transaction(PHOTO_STORE).objectStore(PHOTO_STORE).get(id);
    request.onsuccess = () => resolve(request.result || null);
    request.onerror = () => reject(request.error || new Error("Could not load ticket photo."));
  });
}

async function deletePhoto(id) {
  if (!id) return;
  const db = await openDatabase();
  await new Promise((resolve, reject) => {
    const transaction = db.transaction(PHOTO_STORE, "readwrite");
    transaction.objectStore(PHOTO_STORE).delete(id);
    transaction.oncomplete = resolve;
    transaction.onerror = () => reject(transaction.error || new Error("Could not remove ticket photo."));
  });
}

async function readAllPhotos() {
  const db = await openDatabase();
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(PHOTO_STORE, "readonly");
    const store = transaction.objectStore(PHOTO_STORE);
    const keysRequest = store.getAllKeys();
    const valuesRequest = store.getAll();
    let keys;
    let values;
    keysRequest.onsuccess = () => { keys = keysRequest.result; };
    valuesRequest.onsuccess = () => { values = valuesRequest.result; };
    transaction.oncomplete = () => resolve(keys.map((key, index) => [key, values[index]]));
    transaction.onerror = () => reject(transaction.error || new Error("Could not read ticket photos."));
    transaction.onabort = () => reject(transaction.error || new Error("Reading ticket photos was interrupted."));
  });
}

async function replaceAllPhotos(entries) {
  const db = await openDatabase();
  await new Promise((resolve, reject) => {
    const transaction = db.transaction(PHOTO_STORE, "readwrite");
    const store = transaction.objectStore(PHOTO_STORE);
    store.clear();
    for (const [id, blob] of entries) store.put(blob, id);
    transaction.oncomplete = resolve;
    transaction.onerror = () => reject(transaction.error || new Error("Could not replace saved ticket photos."));
    transaction.onabort = () => reject(transaction.error || new Error("Replacing ticket photos was interrupted."));
  });
}

function calendarDay(date) {
  return Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / 86400000;
}

function periodStartForDate(date, anchorDate = data.anchorDate) {
  const anchor = parseLocalDate(anchorDate);
  const start = new Date(anchor);
  start.setDate(anchor.getDate() + Math.floor((calendarDay(date) - calendarDay(anchor)) / 14) * 14);
  return localDateString(start);
}

function migrateLegacyData(legacy) {
  const grouped = new Map();
  const currentKey = periodStartForDate(new Date(), legacy.anchorDate);
  for (const job of legacy.jobs) {
    const date = isValidDateString(job.completionDate) ? parseLocalDate(job.completionDate) : null;
    const key = date ? periodStartForDate(date, legacy.anchorDate) : currentKey;
    if (!grouped.has(key)) grouped.set(key, []);
    const week = date && calendarDay(date) - calendarDay(parseLocalDate(key)) >= 7 ? 2 : 1;
    grouped.get(key).push({ ...job, setId: `legacy-${key}`, week });
  }
  if (!grouped.size) grouped.set(currentKey, []);
  const sets = [...grouped.keys()].sort().map((key) => ({
    id: `legacy-${key}`,
    completed: (legacy.completedSets || []).includes(key) &&
      grouped.get(key).length > 0 && grouped.get(key).every((job) => job.status === "verified")
  }));
  const { completedSets, ...rest } = legacy;
  return { ...rest, jobs: [...grouped.values()].flat(), sets, selectedSetId: sets[sets.length - 1].id };
}

function currentSet() {
  return data.sets.find((set) => set.id === data.selectedSetId) || data.sets[data.sets.length - 1];
}

function reopenSetsForJobs(jobs) {
  const affected = new Set(jobs.filter(Boolean).map((job) => job.setId));
  return data.sets.map((set) => affected.has(set.id) ? { ...set, completed: false } : set);
}

function verifiedDateRange(jobs, completed) {
  if (!completed) return "";
  const dates = jobs.filter((job) => job.status === "verified" && isValidDateString(job.completionDate))
    .map((job) => job.completionDate).sort();
  if (!dates.length) return "";
  const first = parseLocalDate(dates[0]);
  const last = parseLocalDate(dates[dates.length - 1]);
  return dates[0] === dates[dates.length - 1]
    ? first.toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" })
    : periodLabel(first, last);
}

function currentJobs() {
  return data.jobs.filter((job) => job.setId === currentSet().id);
}

function jobWeekDay(job) {
  const date = isValidDateString(job.completionDate) ? parseLocalDate(job.completionDate) : null;
  return { week: job.week, day: date ? DAY_NAMES[(date.getDay() + 6) % 7] : "" };
}

function periodLabel(start, end) {
  const options = { month: "short", day: "numeric" };
  const yearOptions = { month: "short", day: "numeric", year: "numeric" };
  const sameYear = start.getFullYear() === end.getFullYear();
  const from = start.toLocaleDateString(undefined, sameYear ? options : yearOptions);
  const to = end.toLocaleDateString(undefined, yearOptions);
  return `${from} — ${to}`;
}

function render() {
  const set = currentSet();
  const setNumber = data.sets.findIndex((item) => item.id === set.id) + 1;
  const jobs = currentJobs();
  const verified = jobs.filter((job) => job.status === "verified");
  const pending = jobs.filter((job) => job.status !== "verified");
  const completed = set.completed;
  const confirmedIncome = verified.reduce((total, job) => total + Number(job.price || 0), 0);
  const projectedIncome = jobs.reduce((total, job) => total + Number(job.price || 0), 0);
  $("#set-number").textContent = `#${setNumber}`;
  $("#previous-set").disabled = setNumber === 1;
  $("#next-set").setAttribute("aria-label", setNumber === data.sets.length ? "Create a new Full Set" : "Next Full Set");
  $("#income-total").textContent = money(projectedIncome);
  $("#confirmed-commission").textContent = money(confirmedIncome * .15);
  $("#projected-commission").textContent = money(projectedIncome * .15);
  $("#verified-count").textContent = verified.length;
  $("#pending-count").textContent = pending.length;
  $("#complete-set").textContent = completed ? "Reopen Full Set" : "Mark Full Set complete";
  $("#set-status").textContent = completed ? "Complete" : "In progress";
  $("#reference-amount").textContent = money(projectedIncome * referenceRate / 100);
  $$(".segmented button").forEach((button) => button.classList.toggle("selected", Number(button.dataset.rate) === referenceRate));
  renderReviews(pending);
  renderDays(jobs);
  renderReport(jobs);
}

function renderReviews(jobs) {
  const section = $("#review-section");
  section.classList.toggle("hidden", jobs.length === 0);
  $("#review-pill").textContent = jobs.length;
  $("#review-list").replaceChildren(...jobs.map((job) => {
    const card = document.createElement("article");
    card.className = "review-card";
    const thumbnail = document.createElement(job.photoId ? "img" : "div");
    thumbnail.className = `review-thumb${job.photoId ? "" : " empty"}`;
    if (job.photoId) {
      thumbnail.alt = "";
      getPhoto(job.photoId).then((blob) => {
        if (blob && thumbnail.isConnected) thumbnail.src = URL.createObjectURL(blob);
      }).catch((error) => console.error(error));
    } else thumbnail.textContent = "▧";
    const meta = document.createElement("div");
    meta.className = "review-meta";
    const title = document.createElement("strong");
    title.textContent = job.customer || "New ticket";
    const line = document.createElement("span");
    const dateStatus = job.completionDateConfirmed === false ? "Confirm actual completion date" : job.completionDate || "Date needed";
    line.textContent = `${job.status === "needs-correction" ? "Needs correction" : "Awaiting review"} · ${dateStatus}`;
    meta.append(title, line);
    const badge = document.createElement("span");
    badge.className = "review-badge";
    badge.textContent = jobPriceLabel(job);
    const edit = document.createElement("button");
    edit.className = "review-edit";
    edit.textContent = "Review";
    edit.addEventListener("click", () => openJobEditor(job.id));
    card.append(thumbnail, meta, badge, edit);
    return card;
  }));
}

function renderDays(jobs) {
  const previous = new Map($$(".day-card").map((card) => [card.dataset.key, card.querySelector(".day-summary")?.getAttribute("aria-expanded") === "true"]));
  for (const week of [1, 2]) {
    let weekTotal = 0;
    const target = $(`#week-${week === 1 ? "one" : "two"}-days`);
    const dayCards = DAY_NAMES.map((day) => {
      const dayJobs = jobs.filter((job) => {
        const assignment = jobWeekDay(job);
        return assignment.week === week && assignment.day === day;
      });
      weekTotal += dayJobs.reduce((sum, job) => sum + Number(job.price || 0), 0);
      const key = `${week}-${day}`;
      const card = document.createElement("article");
      card.className = "day-card";
      card.dataset.key = key;
      const summary = document.createElement("button");
      summary.className = "day-summary";
      summary.type = "button";
      const isExpanded = previous.has(key) ? previous.get(key) : dayJobs.length > 0;
      summary.setAttribute("aria-expanded", String(isExpanded));
      const chevron = document.createElement("span");
      chevron.className = "day-chevron";
      chevron.textContent = "›";
      const name = document.createElement("span");
      name.className = "day-name";
      name.textContent = day;
      const count = document.createElement("span");
      count.className = "day-count";
      count.textContent = `${dayJobs.length} ${dayJobs.length === 1 ? "job" : "jobs"}`;
      const total = document.createElement("span");
      total.className = "day-total";
      total.textContent = money(dayJobs.reduce((sum, job) => sum + Number(job.price || 0), 0));
      summary.append(chevron, name, count, total);
      const content = document.createElement("div");
      content.className = "day-content";
      content.hidden = !isExpanded;
      if (!dayJobs.length) {
        const empty = document.createElement("div");
        empty.className = "day-empty";
        empty.textContent = "No jobs recorded";
        content.append(empty);
      } else {
        for (const job of dayJobs) content.append(makeJobRow(job));
      }
      summary.addEventListener("click", () => {
        const expanded = summary.getAttribute("aria-expanded") !== "true";
        summary.setAttribute("aria-expanded", String(expanded));
        content.hidden = !expanded;
        $("#collapse-days").textContent = $$(".day-summary[aria-expanded='true']").length ? "Collapse days" : "Expand days";
      });
      card.append(summary, content);
      return card;
    });
    target.replaceChildren(...dayCards);
    $(`#week-${week === 1 ? "one" : "two"}-total`).textContent = money(weekTotal);
  }
  $("#collapse-days").textContent = $$(".day-summary[aria-expanded='true']").length ? "Collapse days" : "Expand days";
}

function makeJobRow(job) {
  const row = document.createElement("div");
  row.className = "job-row";
  const dot = document.createElement("i");
  dot.className = `job-status ${job.status === "verified" ? "verified" : "pending"}`;
  const main = document.createElement("div");
  main.className = "job-row-main";
  const name = document.createElement("strong");
  name.textContent = job.customer || "Unnamed customer";
  const address = document.createElement("span");
  address.textContent = job.address || (job.status === "verified" ? "Verified" : "Needs review");
  main.append(name, address);
  const price = document.createElement("span");
  price.className = "job-row-price";
  price.textContent = jobPriceLabel(job);
  const edit = document.createElement("button");
  edit.className = "job-edit";
  edit.type = "button";
  edit.setAttribute("aria-label", `Edit ${job.customer || "job"}`);
  edit.textContent = "↗";
  edit.addEventListener("click", () => openJobEditor(job.id));
  row.append(dot, main, price, edit);
  return row;
}

function renderReport(jobs) {
  const verified = jobs.filter((job) => job.status === "verified");
  const total = verified.reduce((sum, job) => sum + Number(job.price || 0), 0);
  const content = $("#report-content");
  const set = currentSet();
  const setNumber = data.sets.findIndex((item) => item.id === set.id) + 1;
  content.replaceChildren();
  const title = document.createElement("div");
  title.className = "report-title";
  const range = verifiedDateRange(jobs, set.completed);
  title.textContent = `BIWEEKLY PAY REPORT ${setNumber}${range ? ` · ${range}` : ""}`;
  content.append(title);
  if (!verified.length) {
    const empty = document.createElement("p");
    empty.className = "empty-report";
    empty.textContent = "Verified jobs will appear here. Tickets awaiting review are excluded from pay reports.";
    content.append(empty);
  }
  for (const week of [1, 2]) {
    const weekJobs = verified.filter((job) => jobWeekDay(job).week === week);
    const weekTotal = weekJobs.reduce((sum, job) => sum + Number(job.price || 0), 0);
    const section = document.createElement("section");
    section.className = "report-week";
    const heading = document.createElement("div");
    heading.className = "report-week-title";
    heading.innerHTML = `<span>WEEK ${week}</span><span>${money(weekTotal)}</span>`;
    section.append(heading);
    for (const day of DAY_NAMES) {
      const dayJobs = weekJobs.filter((job) => jobWeekDay(job).day === day);
      if (!dayJobs.length) continue;
      const daySection = document.createElement("div");
      daySection.className = "report-day";
      const dayHeading = document.createElement("div");
      dayHeading.className = "report-day-title";
      dayHeading.textContent = day.toUpperCase();
      daySection.append(dayHeading);
      if (reportMode === "minimal") {
        for (const job of dayJobs) {
          const line = document.createElement("div");
          line.className = "report-line";
          line.innerHTML = `<span></span><span></span>`;
          line.children[0].textContent = job.customer || "Unnamed customer";
          line.children[1].textContent = money(job.price);
          daySection.append(line);
        }
        const subtotal = document.createElement("div");
        subtotal.className = "report-subtotal";
        subtotal.innerHTML = `<span>Daily total</span><span>${money(dayJobs.reduce((sum, job) => sum + Number(job.price || 0), 0))}</span>`;
        daySection.append(subtotal);
      } else {
        dayJobs.forEach((job) => {
          const block = document.createElement("div");
          block.className = "detailed-job";
          const number = document.createElement("strong");
          number.textContent = `JOB #${String(job.number).padStart(3, "0")} · ${job.customer || "Unnamed customer"}`;
          const details = document.createElement("span");
          details.textContent = `Address: ${job.address || "Not recorded"} · Completed: ${parseLocalDate(job.completionDate).toLocaleDateString()} · Job price: ${money(job.price)} · Status: Verified`;
          block.append(number, details);
          daySection.append(block);
        });
        const subtotal = document.createElement("div");
        subtotal.className = "report-subtotal";
        subtotal.innerHTML = `<span>Daily total</span><span>${money(dayJobs.reduce((sum, job) => sum + Number(job.price || 0), 0))}</span>`;
        daySection.append(subtotal);
      }
      section.append(daySection);
    }
    content.append(section);
  }
  const grand = document.createElement("div");
  grand.className = "report-grand-total";
  grand.innerHTML = `<span>FULL SET TOTAL</span><span>${money(total)}</span>`;
  const commission = document.createElement("div");
  commission.className = "report-commission";
  commission.innerHTML = `<span>MY COMMISSION · 15%</span><span>${money(total * .15)}</span>`;
  content.append(grand, commission);
}

function showToast(message) {
  const toast = $("#toast");
  toast.textContent = message;
  toast.classList.add("visible");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toast.classList.remove("visible"), 3000);
}

async function stopCamera() {
  if (cameraStream) {
    cameraStream.getTracks().forEach((track) => track.stop());
    cameraStream = null;
  }
  $("#camera-video").srcObject = null;
}

async function openCamera() {
  clearStagedPhoto();
  $("#camera-placeholder").classList.remove("hidden");
  $("#camera-video").classList.remove("hidden");
  $("#captured-preview").classList.add("hidden");
  $("#take-photo").classList.remove("hidden");
  $("#use-photo").classList.add("hidden");
  $("#retake-photo").classList.add("hidden");
  $("#photo-file").value = "";
  $("#file-picker-label").textContent = "Take a photo or choose an image";
  $("#camera-message").textContent = "The photo is stored privately in this app, not your camera roll.";
  $("#camera-dialog").showModal();
  if (!navigator.mediaDevices?.getUserMedia) {
    showPhotoPickerFallback("This browser does not allow live camera access. Use your camera or photo library below.");
    return;
  }
  try {
    cameraStream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: "environment" } }, audio: false });
    $("#camera-video").srcObject = cameraStream;
    $("#camera-placeholder").classList.add("hidden");
  } catch (error) {
    console.warn("Camera access unavailable.", error);
    showPhotoPickerFallback("Live camera permission was unavailable. Use your camera or photo library below.");
  }
}

function showPhotoPickerFallback(message) {
  $("#camera-message").textContent = message;
  $("#take-photo").classList.add("hidden");
  $("#file-picker-label").textContent = "Open camera or choose a photo";
}

function clearStagedPhoto() {
  if (stagedPhotoUrl) URL.revokeObjectURL(stagedPhotoUrl);
  stagedPhotoUrl = null;
  stagedPhoto = null;
}

function setStagedPhoto(blob) {
  clearStagedPhoto();
  stagedPhoto = blob;
  stagedPhotoUrl = URL.createObjectURL(blob);
  $("#captured-preview").src = stagedPhotoUrl;
  $("#captured-preview").classList.remove("hidden");
  $("#camera-video").classList.add("hidden");
  $("#camera-placeholder").classList.add("hidden");
  $("#take-photo").classList.add("hidden");
  $("#use-photo").classList.remove("hidden");
  $("#retake-photo").classList.remove("hidden");
}

function capturePhoto() {
  const video = $("#camera-video");
  if (!cameraStream || !video.videoWidth) {
    showToast("Camera is not ready. Choose a photo instead.");
    return;
  }
  const canvas = $("#camera-canvas");
  canvas.width = video.videoWidth;
  canvas.height = video.videoHeight;
  canvas.getContext("2d").drawImage(video, 0, 0);
  canvas.toBlob((blob) => {
    if (blob) setStagedPhoto(blob);
    else showToast("Could not capture photo. Please try again.");
  }, "image/jpeg", .9);
}

function loadTesseract() {
  if (window.Tesseract) return Promise.resolve(window.Tesseract);
  if (!tesseractScriptPromise) {
    tesseractScriptPromise = new Promise((resolve, reject) => {
      const script = document.createElement("script");
      script.src = TESSERACT_SCRIPT_URL;
      script.async = true;
      script.onload = () => window.Tesseract ? resolve(window.Tesseract) : reject(new Error("OCR library did not initialize."));
      script.onerror = () => reject(new Error("Could not load the on-device OCR engine."));
      document.head.append(script);
    }).catch((error) => {
      tesseractScriptPromise = null;
      throw error;
    });
  }
  return tesseractScriptPromise;
}

async function getTesseractWorker() {
  const tesseract = await loadTesseract();
  if (!tesseractWorkerPromise) {
    tesseractWorkerPromise = tesseract.createWorker("eng", 1, {
      logger: ({ status, progress }) => {
        if (!status) return;
        const percentage = Number.isFinite(progress) ? ` ${Math.round(progress * 100)}%` : "";
        $("#camera-message").textContent = `Reading ticket on this device: ${status}${percentage}`;
      }
    }).catch((error) => {
      tesseractWorkerPromise = null;
      throw error;
    });
  }
  return tesseractWorkerPromise;
}

function canvasToBlob(canvas, fallbackBlob) {
  return new Promise((resolve) => canvas.toBlob((result) => resolve(result || fallbackBlob), "image/jpeg", .94));
}

async function prepareTicketImage(blob) {
  if (!("createImageBitmap" in window)) return { image: blob, regions: [] };
  const bitmap = await createImageBitmap(blob);
  try {
    const scale = Math.min(1, 2600 / Math.max(bitmap.width, bitmap.height));
    const source = document.createElement("canvas");
    source.width = Math.max(1, Math.round(bitmap.width * scale));
    source.height = Math.max(1, Math.round(bitmap.height * scale));
    const sourceContext = source.getContext("2d", { willReadFrequently: true });
    sourceContext.drawImage(bitmap, 0, 0, source.width, source.height);

    const sourceImage = sourceContext.getImageData(0, 0, source.width, source.height);
    const rowLightCounts = new Uint32Array(source.height);
    for (let y = 0; y < source.height; y++) {
      for (let x = 0; x < source.width; x++) {
        const i = (y * source.width + x) * 4;
        const gray = sourceImage.data[i] * .299 + sourceImage.data[i + 1] * .587 + sourceImage.data[i + 2] * .114;
        if (gray > 185) rowLightCounts[y]++;
      }
    }

    let top = 0;
    let bottom = source.height - 1;
    while (top < source.height && rowLightCounts[top] < source.width * .35) top++;
    while (bottom > top && rowLightCounts[bottom] < source.width * .35) bottom--;
    let left = 0;
    let right = source.width - 1;
    if (bottom - top > source.height * .2) {
      const columnLightCounts = new Uint32Array(source.width);
      for (let y = top; y <= bottom; y++) {
        for (let x = 0; x < source.width; x++) {
          const i = (y * source.width + x) * 4;
          const gray = sourceImage.data[i] * .299 + sourceImage.data[i + 1] * .587 + sourceImage.data[i + 2] * .114;
          if (gray > 185) columnLightCounts[x]++;
        }
      }
      while (left < source.width && columnLightCounts[left] < (bottom - top) * .3) left++;
      while (right > left && columnLightCounts[right] < (bottom - top) * .3) right--;
      if (right - left < source.width * .2) {
        left = 0;
        right = source.width - 1;
      }
    } else {
      top = 0;
      bottom = source.height - 1;
    }

    const marginX = Math.round(source.width * .012);
    const marginY = Math.round(source.height * .012);
    left = Math.max(0, left - marginX);
    right = Math.min(source.width - 1, right + marginX);
    top = Math.max(0, top - marginY);
    bottom = Math.min(source.height - 1, bottom + marginY);
    const cropWidth = right - left + 1;
    const cropHeight = bottom - top + 1;
    const canvas = document.createElement("canvas");
    canvas.width = cropWidth;
    canvas.height = cropHeight;
    const context = canvas.getContext("2d", { willReadFrequently: true });
    context.drawImage(source, left, top, cropWidth, cropHeight, 0, 0, cropWidth, cropHeight);

    const image = context.getImageData(0, 0, canvas.width, canvas.height);
    const histogram = new Uint32Array(256);
    for (let i = 0; i < image.data.length; i += 4) {
      const gray = Math.round(image.data[i] * .299 + image.data[i + 1] * .587 + image.data[i + 2] * .114);
      image.data[i] = gray;
      image.data[i + 1] = gray;
      image.data[i + 2] = gray;
      histogram[gray]++;
    }

    const pixelCount = canvas.width * canvas.height;
    const percentile = (fraction) => {
      const target = pixelCount * fraction;
      let sum = 0;
      for (let value = 0; value < histogram.length; value++) {
        sum += histogram[value];
        if (sum >= target) return value;
      }
      return 255;
    };
    const low = percentile(.02);
    const high = Math.max(low + 1, percentile(.98));
    const range = high - low;
    for (let i = 0; i < image.data.length; i += 4) {
      const normalized = Math.max(0, Math.min(255, ((image.data[i] - low) * 255) / range));
      image.data[i] = normalized;
      image.data[i + 1] = normalized;
      image.data[i + 2] = normalized;
    }
    context.putImageData(image, 0, 0);
    const regionDefinitions = [
      { name: "Customer and address area", left: .05, top: .08, width: .9, height: .42, scale: 2 },
      { name: "Subtotal area", left: .5, top: .64, width: .49, height: .25, scale: 2.6 },
      { name: "Subtotal area, high contrast", left: .5, top: .64, width: .49, height: .25, scale: 2.6, threshold: 172 },
      { name: "Subtotal amount column", left: .79, top: .69, width: .19, height: .19, scale: 4.5, threshold: 172 }
    ];
    const regions = await Promise.all(regionDefinitions.map(async (region) => {
      const x = Math.round(canvas.width * region.left);
      const y = Math.round(canvas.height * region.top);
      const width = Math.max(1, Math.round(canvas.width * region.width));
      const height = Math.max(1, Math.round(canvas.height * region.height));
      const crop = document.createElement("canvas");
      const outputScale = Math.min(region.scale, 2600 / Math.max(width, height));
      crop.width = Math.max(1, Math.round(width * outputScale));
      crop.height = Math.max(1, Math.round(height * outputScale));
      const cropContext = crop.getContext("2d", { willReadFrequently: Boolean(region.threshold) });
      cropContext.drawImage(canvas, x, y, width, height, 0, 0, crop.width, crop.height);
      if (region.threshold) {
        const cropImage = cropContext.getImageData(0, 0, crop.width, crop.height);
        for (let i = 0; i < cropImage.data.length; i += 4) {
          const value = cropImage.data[i] < region.threshold ? 0 : 255;
          cropImage.data[i] = value;
          cropImage.data[i + 1] = value;
          cropImage.data[i + 2] = value;
        }
        cropContext.putImageData(cropImage, 0, 0);
      }
      return { name: region.name, image: await canvasToBlob(crop, blob) };
    }));
    return { image: await canvasToBlob(canvas, blob), regions };
  } finally {
    bitmap.close?.();
  }
}

function parseTicketDate(value) {
  let year;
  let month;
  let day;
  let match = value.match(/\b(0?[1-9]|1[0-2])[/-](0?[1-9]|[12]\d|3[01])[/-](20\d{2}|\d{2})\b/);
  if (match) {
    [, month, day, year] = match;
  } else {
    match = value.match(/\b(20\d{2})[-/](0?[1-9]|1[0-2])[-/](0?[1-9]|[12]\d|3[01])\b/);
    if (match) [, year, month, day] = match;
  }
  if (!match) {
    const monthMatch = value.match(/\b(Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:tember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\.?\s+(\d{1,2}),?\s+(20\d{2})\b/i);
    if (monthMatch) {
      const monthIndex = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"].indexOf(monthMatch[1].slice(0, 3).toLowerCase());
      year = monthMatch[3];
      month = String(monthIndex + 1);
      day = monthMatch[2];
    }
  }
  if (!year) return null;
  const numericYear = Number(year.length === 2 ? `20${year}` : year);
  const numericMonth = Number(month);
  const numericDay = Number(day);
  const date = new Date(numericYear, numericMonth - 1, numericDay, 12);
  if (date.getFullYear() !== numericYear || date.getMonth() !== numericMonth - 1 || date.getDate() !== numericDay) return null;
  return localDateString(date);
}

function hasStreetAddress(value) {
  return /\b\d{1,6}\s+[\w.'#-]+(?:\s+[\w.'#-]+){0,5}\s+(?:street|st|avenue|ave|road|rd|drive|dr|lane|ln|boulevard|blvd|highway|hwy|way|court|ct|circle|cir|parkway|pkwy|place|pl|terrace|ter)\b/i.test(value);
}

function preferRecognizedAddress(current, candidate) {
  if (!candidate) return current;
  if (!current || (hasStreetAddress(candidate) && !hasStreetAddress(current))) {
    const locality = current?.split(",").slice(1).join(",").trim();
    return locality && !/\b\d{5}(?:-\d{4})?\b/.test(candidate) ? `${candidate}, ${locality}` : candidate;
  }
  return current;
}

function cleanCustomerName(value) {
  if (!value) return "";
  return value
    .replace(/(?:\s+(?:-|–|—)\s*|\s*(?:–|—)\s*|\s*-\s+).*$/, "")
    .replace(/\s{2,}/g, " ")
    .replace(/[|]+$/, "")
    .trim()
    .slice(0, 80);
}

function normalizeTicketAddress(value) {
  if (!value) return "";
  return value
    .replace(/^\s*(\d{1,6})\s+(?:CRA|CR\s*A|CRI|CR\s*1)(?=\b|\s)/i, "$1 CR-1")
    .replace(/\bPaim Harbor\b/gi, "Palm Harbor")
    .replace(/\bFlorida\b/gi, "FL")
    .replace(/\s{2,}/g, " ")
    .trim();
}

function stripTrailingCity(name, address) {
  const city = address?.match(/,\s*([A-Za-z][A-Za-z .'-]*?)\s*,?\s+[A-Z]{2}\s+\d{5}/)?.[1]?.trim();
  if (!name || !city) return name;
  const escaped = city.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const stripped = name.replace(new RegExp(`[\\s,–—-]+${escaped}$`, "i"), "").trim();
  return stripped || name;
}

function amountsAddUp(subtotal, tax, total) {
  return subtotal > 0 && tax >= 0 && tax <= subtotal * .2 && Math.abs(subtotal + tax - total) <= .021;
}

function extractPretaxPrice(lines) {
  const label = /\b(?:sub[\s-]?t[o0]t[a@][l1i]|pre[\s-]?tax(?:\s+(?:price|total|amount))?|job\s+price|price\s+before\s+tax)\b/i;
  const amount = /^\s*[:=]?\s*(?:[$£€]\s*|USD\s*)?(\d[\d,]*(?:\.\d{1,2})?)(?=\s|$|[|;])/i;
  for (let i = 0; i < lines.length; i++) {
    const match = lines[i].match(label);
    if (!match) continue;
    const remainder = lines[i].slice(match.index + match[0].length);
    const value = remainder.match(amount);
    if (value) return Number(value[1].replace(/,/g, "")).toFixed(2);
    if (!/^\s*[:=]?\s*$/.test(remainder)) continue;
    const next = lines[i + 1] || "";
    if (!/^\s*(?:[$£€]\s*|USD\s*)?\d[\d,]*(?:\.\d{1,2})?\s*$/i.test(next)) continue;
    const nextValue = next.match(amount);
    if (nextValue) return Number(nextValue[1].replace(/,/g, "")).toFixed(2);
  }
  return "";
}

function priceFromAmountColumn(text, surroundingText) {
  const subtotal = /\bsub[\s-]?t[o0]t[a@][l1i]\b/i.test(surroundingText);
  const tax = /\b(?:sales\s*)?tax\b/i.test(surroundingText);
  const total = /\btotal\b/i.test(surroundingText);
  if (!subtotal || !tax || !total) return "";
  const amounts = text.split(/\r?\n/)
    .map((line) => line.match(/^\s*(?:[$£€]\s*)?(\d{1,4}(?:,\d{3})*(?:[.,]\d{2}))\s*$/)?.[1])
    .filter(Boolean)
    .map((amount) => amount.includes(".") ? amount.replaceAll(",", "") : amount.replace(",", "."));
  const values = amounts.map(Number);
  for (let i = 0; i + 2 < values.length; i++) {
    if (amountsAddUp(values[i], values[i + 1], values[i + 2])) return values[i].toFixed(2);
  }
  return amounts.length === 3 ? values[0].toFixed(2) : "";
}

function priceFromConsistentTotals(text) {
  if (!/\bsub[\s-]?t[o0]t[a@][l1i]\b/i.test(text) || !/\btotal\b/i.test(text)) return "";
  const values = (text.match(/(?<![\d.])\d{1,4}\.\d{2}(?!\d)/g) || []).map(Number);
  for (let i = 0; i + 2 < values.length; i++) {
    if (amountsAddUp(values[i], values[i + 1], values[i + 2])) return values[i].toFixed(2);
  }
  return "";
}

function extractTicketFields(text) {
  const result = { customer: "", address: "", price: "", completionDate: "", text };
  const lines = text.split(/\r?\n/).map((line) => line.replace(/[|]/g, "I").trim()).filter(Boolean);
  const customerLabel = /^(?:customer(?:\s+name)?|client|establishment|business\s+name|account|bill\s+to)\s*[:#-]?\s*(.*)$/i;
  const contactLabel = /^contact\s*[:#-]?\s*(.*)$/i;
  const addressLabel = /^(?:(?:service|job|work)\s+)?(?:address|location)\s*[:#-]?\s*(.*)$/i;
  const genericHeading = /^(?:job\s*ticket|work\s*order|service\s*ticket|invoice|receipt|customer|address|date|description|technician|phone|fax)$/i;
  const numberedAddress = /^\s*\d{1,6}\s+[a-z][\w.'#-]*(?:\s+[\w.'#-]+){0,6}(?:,.*)?$/i;

  for (let i = 0; i < lines.length; i++) {
    const match = lines[i].match(customerLabel);
    if (!match) continue;
    result.customer = match[1].trim() || lines[i + 1]?.trim() || "";
    break;
  }
  if (!result.customer) {
    result.customer = lines.find((line) =>
      !genericHeading.test(line) &&
      !/^\$?\s*[\d,.]+/.test(line) &&
      !hasStreetAddress(line) &&
      !parseTicketDate(line) &&
      !contactLabel.test(line) &&
      !/\b(?:subtotal|total|tax|phone|fax|date|invoice|ticket|technician|vendor|store\s+number|office|home|cell|commercial|residential|insured|estimates|independently|operated|since|www)\b/i.test(line)
    )?.slice(0, 80) || "";
  }
  if (!result.customer) {
    for (let i = 0; i < lines.length; i++) {
      const match = lines[i].match(contactLabel);
      if (!match) continue;
      result.customer = match[1].trim() || lines[i + 1]?.trim() || "";
      break;
    }
  }
  result.customer = cleanCustomerName(result.customer);

  for (let i = 0; i < lines.length; i++) {
    const match = lines[i].match(addressLabel);
    if (!match) continue;
    const inlineAddress = match[1].trim();
    const addressLine = inlineAddress ? i : i + 1;
    result.address = inlineAddress || lines[i + 1]?.trim() || "";
    const continuation = lines[addressLine + 1];
    if (result.address && continuation && /\b\d{5}(?:-\d{4})?\b/.test(continuation) && !/\b\d{5}(?:-\d{4})?\b/.test(result.address)) {
      result.address = `${result.address}, ${continuation}`;
    }
    break;
  }
  if (!result.address) {
    const streetLine = lines.findIndex(hasStreetAddress);
    const addressLine = streetLine >= 0
      ? streetLine
      : lines.findIndex((line) => numberedAddress.test(line) && !/^\d{3}[\s().-]*\d{3}/.test(line));
    if (addressLine >= 0) {
      result.address = lines[addressLine];
      if (lines[addressLine + 1] && /\b\d{5}(?:-\d{4})?\b/.test(lines[addressLine + 1])) {
        result.address += `, ${lines[addressLine + 1]}`;
      }
    }
  }
  result.address = normalizeTicketAddress(result.address);

  result.price = extractPretaxPrice(lines);

  for (let i = 0; i < lines.length; i++) {
    if (!/\b(?:completed|completion|actual|performed|work\s+date|service\s+date|date\s+of\s+service)\b/i.test(lines[i])) continue;
    if (/\b(?:scheduled|appointment|estimate|printed|invoice\s+date)\b/i.test(lines[i])) continue;
    result.completionDate = parseTicketDate(lines[i]) || parseTicketDate(lines[i + 1] || "") || "";
    if (result.completionDate) break;
  }
  if (/\bPaim Harbor\b/i.test(result.customer) && /\bPalm Harbor\b/i.test(result.address)) {
    result.customer = result.customer.replace(/\bPaim Harbor\b/gi, "Palm Harbor");
  }
  result.customer = stripTrailingCity(result.customer, result.address);
  return result;
}

async function rereadSubtotalRow(worker, image, blocks) {
  const lines = (blocks || []).flatMap((block) =>
    (block.paragraphs || []).flatMap((paragraph) => paragraph.lines || [])
  );
  const line = lines.find((item) => /\bsub[\s-]?t[o0]t[a@][l1i]\b/i.test(item.text || ""));
  if (!line || !line.bbox || !("createImageBitmap" in window)) return null;

  const bitmap = await createImageBitmap(image);
  try {
    const { x0, y0, x1, y1 } = line.bbox;
    if (![x0, y0, x1, y1].every(Number.isFinite) || x0 < 0 || y0 < 0 ||
        x1 <= x0 || y1 <= y0 || x1 > bitmap.width || y1 > bitmap.height) return null;
    const height = y1 - y0;
    const left = Math.max(0, Math.floor(x0 - bitmap.width * .01));
    const top = Math.max(0, Math.floor(y0 - height * .2));
    const bottom = Math.min(bitmap.height, Math.ceil(y1 + height * .2));
    const canvas = document.createElement("canvas");
    canvas.width = (bitmap.width - left) * 2;
    canvas.height = (bottom - top) * 2;
    canvas.getContext("2d").drawImage(bitmap, left, top, bitmap.width - left, bottom - top, 0, 0, canvas.width, canvas.height);
    const crop = await new Promise((resolve, reject) => {
      canvas.toBlob((result) => result ? resolve(result) : reject(new Error("Could not prepare the subtotal row.")), "image/png");
    });
    return (await worker.recognize(crop, { tessedit_pageseg_mode: "7" })).data.text || "";
  } finally {
    bitmap.close?.();
  }
}

async function recognizeTicket(blob) {
  $("#camera-message").textContent = "Preparing ticket image for on-device reading.";
  try {
    const worker = await getTesseractWorker();
    let prepared;
    try {
      prepared = await prepareTicketImage(blob);
    } catch (error) {
      console.warn("Ticket preprocessing failed; using the original photo.", error);
      prepared = { image: blob, regions: [] };
    }
    const firstPass = await worker.recognize(prepared.image, {}, { blocks: true });
    let best = firstPass.data;
    let bestImage = prepared.image;
    if (prepared.image !== blob && (best.confidence < 62 || best.text.trim().length < 20)) {
      $("#camera-message").textContent = "Checking the original photo for clearer text.";
      const originalPass = await worker.recognize(blob, {}, { blocks: true });
      if (originalPass.data.confidence > best.confidence || originalPass.data.text.length > best.text.length * 1.5) {
        best = originalPass.data;
        bestImage = blob;
      }
    }
    const recognizedTexts = [best.text || ""];
    let result = extractTicketFields(recognizedTexts[0]);
    for (const region of prepared.regions) {
      const needsRegion = region.name === "Customer and address area"
        ? !result.address || !hasStreetAddress(result.address)
        : !result.price;
      if (!needsRegion) continue;
      $("#camera-message").textContent = `Reading the ${region.name.toLowerCase()}.`;
      const isAmountColumn = region.name === "Subtotal amount column";
      const regionOptions = isAmountColumn
        ? { tessedit_pageseg_mode: "4", tessedit_char_whitelist: "0123456789.$," }
        : {};
      const regionPass = await worker.recognize(region.image, regionOptions);
      const regionText = regionPass.data.text || "";
      recognizedTexts.push(`[${region.name}]\n${regionText}`);
      const regionFields = extractTicketFields(regionText);
      if (!result.customer && regionFields.customer) result.customer = regionFields.customer;
      result.address = preferRecognizedAddress(result.address, regionFields.address);
      if (!result.price && region.name === "Subtotal area" && regionFields.price) result.price = regionFields.price;
      if (!result.price && isAmountColumn) {
        result.price = priceFromAmountColumn(regionText, recognizedTexts.slice(0, -1).join("\n"));
      }
      if (!result.completionDate && regionFields.completionDate) result.completionDate = regionFields.completionDate;
    }
    let rowReadFailed = false;
    const trySubtotalRow = async (image, page) => {
      try {
        const rowText = await rereadSubtotalRow(worker, image, page.blocks);
        if (rowText) {
          recognizedTexts.push(`[Subtotal row]\n${rowText}`);
          result.price = extractPretaxPrice(rowText.split(/\r?\n/));
        }
      } catch (error) {
        rowReadFailed = true;
        console.error("Could not reread the subtotal row.", error);
      }
    };
    if (!result.price) {
      $("#camera-message").textContent = "Reading the subtotal row.";
      await trySubtotalRow(bestImage, best);
    }
    if (!result.price) {
      const subtotalRegion = prepared.regions.find((region) => region.name === "Subtotal area");
      const amountColumn = prepared.regions.find((region) => region.name === "Subtotal amount column");
      const retries = [
        { name: "Original photo, sparse text", image: blob, mode: "11" },
        { name: "Original photo, single block", image: blob, mode: "6" },
        ...(subtotalRegion ? [{ name: "Subtotal area, sparse text", image: subtotalRegion.image, mode: "11" }] : []),
        ...(amountColumn ? [
          { name: "Subtotal amount column, single column", image: amountColumn.image, mode: "4", whitelist: "0123456789.$," },
          { name: "Subtotal amount column, sparse digits", image: amountColumn.image, mode: "11", whitelist: "0123456789.$," }
        ] : [])
      ];
      for (const retry of retries) {
        $("#camera-message").textContent = `Checking ${retry.name.toLowerCase()} for the subtotal.`;
        try {
          const options = { tessedit_pageseg_mode: retry.mode };
          if (retry.whitelist) options.tessedit_char_whitelist = retry.whitelist;
          const pass = await worker.recognize(retry.image, options, { blocks: true });
          const retryText = pass.data.text || "";
          if (retryText) recognizedTexts.push(`[${retry.name}]\n${retryText}`);
          result.price = extractPretaxPrice(retryText.split(/\r?\n/));
          if (!result.price) {
            result.price = priceFromAmountColumn(retryText, recognizedTexts.join("\n"));
          }
          if (!result.price) await trySubtotalRow(retry.image, pass.data);
          if (result.price) break;
        } catch (error) {
          rowReadFailed = true;
          console.error(`Could not check ${retry.name.toLowerCase()} for a subtotal.`, error);
        }
      }
    }
    if (!result.price) result.price = priceFromConsistentTotals(recognizedTexts.join("\n"));
    result.text = recognizedTexts.filter(Boolean).join("\n\n");
    return {
      ...result,
      message: result.text.trim()
        ? result.price
          ? "Text read on this device. Review the recognized text and correct any fields before approving."
          : rowReadFailed
            ? "Could not reread the subtotal row. Enter or correct the pre-tax price manually, then review all fields."
            : "Could not confidently read a pre-tax price. Enter or correct the subtotal manually, then review all fields."
        : "No text was confidently recognized. Review and enter the ticket details."
    };
  } catch (error) {
    console.error("On-device OCR could not run.", error);
    return {
      customer: "", address: "", price: "", completionDate: "", text: "",
      message: "Could not load the on-device text reader. Check your connection, then review and enter the ticket details."
    };
  }
}

function potentialDuplicates(values, skipId = null) {
  const customer = values.customer.trim().toLowerCase();
  const date = values.completionDate;
  const price = Number(values.price);
  if (!customer || !date) return [];
  return data.jobs.filter((job) => {
    if (job.id === skipId) return false;
    const sameCustomer = job.customer?.trim().toLowerCase() === customer;
    const sameDate = job.completionDate === date;
    const samePrice = Number(job.price) === price;
    return (sameCustomer && sameDate) || (sameDate && samePrice && price > 0);
  });
}

function updateDateAssignment() {
  const date = $("#field-date").value;
  if (!date) {
    $("#date-assignment").textContent = "Select the date the work was actually completed.";
    return;
  }
  const selected = parseLocalDate(date);
  const week = $("#field-week").value;
  $("#date-assignment").textContent = `${week ? `Week ${week} · ` : ""}${DAY_NAMES[(selected.getDay() + 6) % 7]} · Actual completion date`;
}

function updateDuplicateWarning() {
  const values = { customer: $("#field-customer").value, completionDate: $("#field-date").value, price: $("#field-price").value };
  const matches = potentialDuplicates(values, currentEditId);
  const warning = $("#duplicate-warning");
  warning.classList.toggle("hidden", matches.length === 0);
  warning.textContent = matches.length ? `Possible match: ${matches.map((job) => `${job.customer} · ${parseLocalDate(job.completionDate).toLocaleDateString()} · ${money(job.price)} (${job.status === "verified" ? "verified" : "awaiting review"})`).join("; ")}. Save only if this is a separate job.` : "";
}

async function openJobEditor(id = null, defaults = {}) {
  currentEditId = id;
  const existing = id ? data.jobs.find((job) => job.id === id) : null;
  $("#job-form").reset();
  $("#duplicate-warning").classList.add("hidden");
  $("#photo-review").classList.add("hidden");
  $("#ocr-notice").classList.add("hidden");
  $("#ocr-text-details").classList.add("hidden");
  $("#ocr-text").textContent = "";
  $("#delete-job").classList.toggle("hidden", !existing);
  $("#job-eyebrow").textContent = existing ? (existing.status === "verified" ? "VERIFIED JOB" : "TICKET REVIEW") : "NEW JOB";
  $("#job-dialog-title").textContent = existing ? "Edit job" : defaults.photoId ? "Review ticket" : "Add job";
  $("#save-pending").classList.toggle("hidden", existing?.status === "verified");
  $("#approve-job").textContent = existing?.status === "verified" ? "Save changes" : "Approve job";
  $("#field-customer").value = existing?.customer || defaults.customer || "";
  $("#field-address").value = existing?.address || defaults.address || "";
  $("#field-price").value = existing?.price ?? defaults.price ?? "";
  $("#field-week").value = String(existing?.week || defaults.week || "");
  $("#field-date").value = existing?.completionDateConfirmed === false
    ? ""
    : existing?.completionDate || defaults.completionDate || "";
  if (existing?.photoId || defaults.photoId) {
    const image = await getPhoto(existing?.photoId || defaults.photoId).catch((error) => {
      console.error(error);
      return null;
    });
    if (image) {
      $("#job-photo").src = URL.createObjectURL(image);
      $("#photo-review").classList.remove("hidden");
      updatePhotoHint(existing);
    }
  }
  if (defaults.ocrMessage) {
    $("#ocr-notice").textContent = defaults.ocrMessage;
    $("#ocr-notice").classList.remove("hidden");
  }
  const ocrText = existing?.ocrText || defaults.ocrText || "";
  if (ocrText) {
    $("#ocr-text").textContent = ocrText;
    $("#ocr-text-details").classList.remove("hidden");
  }
  updateDateAssignment();
  updateDuplicateWarning();
  if (!$("#job-dialog").open) $("#job-dialog").showModal();
}

function updatePhotoHint(job) {
  const hint = $("#photo-hint");
  const photoCount = job ? jobPhotoIds(job).length : 1;
  $("#open-job-gallery").classList.toggle("hidden", !job);
  $("#open-job-gallery").textContent = `Photos (${photoCount})`;
  const meta = job ? data.photoMeta?.[job.photoId] : null;
  const better = job ? recommendedPhotoId(job) : null;
  hint.classList.toggle("hidden", !meta);
  hint.textContent = meta
    ? `Scanner photo clarity: ${meta.label} (${meta.score}/100).${better ? " A clearer photo is saved for this job — open Photos to switch." : ""}`
    : "";
}

function closeJobEditor() {
  $("#job-dialog").close();
  currentEditId = null;
}

async function useCapturedPhoto() {
  if (!stagedPhoto) return;
  const button = $("#use-photo");
  button.disabled = true;
  button.textContent = "Reading…";
  try {
    const photoId = await savePhoto(stagedPhoto);
    const photoBlob = stagedPhoto;
    const scan = await recognizeTicket(photoBlob);
    let duplicateNote = "";
    try {
      const meta = await ensurePhotoMeta(photoId, photoBlob);
      const match = await findDuplicatePhotoJob(photoId, meta?.hash);
      if (match) duplicateNote = ` This photo looks like the ticket already saved as #${match.number} ${match.customer || "Untitled job"}. Check before approving.`;
    } catch (error) {
      console.error("Could not assess ticket photo clarity.", error);
    }
    const scannedJob = {
      id: uid(),
      number: data.nextJobNumber,
      customer: scan.customer,
      address: scan.address,
      price: scan.price === "" ? "" : Number(scan.price),
      ocrText: scan.text,
      completionDate: scan.completionDate || "",
      completionDateConfirmed: false,
      status: "awaiting-review",
      setId: currentSet().id,
      week: null,
      photoId,
      extraPhotoIds: [],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };
    const reopened = currentSet().completed;
    const nextData = {
      ...data,
      jobs: [...data.jobs, scannedJob],
      sets: reopenSetsForJobs([scannedJob]),
      nextJobNumber: data.nextJobNumber + 1
    };
    if (!saveData(nextData)) {
      await deletePhoto(photoId);
      return;
    }
    render();
    await stopCamera();
    $("#camera-dialog").close();
    clearStagedPhoto();
    await openJobEditor(scannedJob.id, { ocrMessage: scan.message + duplicateNote });
    if (reopened) showToast("Full Set reopened because a ticket was added.");
  } catch (error) {
    console.error(error);
    showToast(error.message || "Could not save the photo.");
  } finally {
    button.disabled = false;
    button.textContent = "Use photo";
  }
}

async function saveJob(status) {
  const customer = $("#field-customer").value.trim();
  const address = $("#field-address").value.trim();
  const priceInput = $("#field-price").value.trim();
  const price = priceInput === "" ? null : Number(priceInput);
  const completionDate = $("#field-date").value;
  const week = Number($("#field-week").value);
  $("#field-date").setCustomValidity(completionDate ? "" : "Select the date the job was actually completed.");
  $("#field-customer").setCustomValidity(status === "verified" && !customer ? "Add the customer before approving this job." : "");
  $("#field-price").setCustomValidity(status === "verified" && (price === null || !Number.isFinite(price) || price < 0) ? "Enter the pre-tax job price before approving this job." : "");
  if (!$("#job-form").reportValidity()) {
    return;
  }
  const duplicates = potentialDuplicates({ customer, completionDate, price: price ?? 0 }, currentEditId);
  if (duplicates.length) {
    const confirmed = window.confirm("A similar ticket already exists. Save this as a separate job anyway?");
    if (!confirmed) return;
  }
  const current = currentEditId ? data.jobs.find((job) => job.id === currentEditId) : null;
  const job = {
    id: current?.id || uid(),
    number: current?.number || data.nextJobNumber,
    customer, address, price: price === null ? null : Math.round((Number.isFinite(price) && price >= 0 ? price : 0) * 100) / 100, completionDate,
    ocrText: current?.ocrText || "", completionDateConfirmed: true,
    status, week, setId: current?.setId || currentSet().id,
    photoId: current?.photoId || null,
    extraPhotoIds: current?.extraPhotoIds || [],
    createdAt: current?.createdAt || new Date().toISOString(),
    updatedAt: new Date().toISOString()
  };
  const changed = !current || ["customer", "address", "price", "completionDate", "completionDateConfirmed", "status", "week"]
    .some((key) => current[key] !== job[key]);
  const reopened = changed && data.sets.some((set) => set.id === job.setId && set.completed);
  const sets = changed ? reopenSetsForJobs([current, job]) : data.sets;
  const nextData = {
    ...data,
    jobs: current ? data.jobs.map((item) => item.id === current.id ? job : item) : [...data.jobs, job],
    sets,
    nextJobNumber: data.nextJobNumber + (current ? 0 : 1)
  };
  if (!saveData(nextData)) return;
  closeJobEditor();
  render();
  showToast(reopened ? "Job saved. The affected Full Set was reopened." : status === "verified" ? "Job approved and added to your Full Set." : "Job saved for review.");
}

async function replacePhoto() {
  replacementJobId = currentEditId;
  $("#job-dialog").close();
  await openCamera();
  $("#camera-message").textContent = "Take a replacement photo. It will stay private on this device.";
  $("#use-photo").onclick = useReplacementPhoto;
}

async function useReplacementPhoto() {
  const job = data.jobs.find((item) => item.id === replacementJobId);
  if (!job || !stagedPhoto) return;
  try {
    const newPhotoId = await savePhoto(stagedPhoto);
    const updatedJob = { ...job, photoId: newPhotoId, extraPhotoIds: jobPhotoIds(job), updatedAt: new Date().toISOString() };
    const nextData = { ...data, jobs: data.jobs.map((item) => item.id === job.id ? updatedJob : item) };
    if (!saveData(nextData)) {
      await deletePhoto(newPhotoId);
      return;
    }
    await ensurePhotoMeta(newPhotoId, stagedPhoto).catch((error) => console.error("Could not assess ticket photo clarity.", error));
    await stopCamera();
    replacementJobId = null;
    $("#camera-dialog").close();
    clearStagedPhoto();
    $("#use-photo").onclick = useCapturedPhoto;
    await openJobEditor(job.id);
    render();
  } catch (error) {
    console.error(error);
    showToast(error.message || "Could not replace the photo.");
  }
}

async function deleteJob() {
  const job = data.jobs.find((item) => item.id === currentEditId);
  if (!job || !window.confirm(`Delete ${job.customer || "this job"} and its ticket photo? This cannot be undone.`)) return;
  const photoMeta = { ...data.photoMeta };
  for (const id of jobPhotoIds(job)) delete photoMeta[id];
  const reopened = data.sets.some((set) => set.id === job.setId && set.completed);
  const sets = reopenSetsForJobs([job]);
  const nextData = { ...data, photoMeta, sets, jobs: data.jobs.filter((item) => item.id !== job.id) };
  if (!saveData(nextData)) return;
  try {
    await Promise.all(jobPhotoIds(job).map(deletePhoto));
  } catch (error) {
    console.error(error);
    showToast("Job deleted, but its photo could not be removed.");
  }
  closeJobEditor();
  render();
  showToast(reopened ? "Job deleted. The Full Set was reopened." : "Job deleted.");
}

async function rescanTicket(skipConfirm = false) {
  const job = data.jobs.find((item) => item.id === currentEditId);
  if (!job?.photoId) return;
  if (!skipConfirm && !window.confirm("Read the saved ticket photo again and replace any recognized customer, address, or price fields? You can review and correct everything before saving.")) return;

  const button = $("#rescan-ticket");
  button.disabled = true;
  button.textContent = "Reading…";
  try {
    const photo = await getPhoto(job.photoId);
    if (!photo) throw new Error("The saved ticket photo could not be found.");
    const scan = await recognizeTicket(photo);
    if (scan.customer) $("#field-customer").value = scan.customer;
    if (scan.address) $("#field-address").value = scan.address;
    if (scan.price) $("#field-price").value = scan.price;
    else if (job.status !== "verified" && Number(job.price) === 0) $("#field-price").value = "";
    $("#ocr-notice").textContent = scan.message;
    $("#ocr-notice").classList.remove("hidden");
    $("#ocr-text").textContent = scan.text;
    $("#ocr-text-details").classList.toggle("hidden", !scan.text);
    updateDuplicateWarning();
    showToast("Ticket read again. Review all fields and correct anything needed.");
  } catch (error) {
    console.error("Could not reread saved ticket photo.", error);
    showToast(error.message || "Could not reread the saved ticket photo.");
  } finally {
    button.disabled = false;
    button.textContent = "Re-read ticket";
  }
}

function setReportMode(mode) {
  reportMode = mode;
  $("#minimal-tab").classList.toggle("selected", mode === "minimal");
  $("#detailed-tab").classList.toggle("selected", mode === "detailed");
  $("#minimal-tab").setAttribute("aria-selected", String(mode === "minimal"));
  $("#detailed-tab").setAttribute("aria-selected", String(mode === "detailed"));
  renderReport(currentJobs());
}

function exportCsv() {
  const jobs = currentJobs().filter((job) => job.status === "verified");
  const rows = [
    ["Job number", "Customer", "Address", "Completion date", "Job price before tax", "Status", "Week", "Day"],
    ...jobs.map((job) => {
      const { week, day } = jobWeekDay(job);
      return [String(job.number).padStart(3, "0"), job.customer, job.address, job.completionDate, Number(job.price).toFixed(2), "Verified", `Week ${week}`, day];
    })
  ];
  const csv = rows.map((row) => row.map((field) => `"${String(field ?? "").replaceAll('"', '""')}"`).join(",")).join("\r\n");
  const url = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = `full-set-${data.sets.findIndex((set) => set.id === currentSet().id) + 1}.csv`;
  link.click();
  URL.revokeObjectURL(url);
  showToast("Verified jobs exported as CSV.");
}

function bytesToBase64(bytes) {
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
  }
  return btoa(binary);
}

function base64ToBytes(value) {
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) {
    throw new Error("Invalid base64 data.");
  }
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

function isValidDateString(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = parseLocalDate(value);
  return localDateString(date) === value;
}

function validateBackup(payload) {
  if (!payload || payload.format !== "fieldnotes-backup" || ![1, 2].includes(payload.version)) {
    throw new Error("This is not a supported Fieldnotes backup file.");
  }
  const backupData = payload.data;
  if (!backupData || !Array.isArray(backupData.jobs) || !isValidDateString(backupData.anchorDate) ||
      !Number.isInteger(backupData.nextJobNumber) || backupData.nextJobNumber < 1 || !Array.isArray(payload.photos) ||
      !(payload.version !== 1 || backupData.completedSets == null || (Array.isArray(backupData.completedSets) &&
        backupData.completedSets.every(isValidDateString) &&
        new Set(backupData.completedSets).size === backupData.completedSets.length))) {
    throw new Error("The backup file is missing required job or pay-period data.");
  }

  const photoIds = new Set();
  const photos = payload.photos.map((photo) => {
    if (!photo || typeof photo.id !== "string" || !photo.id || photoIds.has(photo.id) ||
        typeof photo.type !== "string" || typeof photo.data !== "string") {
      throw new Error("The backup contains an invalid ticket photo.");
    }
    photoIds.add(photo.id);
    let bytes;
    try {
      bytes = base64ToBytes(photo.data);
    } catch {
      throw new Error("A ticket photo in the backup could not be decoded.");
    }
    return [photo.id, new Blob([bytes], { type: photo.type })];
  });

  const jobIds = new Set();
  for (const job of backupData.jobs) {
    if (!job || typeof job.id !== "string" || !job.id || jobIds.has(job.id) ||
        !Number.isInteger(job.number) || job.number < 1 ||
        typeof job.customer !== "string" || typeof job.address !== "string" ||
        !["awaiting-review", "needs-correction", "verified"].includes(job.status) ||
        !(job.price === null || job.price === "" || (typeof job.price === "number" && Number.isFinite(job.price) && job.price >= 0)) ||
        !(job.completionDate === "" || isValidDateString(job.completionDate)) ||
        !(job.photoId == null || typeof job.photoId === "string") ||
        !(job.extraPhotoIds == null || (Array.isArray(job.extraPhotoIds) && job.extraPhotoIds.every((id) => typeof id === "string")))) {
      throw new Error("The backup contains an invalid job record.");
    }
    jobIds.add(job.id);
    job.extraPhotoIds = job.extraPhotoIds || [];
    if ([job.photoId, ...job.extraPhotoIds].some((id) => id && !photoIds.has(id))) {
      throw new Error("A job in the backup refers to a missing ticket photo.");
    }
  }
  const photoMeta = backupData.photoMeta && typeof backupData.photoMeta === "object" && !Array.isArray(backupData.photoMeta) ? backupData.photoMeta : {};
  if (payload.version === 1) {
    const completedSets = backupData.completedSets || [];
    for (const key of completedSets) {
      const jobs = backupData.jobs.filter((job) => job.completionDate &&
        periodStartForDate(parseLocalDate(job.completionDate), backupData.anchorDate) === key);
      if (periodStartForDate(parseLocalDate(key), backupData.anchorDate) !== key ||
          !jobs.length || jobs.some((job) => job.status !== "verified")) {
        throw new Error("The backup contains an invalid completed Full Set.");
      }
    }
    return { data: migrateLegacyData({ ...backupData, photoMeta, completedSets }), photos };
  }
  if (!Array.isArray(backupData.sets) || !backupData.sets.length) throw new Error("The backup contains no Full Sets.");
  const setIds = new Set();
  for (const set of backupData.sets) {
    if (!set || typeof set.id !== "string" || !set.id || setIds.has(set.id) || typeof set.completed !== "boolean") {
      throw new Error("The backup contains an invalid Full Set.");
    }
    setIds.add(set.id);
  }
  if (!setIds.has(backupData.selectedSetId)) throw new Error("The backup has an invalid selected Full Set.");
  for (const job of backupData.jobs) {
    if (!setIds.has(job.setId) || !([1, 2].includes(job.week) || (job.week === null && job.status !== "verified"))) {
      throw new Error("A job in the backup has an invalid Full Set or week.");
    }
  }
  for (const set of backupData.sets) {
    const jobs = backupData.jobs.filter((job) => job.setId === set.id);
    if (set.completed && (!jobs.length || jobs.some((job) => job.status !== "verified"))) {
      throw new Error("The backup contains an invalid completed Full Set.");
    }
  }
  return { data: { ...backupData, photoMeta }, photos };
}

async function exportBackup() {
  const backupData = JSON.parse(JSON.stringify(data));
  const photos = await readAllPhotos();
  const photoData = await Promise.all(photos.map(async ([id, blob]) => ({
    id,
    type: blob.type || "application/octet-stream",
    data: bytesToBase64(new Uint8Array(await blob.arrayBuffer()))
  })));
  const backup = {
    format: "fieldnotes-backup",
    version: 2,
    exportedAt: new Date().toISOString(),
    data: backupData,
    photos: photoData
  };
  const file = new Blob([JSON.stringify(backup)], { type: "application/json" });
  const url = URL.createObjectURL(file);
  const link = document.createElement("a");
  link.href = url;
  link.download = `fieldnotes-backup-${localDateString(new Date())}.json`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  showToast(`Backup exported with ${backupData.jobs.length} jobs and ${photos.length} ticket photos.`);
}

async function importBackup(file) {
  if (!file) return;
  const parsed = JSON.parse(await file.text());
  const backup = validateBackup(parsed);
  if (!window.confirm(`Replace all current jobs and ticket photos with this backup? It contains ${backup.data.jobs.length} jobs and ${backup.photos.length} photos.`)) return;

  const previousStorage = localStorage.getItem(STORAGE_KEY);
  const previousPhotos = await readAllPhotos();
  localStorage.setItem(STORAGE_KEY, JSON.stringify(backup.data));
  try {
    await replaceAllPhotos(backup.photos);
  } catch (error) {
    try {
      if (previousStorage === null) localStorage.removeItem(STORAGE_KEY);
      else localStorage.setItem(STORAGE_KEY, previousStorage);
    } catch (restoreError) {
      console.error("Could not roll back job data after import failed.", restoreError);
    }
    throw error;
  }
  data = backup.data;
  $("#settings-dialog").close();
  render();
  showToast("Backup restored. Your jobs and ticket photos are ready.");
}

async function resetAllAppData() {
  if (!window.confirm("Permanently delete every saved job and ticket photo from this device? This cannot be undone. Export a backup first if you may need this data.")) return;
  const previousPhotos = await readAllPhotos();
  await replaceAllPhotos([]);
  try {
    localStorage.removeItem(STORAGE_KEY);
  } catch (error) {
    try {
      await replaceAllPhotos(previousPhotos);
    } catch (restoreError) {
      console.error("Could not restore ticket photos after reset failed.", restoreError);
    }
    throw error;
  }
  data = loadData();
  referenceRate = 15;
  $("#settings-dialog").close();
  render();
  showToast("All saved jobs and ticket photos were deleted.");
}

const jobPhotoIds = (job) => [...new Set([job.photoId, ...(Array.isArray(job.extraPhotoIds) ? job.extraPhotoIds : [])].filter(Boolean))];

async function analyzePhoto(blob) {
  const bitmap = await createImageBitmap(blob);
  try {
    const scale = Math.min(1, 640 / Math.max(bitmap.width, bitmap.height));
    const width = Math.max(9, Math.round(bitmap.width * scale));
    const height = Math.max(9, Math.round(bitmap.height * scale));
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext("2d", { willReadFrequently: true });
    context.drawImage(bitmap, 0, 0, width, height);
    const pixels = context.getImageData(0, 0, width, height).data;
    const gray = new Float32Array(width * height);
    const histogram = new Uint32Array(256);
    for (let i = 0; i < gray.length; i++) {
      const value = pixels[i * 4] * .299 + pixels[i * 4 + 1] * .587 + pixels[i * 4 + 2] * .114;
      gray[i] = value;
      histogram[Math.round(value)]++;
    }
    let laplacianSum = 0;
    let laplacianSquares = 0;
    let samples = 0;
    for (let y = 1; y < height - 1; y++) {
      for (let x = 1; x < width - 1; x++) {
        const i = y * width + x;
        const edge = 4 * gray[i] - gray[i - 1] - gray[i + 1] - gray[i - width] - gray[i + width];
        laplacianSum += edge;
        laplacianSquares += edge * edge;
        samples++;
      }
    }
    const mean = laplacianSum / samples;
    const sharpness = laplacianSquares / samples - mean * mean;
    const percentile = (fraction) => {
      let sum = 0;
      for (let value = 0; value < 256; value++) {
        sum += histogram[value];
        if (sum >= gray.length * fraction) return value;
      }
      return 255;
    };
    const contrast = percentile(.95) - percentile(.05);
    const brightness = percentile(.7);
    const glare = histogram.slice(252).reduce((total, count) => total + count, 0) / gray.length;

    const hashCanvas = document.createElement("canvas");
    hashCanvas.width = 9;
    hashCanvas.height = 8;
    const hashContext = hashCanvas.getContext("2d", { willReadFrequently: true });
    hashContext.drawImage(bitmap, 0, 0, 9, 8);
    const small = hashContext.getImageData(0, 0, 9, 8).data;
    let bits = "";
    for (let y = 0; y < 8; y++) {
      for (let x = 0; x < 8; x++) {
        const a = small[(y * 9 + x) * 4] * .299 + small[(y * 9 + x) * 4 + 1] * .587 + small[(y * 9 + x) * 4 + 2] * .114;
        const b = small[(y * 9 + x + 1) * 4] * .299 + small[(y * 9 + x + 1) * 4 + 1] * .587 + small[(y * 9 + x + 1) * 4 + 2] * .114;
        bits += a > b ? "1" : "0";
      }
    }
    return { ...scorePhotoQuality({ sharpness, contrast, brightness, glare, longSide: Math.max(bitmap.width, bitmap.height) }), hash: bitsToHex(bits) };
  } finally {
    bitmap.close?.();
  }
}

function scorePhotoQuality({ sharpness, contrast, brightness, glare, longSide }) {
  const clamp = (value) => Math.max(0, Math.min(1, value));
  const sharp = clamp(sharpness / 450);
  const contrastScore = clamp((contrast - 40) / 90);
  const lightScore = brightness < 150 ? clamp((brightness - 60) / 90) : brightness > 245 ? clamp((255 - brightness) / 10) : 1;
  const resolution = clamp(longSide / 1800);
  const glarePenalty = clamp((glare - .04) / .2) * .25;
  const score = Math.round(100 * clamp(sharp * .5 + contrastScore * .2 + lightScore * .15 + resolution * .15 - glarePenalty));
  const notes = [];
  if (sharp < .45) notes.push("looks blurry");
  if (lightScore < .6) notes.push(brightness < 150 ? "too dark" : "washed out");
  if (contrastScore < .5) notes.push("low contrast");
  if (glarePenalty > .05) notes.push("glare");
  if (resolution < .6) notes.push("low resolution");
  return { score, label: score >= 72 ? "Clear" : score >= 48 ? "Fair" : "Poor", notes };
}

function bitsToHex(bits) {
  let hex = "";
  for (let i = 0; i < bits.length; i += 4) hex += parseInt(bits.slice(i, i + 4), 2).toString(16);
  return hex;
}

function hashDistance(a, b) {
  if (!a || !b || a.length !== b.length) return 64;
  let distance = 0;
  for (let i = 0; i < a.length; i++) {
    let bits = parseInt(a[i], 16) ^ parseInt(b[i], 16);
    while (bits) {
      distance += bits & 1;
      bits >>= 1;
    }
  }
  return distance;
}

async function ensurePhotoMeta(photoId, blob = null) {
  const cached = data.photoMeta?.[photoId];
  if (cached?.hash) return cached;
  const photo = blob || await getPhoto(photoId);
  if (!photo) return null;
  const meta = await analyzePhoto(photo);
  data = { ...data, photoMeta: { ...data.photoMeta, [photoId]: meta } };
  saveData(data);
  return meta;
}

function recommendedPhotoId(job) {
  const scored = jobPhotoIds(job).map((id) => [id, data.photoMeta?.[id]?.score]).filter(([, score]) => Number.isFinite(score));
  if (scored.length < 2) return null;
  scored.sort((a, b) => b[1] - a[1]);
  return scored[0][1] - (data.photoMeta[job.photoId]?.score ?? 0) >= 8 ? scored[0][0] : null;
}

async function findDuplicatePhotoJob(photoId, hash) {
  if (!hash) return null;
  for (const job of data.jobs) {
    for (const id of jobPhotoIds(job)) {
      if (id === photoId) continue;
      const meta = await ensurePhotoMeta(id).catch(() => null);
      if (meta && hashDistance(hash, meta.hash) <= 6) return job;
    }
  }
  return null;
}

const galleryUrls = [];
let galleryJobId = null;

function clearGalleryUrls() {
  while (galleryUrls.length) URL.revokeObjectURL(galleryUrls.pop());
}

async function openGallery(jobId = null) {
  galleryJobId = jobId;
  clearGalleryUrls();
  const list = $("#gallery-list");
  list.textContent = "";
  const jobs = data.jobs.filter((job) => (!jobId || job.id === jobId) && jobPhotoIds(job).length)
    .sort((a, b) => b.number - a.number);
  $("#gallery-title").textContent = jobId ? "Photos for this job" : "Ticket photo gallery";
  $("#gallery-empty").classList.toggle("hidden", jobs.length > 0);
  if (!$("#gallery-dialog").open) $("#gallery-dialog").showModal();
  for (const job of jobs) {
    const section = document.createElement("section");
    section.className = "gallery-job";
    const heading = document.createElement("h3");
    heading.textContent = `#${job.number} ${job.customer || "Untitled job"} · ${jobPriceLabel(job)}`;
    const grid = document.createElement("div");
    grid.className = "gallery-grid";
    section.append(heading, grid);
    list.append(section);
    const recommended = recommendedPhotoId(job);
    for (const id of jobPhotoIds(job)) {
      const blob = await getPhoto(id).catch(() => null);
      if (!blob) continue;
      const meta = await ensurePhotoMeta(id, blob).catch((error) => {
        console.error("Could not assess ticket photo clarity.", error);
        return null;
      });
      grid.append(makePhotoCard(job, id, blob, meta, recommendedPhotoId(job) ?? recommended));
    }
  }
}

function makePhotoCard(job, id, blob, meta, recommended) {
  const card = document.createElement("article");
  card.className = "gallery-card";
  const url = URL.createObjectURL(blob);
  galleryUrls.push(url);
  const image = document.createElement("img");
  image.src = url;
  image.alt = `Ticket photo for ${job.customer || "job"}`;
  image.addEventListener("click", () => {
    $("#viewer-image").src = url;
    $("#viewer-dialog").showModal();
  });
  const badges = document.createElement("div");
  badges.className = "gallery-badges";
  if (id === job.photoId) badges.append(makeBadge("Used for scanning", "active"));
  if (id === recommended) badges.append(makeBadge("Recommended", "recommended"));
  const quality = document.createElement("p");
  quality.className = "gallery-quality";
  quality.textContent = meta ? `${meta.label} · ${meta.score}/100${meta.notes.length ? ` · ${meta.notes.join(", ")}` : ""}` : "Clarity unavailable";
  const actions = document.createElement("div");
  actions.className = "gallery-actions";
  if (id !== job.photoId) {
    const use = document.createElement("button");
    use.type = "button";
    use.className = "text-button";
    use.textContent = "Use for scanning";
    use.addEventListener("click", () => setScannerPhoto(job.id, id));
    actions.append(use);
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "text-button danger-text";
    remove.textContent = "Delete";
    remove.addEventListener("click", () => deleteExtraPhoto(job.id, id));
    actions.append(remove);
  }
  card.append(image, badges, quality, actions);
  return card;
}

function makeBadge(text, kind) {
  const badge = document.createElement("span");
  badge.className = `gallery-badge ${kind}`;
  badge.textContent = text;
  return badge;
}

async function setScannerPhoto(jobId, photoId) {
  const job = data.jobs.find((item) => item.id === jobId);
  if (!job || !jobPhotoIds(job).includes(photoId)) return;
  const extraPhotoIds = jobPhotoIds(job).filter((id) => id !== photoId);
  const updated = { ...job, photoId, extraPhotoIds, updatedAt: new Date().toISOString() };
  if (!saveData({ ...data, jobs: data.jobs.map((item) => item.id === jobId ? updated : item) })) return;
  render();
  await openGallery(galleryJobId);
  const editorOpen = $("#job-dialog").open && currentEditId === jobId;
  if (editorOpen) {
    const photo = await getPhoto(photoId).catch(() => null);
    if (photo) $("#job-photo").src = URL.createObjectURL(photo);
    updatePhotoHint(updated);
  }
  if (window.confirm("Scanner photo updated. Read the ticket again from this photo now?")) {
    $("#gallery-dialog").close();
    if (!editorOpen) await openJobEditor(jobId);
    await rescanTicket(true);
  }
}

async function deleteExtraPhoto(jobId, photoId) {
  const job = data.jobs.find((item) => item.id === jobId);
  if (!job || photoId === job.photoId) return;
  if (!window.confirm("Delete this photo? The scanner photo for this job is not affected.")) return;
  const photoMeta = { ...data.photoMeta };
  delete photoMeta[photoId];
  const updated = { ...job, extraPhotoIds: jobPhotoIds(job).filter((id) => id !== photoId && id !== job.photoId), updatedAt: new Date().toISOString() };
  if (!saveData({ ...data, photoMeta, jobs: data.jobs.map((item) => item.id === jobId ? updated : item) })) return;
  await deletePhoto(photoId).catch((error) => console.error(error));
  render();
  await openGallery(galleryJobId);
}

async function handlePhotoFile(file) {
  if (!file) return;
  if (!file.type.startsWith("image/")) {
    showToast("Choose an image file.");
    return;
  }
  setStagedPhoto(file);
  if (replacementJobId) await useReplacementPhoto();
  else await useCapturedPhoto();
}

$("#camera-button").addEventListener("click", openCamera);
$("#floating-scan").addEventListener("click", openCamera);
$("#manual-button").addEventListener("click", () => openJobEditor());
$("#take-photo").addEventListener("click", capturePhoto);
$("#use-photo").addEventListener("click", useCapturedPhoto);
$("#retake-photo").addEventListener("click", () => {
  clearStagedPhoto();
  $("#captured-preview").classList.add("hidden");
  $("#take-photo").classList.toggle("hidden", !cameraStream);
  $("#file-picker-label").textContent = cameraStream ? "Take a photo or choose an image" : "Open camera or choose a photo";
  $("#use-photo").classList.add("hidden");
  $("#retake-photo").classList.add("hidden");
  if (cameraStream) $("#camera-video").classList.remove("hidden");
  else $("#camera-placeholder").classList.remove("hidden");
});
$("#photo-file").addEventListener("change", (event) => handlePhotoFile(event.target.files?.[0]));
$("#camera-dialog").addEventListener("close", () => {
  stopCamera();
  $("#use-photo").onclick = useCapturedPhoto;
  if (replacementJobId) {
    const jobId = replacementJobId;
    replacementJobId = null;
    openJobEditor(jobId);
  }
});
$("#job-form").addEventListener("submit", (event) => {
  event.preventDefault();
  saveJob("verified");
});
$("#save-pending").addEventListener("click", () => saveJob("needs-correction"));
$("#close-job-dialog").addEventListener("click", closeJobEditor);
$("#delete-job").addEventListener("click", deleteJob);
$("#replace-photo").addEventListener("click", replacePhoto);
$("#rescan-ticket").addEventListener("click", () => rescanTicket());
$("#open-job-gallery").addEventListener("click", () => {
  const id = currentEditId;
  if (id) openGallery(id).catch((error) => showToast(error.message || "Could not open photos."));
});
$("#open-gallery").addEventListener("click", () => {
  $("#settings-dialog").close();
  openGallery().catch((error) => showToast(error.message || "Could not open the gallery."));
});
$("#close-gallery").addEventListener("click", () => $("#gallery-dialog").close());
$("#gallery-dialog").addEventListener("close", clearGalleryUrls);
$("#close-viewer").addEventListener("click", () => $("#viewer-dialog").close());
$("#field-date").addEventListener("change", () => {
  $("#field-date").setCustomValidity("");
  updateDateAssignment();
  updateDuplicateWarning();
});
$("#field-week").addEventListener("change", updateDateAssignment);
$("#field-customer").addEventListener("input", () => {
  $("#field-customer").setCustomValidity("");
  updateDuplicateWarning();
});
$("#field-price").addEventListener("input", () => {
  $("#field-price").setCustomValidity("");
  updateDuplicateWarning();
});
$("#previous-set").addEventListener("click", () => {
  const index = data.sets.findIndex((set) => set.id === currentSet().id);
  if (index > 0 && saveData({ ...data, selectedSetId: data.sets[index - 1].id })) render();
});
$("#next-set").addEventListener("click", () => {
  const index = data.sets.findIndex((set) => set.id === currentSet().id);
  if (index + 1 < data.sets.length) {
    if (saveData({ ...data, selectedSetId: data.sets[index + 1].id })) render();
    return;
  }
  if (!window.confirm("Create a new blank Full Set?")) return;
  const set = { id: uid(), completed: false };
  if (!saveData({ ...data, sets: [...data.sets, set], selectedSetId: set.id })) return;
  render();
  showToast("New Full Set created.");
});
$("#complete-set").addEventListener("click", () => {
  const selected = currentSet();
  const completed = selected.completed;
  const jobs = currentJobs();
  if (!completed && !jobs.some((job) => job.status === "verified")) {
    showToast("Approve at least one job before completing this Full Set.");
    return;
  }
  if (!completed && jobs.some((job) => job.status !== "verified")) {
    showToast("Review or remove the remaining unverified tickets before completing this Full Set.");
    return;
  }
  const sets = data.sets.map((set) => set.id === selected.id ? { ...set, completed: !completed } : set);
  if (!saveData({ ...data, sets })) return;
  render();
  showToast(completed ? "Full Set reopened." : "Full Set complete.");
});
$("#collapse-days").addEventListener("click", () => {
  const shouldExpand = !$$(".day-summary[aria-expanded='true']").length;
  $$(".day-summary").forEach((button) => {
    button.setAttribute("aria-expanded", String(shouldExpand));
    button.nextElementSibling.hidden = !shouldExpand;
  });
  $("#collapse-days").textContent = shouldExpand ? "Collapse days" : "Expand days";
});
$$(".segmented button").forEach((button) => button.addEventListener("click", () => {
  referenceRate = Number(button.dataset.rate);
  render();
}));
$("#minimal-tab").addEventListener("click", () => setReportMode("minimal"));
$("#detailed-tab").addEventListener("click", () => setReportMode("detailed"));
$("#print-report").addEventListener("click", () => window.print());
$("#export-report").addEventListener("click", exportCsv);
$("#settings-button").addEventListener("click", () => {
  $("#settings-dialog").showModal();
});
$("#close-settings").addEventListener("click", () => $("#settings-dialog").close());
$("#export-backup").addEventListener("click", () => {
  exportBackup().catch((error) => {
    console.error("Could not export a full backup.", error);
    showToast(error.message || "Could not export a backup.");
  });
});
$("#import-backup").addEventListener("click", () => $("#backup-file").click());
$("#backup-file").addEventListener("change", (event) => {
  const input = event.currentTarget;
  importBackup(input.files?.[0])
    .catch((error) => {
      console.error("Could not restore a full backup.", error);
      showToast(error.message || "Could not import that backup.");
    })
    .finally(() => { input.value = ""; });
});
$("#reset-data").addEventListener("click", () => {
  resetAllAppData().catch((error) => {
    console.error("Could not reset all app data.", error);
    showToast(error.message || "Could not reset app data.");
  });
});

if (needsMigration) saveData();
render();

if ("serviceWorker" in navigator && location.protocol !== "file:") {
  let reloadingForUpdate = false;
  navigator.serviceWorker.addEventListener("controllerchange", () => {
    if (reloadingForUpdate) return;
    reloadingForUpdate = true;
    window.location.reload();
  });
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("./sw.js", { updateViaCache: "none" })
      .then((registration) => registration.update().catch((error) => console.warn("Could not check for app updates.", error)))
      .catch((error) => console.error("Offline support could not be enabled.", error));
  });
}
