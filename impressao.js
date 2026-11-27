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
const folhas = element("folhas");
const compactar = element("compactar");
const imprimir = element("imprimir-resumos");
let controller;
let previewUrl;
let selectedTotal;
let selectedLinks = [];

const iso = time => new Date(time).toISOString().slice(0, 10);
const br = value => value.split("-").reverse().join("/");
function fromBR(value) {
  return /^\d{2}\/\d{2}\/\d{4}$/.test(value || "") ? value.split("/").reverse().join("-") : "";
}

const params = new URL(location.href).searchParams;
const sourceTab = params.has("tab") ? Number(params.get("tab")) : null;
const single = params.get("modo") === "nota";
const now = new Date();
const today = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
inicio.value = fromBR(params.get("start")) || iso(today - 29 * day);
fim.value = fromBR(params.get("end")) || iso(today);

function setStatus(message, error = false) {
  estado.textContent = message;
  estado.classList.toggle("erro", error);
}

function clearPreview() {
  imprimir.hidden = folhas.hidden = true;
  folhas.replaceChildren();
  document.body.classList.remove("compact-print");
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
    port.postMessage(url ? {url:url.toString()} : {current:true});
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

function extractNote(html, key) {
  const page = parseMarkup(html);
  const sections = [...page.querySelectorAll(".panel-title")].map(heading => {
    const panel = heading.closest(".panel");
    const fields = [...(panel?.querySelectorAll(".form-group") || [])].flatMap(group => {
      if (group.closest(".panel") !== panel) return [];
      const label = group.querySelector("label")?.textContent.trim();
      const field = group.querySelector(".form-control-static, input:not([type=hidden]), textarea, select");
      const value = (field?.value ?? field?.textContent)?.replace(/\s+/g, " ").trim();
      if (!label || !value || value === "-") return [];
      const unit = group.querySelector(".input-group-addon")?.textContent.trim();
      return [{label, value:unit === "R$" ? unit + " " + value : unit === "%" ? value + "%" : value}];
    });
    return {heading:heading.textContent.trim(), fields};
  }).filter(section => section.fields.length);
  const identification = sections.find(section => section.heading === "Identificação da NFS-e");
  const match = identification?.fields.find(field => field.label === "Chave de acesso")?.value;
  if (match !== key || !sections.some(section => section.heading === "Serviço Prestado")) {
    throw new Error("O portal não retornou os dados completos da nota.");
  }
  return sections;
}

function textElement(tag, text) {
  const node = document.createElement(tag);
  node.textContent = text;
  return node;
}

function createSheet(sections) {
  const sheet = document.createElement("article");
  sheet.className = "folha";
  const body = document.createElement("div");
  body.className = "folha-conteudo";
  body.append(textElement("h2", "Resumo da NFS-e"));
  body.append(textElement("p", "Dados da visualização do Emissor Nacional · resumo para conferência"));
  for (const section of sections) {
    const group = document.createElement("section");
    const grid = document.createElement("dl");
    group.append(textElement("h3", section.heading), grid);
    for (const {label, value} of section.fields) {
      const pair = document.createElement("div");
      if (value.length > 90 || label === "Chave de acesso" || /^Descrição do serviço$/i.test(label)) {
        pair.className = "linha-larga";
      }
      pair.append(textElement("dt", label), textElement("dd", value));
      grid.append(pair);
    }
    body.append(group);
  }
  sheet.append(body);
  return sheet;
}

async function compactPreview(links) {
  clearPreview();
  const signal = begin();
  const sheets = [];
  try {
    progresso.max = links.length;
    progresso.value = 0;
    for (const [index, link] of links.entries()) {
      setStatus("Preparando nota " + (index + 1) + " de " + links.length + "…");
      let data;
      if (link) {
        const {html} = await requestPortal(link, signal);
        const action = parseMarkup(html).querySelector('a[href*="/Notas/Visualizar/Impressao?"]');
        if (!action) throw new Error("A versão para impressão não apareceu no portal.");
        const url = new URL(action.getAttribute("href"), link);
        data = await requestPortal(url, signal);
        data.key = new URL(link).pathname.split("/").at(-1);
      } else {
        data = await requestPortal(null, signal);
      }
      sheets.push(createSheet(extractNote(data.html, data.key)));
      progresso.value = index + 1;
    }
    signal.throwIfAborted();
    folhas.append(...sheets);
    folhas.hidden = false;
    for (const sheet of sheets) {
      const body = sheet.firstElementChild;
      // Reserva espaço para as margens do driver, inclusive em papel Carta.
      const available = sheet.clientHeight * 250 / 296;
      const scale = Math.min(1, available / body.scrollHeight);
      body.style.zoom = String(scale);
    }
    document.body.classList.add("compact-print");
    imprimir.hidden = false;
    setStatus(sheets.length === 1 ? "1 nota · 1 folha A4." : sheets.length + " notas · " + sheets.length + " folhas A4.");
  } catch (error) {
    clearPreview();
    setStatus(signal.aborted ? "Preparação cancelada." : "Nota " + (sheets.length + 1) + " · " + error.message, !signal.aborted);
  } finally {
    finish();
  }
}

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
  for (const control of [inicio, fim, buscar, arquivos, gerar, compactar]) control.disabled = true;
  cancelar.hidden = progresso.hidden = false;
  progresso.removeAttribute("value");
  return controller.signal;
}

function finish() {
  controller = undefined;
  for (const control of [inicio, fim, buscar, arquivos, gerar, compactar]) control.disabled = false;
  cancelar.hidden = progresso.hidden = true;
}

function resetList() {
  selectedTotal = undefined;
  selectedLinks = [];
  element("lista").hidden = true;
  element("paginas").replaceChildren();
}

for (const input of [inicio, fim]) input.addEventListener("change", () => {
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
  const start = inicio.value;
  const end = fim.value;
  if (!start || !end || start > end) {
    setStatus("A data inicial deve ser anterior ou igual à data final.", true);
    return;
  }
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
    element("lista").hidden = false;
    setStatus("");
  } catch (error) {
    setStatus(signal.aborted ? "Consulta cancelada." : error.message, !signal.aborted);
  } finally {
    finish();
  }
});

compactar.addEventListener("click", () => {
  if (!controller && selectedLinks.length) compactPreview(selectedLinks);
});
imprimir.addEventListener("click", () => window.print());

if (single) {
  form.hidden = element("montar").hidden = true;
  element("title").textContent = "Imprimir em 1 folha";
  element("instrucao").textContent = "Confira o resumo A4 antes de imprimir ou salvar em PDF.";
  compactPreview([null]);
}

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
