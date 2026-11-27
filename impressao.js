const portal = "https://www.nfse.gov.br";
const issuedPath = "/EmissorNacional/Notas/Emitidas";
const viewPath = /^\/EmissorNacional\/Notas\/Visualizar\/Index\/[a-z0-9]+$/i;
const day = 86_400_000;

const element = id => document.getElementById(id);
const form = element("periodo");
const inicio = element("inicio");
const fim = element("fim");
const buscar = element("buscar");
const gerar = element("gerar");
const arquivos = element("arquivos");
const cancelar = element("cancelar");
const progresso = element("progresso");
const estado = element("estado");
const acoes = element("acoes");
const previa = element("previa");
const proximo = element("proximo");
const reabrir = element("reabrir");
const anterior = element("anterior");
let controller;
let previewUrl;
let selectedTotal;
let selectedLinks = [];
let downloadTab;
let currentNote = -1;

const iso = time => new Date(time).toISOString().slice(0, 10);
const br = value => value.split("-").reverse().join("/");
function fromBR(value) {
  const match = /^(\d{2})(\/?)(\d{2})\2(\d{4})$/.exec(value?.trim() || "");
  if (!match || match[4] === "0000") return "";
  const date = match[4] + "-" + match[3] + "-" + match[1];
  const time = Date.parse(date);
  return Number.isFinite(time) && iso(time) === date ? date : "";
}

const params = new URL(location.href).searchParams;
const sourceTab = params.has("tab") ? Number(params.get("tab")) : null;
const now = new Date();
const today = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
const todayISO = iso(today);
inicio.value = br(fromBR(params.get("start")) || iso(today - 29 * day));
fim.value = br(fromBR(params.get("end")) || todayISO);
const dateControls = [inicio, fim];
for (const input of [inicio, fim]) {
  const picker = element("calendario-" + input.id);
  const open = element("abrir-" + input.id);
  picker.max = todayISO;
  open.addEventListener("click", () => {
    picker.value = fromBR(input.value);
    picker.showPicker();
  });
  picker.addEventListener("change", () => {
    input.value = br(picker.value);
    input.dispatchEvent(new Event("change"));
  });
  dateControls.push(picker, open);
}

function setStatus(message, error = false) {
  estado.textContent = message;
  estado.classList.toggle("erro", error);
}

function clearPreview() {
  acoes.hidden = true;
  previa.hidden = true;
  previa.removeAttribute("src");
  element("abrir").removeAttribute("href");
  element("baixar").removeAttribute("href");
  if (previewUrl) URL.revokeObjectURL(previewUrl);
  previewUrl = undefined;
}

function requestPortal(url, signal) {
  signal.throwIfAborted();
  if (!Number.isInteger(sourceTab)) throw new Error("Abra esta tela pelo botão de impressão da extensão no portal.");
  return new Promise((resolve, reject) => {
    const port = chrome.tabs.connect(sourceTab, {name:"nfse:issued-print", frameId:0});
    const abort = () => {
      port.disconnect();
      reject(signal.reason);
    };
    signal.addEventListener("abort", abort, {once:true});
    port.onDisconnect.addListener(() => {
      signal.removeEventListener("abort", abort);
      void chrome.runtime.lastError;
      reject(new Error("Mantenha aberta a aba original do portal. Se ela mudou, reabra a prévia."));
    });
    port.onMessage.addListener(response => {
      signal.removeEventListener("abort", abort);
      port.disconnect();
      if (response.error) reject(new Error(response.error));
      else resolve(response);
    });
    port.postMessage({url:url.toString()});
  });
}

function parseMarkup(html) {
  const template = document.createElement("template");
  template.innerHTML = html;
  return template.content;
}

function parseList(html, url, start, end) {
  const page = parseMarkup(html);
  const lower = page.querySelector("#datainicio")?.value;
  const upper = page.querySelector("#datafim")?.value;
  if (lower !== br(start) || upper !== br(end)) {
    throw new Error("O portal não confirmou o filtro solicitado. Confira a sessão em Notas emitidas.");
  }
  const table = [...page.querySelectorAll("table")].find(item =>
    [...item.querySelectorAll("th")].some(cell => cell.textContent.includes("Emitida para")));
  const links = [];
  for (const row of table?.querySelectorAll("tbody tr") || []) {
    const date = fromBR(row.cells[0]?.textContent.trim());
    if (!date && row.cells.length <= 1) continue;
    if (!date || date < start || date > end) {
      throw new Error("A lista do portal contém uma data fora do filtro solicitado.");
    }
    const documents = new Set([...row.querySelectorAll("a[href]")].flatMap(link => {
      const documentUrl = new URL(link.getAttribute("href"), url);
      return documentUrl.origin === portal && viewPath.test(documentUrl.pathname) &&
        !documentUrl.search && !documentUrl.hash ? [documentUrl.href] : [];
    }));
    if (documents.size !== 1) {
      throw new Error("O portal não apresentou o link Visualizar para uma das notas.");
    }
    links.push(...documents);
  }
  const text = page.textContent;
  const matchedTotal = text.match(/Total\s+de\s+([\d.]+)\s+registros?/i);
  const total = matchedTotal ? Number(matchedTotal[1].replace(/\./g, "")) :
    /nenhum(?:a)?\s+(?:registro|nota)|não\s+foram\s+encontrad[oa]s/i.test(text) ? 0 : null;
  if (total === null || (total > 0 && !links.length)) {
    throw new Error("Não foi possível confirmar a quantidade de notas na lista do portal.");
  }
  const current = Number(url.searchParams.get("pg") || 1);
  const next = [...page.querySelectorAll("a[href*='pg=']")].map(link => new URL(link.getAttribute("href"), url))
    .find(link => link.origin === portal && link.pathname.toLowerCase() === issuedPath.toLowerCase() &&
      link.searchParams.get("pg") === String(current + 1) &&
      link.searchParams.get("datainicio") === lower && link.searchParams.get("datafim") === upper &&
      !link.searchParams.get("busca"));
  return {links, next, total};
}

async function collectLinks(start, end, signal) {
  const result = new Set();
  const pages = [];
  const first = Date.parse(start);
  const last = Date.parse(end);
  // Começa pelo trecho mais recente e mantém a ordem da listagem oficial.
  for (let high = last; high >= first; high -= 30 * day) {
    const windowStart = iso(Math.max(first, high - 29 * day));
    const windowEnd = iso(high);
    let url = new URL(issuedPath, portal);
    url.search = new URLSearchParams({busca: "", datainicio: br(windowStart), datafim: br(windowEnd)});
    const windowLinks = new Set();
    let total;
    do {
      setStatus("Consultando " + br(windowStart) + " a " + br(windowEnd) +
        " · página " + (url.searchParams.get("pg") || "1") + "…");
      const {html} = await requestPortal(url, signal);
      const page = parseList(html, url, windowStart, windowEnd);
      const previous = windowLinks.size;
      for (const link of page.links) windowLinks.add(link);
      if (page.links.length) pages.push({url:url.href, count:page.links.length, start:windowStart, end:windowEnd});
      total ??= page.total;
      if (page.total !== total || windowLinks.size > total ||
          (previous === windowLinks.size && total > 0) ||
          (windowLinks.size < total && !page.next)) {
        throw new Error("A lista mudou durante a consulta ou a paginação está incompleta. Gere o lote novamente.");
      }
      url = windowLinks.size < total ? page.next : null;
    } while (url);
    for (const link of windowLinks) result.add(link);
  }
  return {links: [...result], total: result.size, pages};
}

function renderQueue() {
  const opened = currentNote >= 0;
  element("fila").textContent = opened ? "Nota " + (currentNote + 1) + " de " + selectedLinks.length :
    "Abra o primeiro download para iniciar o lote.";
  proximo.textContent = opened ? "Abrir próximo DANFSe" : "Abrir primeiro DANFSe";
  proximo.hidden = opened && currentNote === selectedLinks.length - 1;
  reabrir.hidden = !opened;
  anterior.hidden = currentNote < 1;
}

async function openOfficialDownload(index) {
  if (controller || !selectedLinks[index]) return;
  const url = new URL(selectedLinks[index]);
  const signal = begin();
  setStatus("Abrindo nota " + (index + 1) + " de " + selectedLinks.length + "…");
  try {
    const previous = downloadTab === undefined ? null : await chrome.tabs.get(downloadTab).catch(() => null);
    const inPortal = previous?.url?.startsWith(portal + "/EmissorNacional/Notas/");
    const tab = inPortal ? await chrome.tabs.update(previous.id, {url:url.href, active:true}) :
      await chrome.tabs.create({url:url.href, active:true});
    downloadTab = tab.id;
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      signal.throwIfAborted();
      const opened = await chrome.tabs.get(tab.id);
      if (opened.status === "complete" && opened.url === url.href) {
        const response = await chrome.tabs.sendMessage(tab.id, {
          type:"nfse:open-official-download", path:url.pathname,
        }, {frameId:0}).catch(() => null);
        if (response) {
          currentNote = index;
          renderQueue();
          setStatus(response.ok ? "Download solicitado no portal. Volte após salvar o PDF." :
            "Abra o botão PDF na nota para iniciar o download e depois volte ao lote.");
          return;
        }
      }
      await new Promise(resolve => setTimeout(resolve, 180));
    }
    throw new Error("Confira se a nota abriu no portal e se a sessão continua ativa. Você pode repetir este passo.");
  } catch (error) {
    setStatus(signal.aborted ? "Abertura cancelada." : error.message, !signal.aborted);
  } finally {
    finish();
  }
}

proximo.addEventListener("click", () => openOfficialDownload(currentNote + 1));
reabrir.addEventListener("click", () => openOfficialDownload(currentNote));
anterior.addEventListener("click", () => openOfficialDownload(currentNote - 1));

async function assemble(files, signal) {
  const pdf = await PDFLib.PDFDocument.create();
  pdf.setTitle("DANFSe · Notas emitidas");
  let multipage = 0;
  const hashes = new Set();
  progresso.max = files.length;
  progresso.value = 0;
  for (const [index, file] of files.entries()) {
    setStatus("Preparando arquivo " + (index + 1) + " de " + files.length + "…");
    const bytes = new Uint8Array(await file.arrayBuffer());
    signal.throwIfAborted();
    if (new TextDecoder().decode(bytes.subarray(0, 5)) !== "%PDF-") {
      throw new Error("O arquivo " + file.name + " não é um PDF válido.");
    }
    const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)).toHex();
    if (hashes.has(hash)) throw new Error("Você selecionou cópias do mesmo PDF. Confira " + file.name + ".");
    hashes.add(hash);
    try {
      const original = await PDFLib.PDFDocument.load(bytes, {updateMetadata:false});
      const indexes = original.getPageIndices();
      if (!indexes.length) throw new Error("PDF vazio");
      if (indexes.length > 1) multipage++;
      for (const page of await pdf.copyPages(original, indexes)) pdf.addPage(page);
    } catch {
      throw new Error("Não foi possível abrir o PDF " + file.name + ".");
    }
    progresso.value = index + 1;
  }
  signal.throwIfAborted();
  return {bytes: await pdf.save(), pages: pdf.getPageCount(), multipage};
}

function begin() {
  controller = new AbortController();
  for (const control of [...dateControls, buscar, arquivos, gerar, proximo, reabrir, anterior]) control.disabled = true;
  cancelar.hidden = progresso.hidden = false;
  progresso.removeAttribute("value");
  return controller.signal;
}

function finish() {
  controller = undefined;
  for (const control of [...dateControls, buscar, arquivos, gerar, proximo, reabrir, anterior]) control.disabled = false;
  cancelar.hidden = progresso.hidden = true;
}

function resetList() {
  selectedTotal = undefined;
  selectedLinks = [];
  currentNote = -1;
  element("lista").hidden = true;
  element("paginas").replaceChildren();
}

for (const input of [inicio, fim]) input.addEventListener("change", () => {
  const date = fromBR(input.value);
  if (date) input.value = br(date);
  resetList();
  clearPreview();
  setStatus("");
});
arquivos.addEventListener("change", () => {
  clearPreview();
  setStatus("");
});
cancelar.addEventListener("click", () => controller?.abort());
form.addEventListener("submit", async event => {
  event.preventDefault();
  if (controller) return;
  const start = fromBR(inicio.value);
  const end = fromBR(fim.value);
  if (!start || !end) {
    setStatus("Informe datas válidas no formato DD/MM/AAAA.", true);
    (!start ? inicio : fim).focus();
    return;
  }
  if (start > end) {
    setStatus("A data inicial deve ser anterior ou igual à data final.", true);
    return;
  }
  if (end > todayISO) {
    setStatus("A data final deve ser hoje ou uma data anterior.", true);
    fim.focus();
    return;
  }
  inicio.value = br(start);
  fim.value = br(end);
  clearPreview();
  resetList();
  const signal = begin();
  try {
    const {total, pages, links} = await collectLinks(start, end, signal);
    selectedTotal = total;
    selectedLinks = links;
    if (!total) {
      setStatus("Nenhuma nota emitida no período selecionado.");
      return;
    }
    element("quantidade").textContent = total + (total === 1 ? " nota encontrada." : " notas encontradas.");
    for (const page of pages) {
      const item = document.createElement("li");
      const link = document.createElement("a");
      link.href = page.url;
      link.target = "_blank";
      link.rel = "noopener";
      link.textContent = br(page.start) + " a " + br(page.end) + " · página " +
        (new URL(page.url).searchParams.get("pg") || "1") + " (" + page.count + ")";
      item.append(link);
      element("paginas").append(item);
    }
    renderQueue();
    element("lista").hidden = false;
    setStatus("");
  } catch (error) {
    setStatus(signal.aborted ? "Consulta cancelada." : error.message, !signal.aborted);
  } finally {
    finish();
  }
});

element("montar").addEventListener("submit", async event => {
  event.preventDefault();
  if (controller || !arquivos.files.length) return;
  clearPreview();
  if (!globalThis.PDFLib) {
    setStatus("A biblioteca de PDF não foi carregada. Atualize a extensão e reabra esta tela.", true);
    return;
  }
  const files = [...arquivos.files];
  const signal = begin();
  try {
    const {bytes, pages, multipage} = await assemble(files, signal);
    signal.throwIfAborted();
    previewUrl = URL.createObjectURL(new Blob([bytes], {type:"application/pdf"}));
    previa.src = previewUrl;
    element("abrir").href = previewUrl;
    const download = element("baixar");
    download.href = previewUrl;
    download.download = "DANFSe-lote.pdf";
    previa.hidden = acoes.hidden = false;
    const mismatch = selectedTotal !== undefined && selectedTotal !== files.length;
    setStatus(files.length + (files.length === 1 ? " PDF selecionado" : " PDFs selecionados") +
      " · " + pages + (pages === 1 ? " página." : " páginas.") +
      (multipage ? " Os DANFSe com páginas adicionais foram mantidos completos." : "") +
      (mismatch ? " O portal listou " + selectedTotal + " notas no período. Confira os PDFs escolhidos." : ""), mismatch);
  } catch (error) {
    setStatus(signal.aborted ? "Preparação cancelada." : error.name === "TimeoutError" ?
      "O portal demorou para responder. Tente novamente." : error.message, !signal.aborted);
  } finally {
    finish();
  }
});
