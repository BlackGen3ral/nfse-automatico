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
const recarregar = element("recarregar");
const acoes = element("acoes");
const previa = element("previa");
const previaVazia = element("previa-vazia");
const resumoPrevia = element("resumo-previa");
const dicaImpressao = element("dica-impressao");
const downloadsNotas = element("downloads-notas");
const proximo = element("proximo");
const reabrir = element("reabrir");
const anterior = element("anterior");
const automatico = element("automatico");
const direto = element("direto");
const pasta = element("pasta");
const arquivosPasta = element("arquivos-pasta");
const estadoPasta = element("estado-pasta");
const completedDownloads = new Map();
const previewFiles = new Map();
let controller;
let previewUrl;
let selectedTotal;
let selectedLinks = [];
let downloadTab;
let currentNote = -1;
let downloadFolder;
let canKeepFolder = typeof window.showDirectoryPicker === "function";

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
const fromSelection = params.get("selection") === "1";
form.hidden = fromSelection;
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
  acoes.hidden = previa.hidden = dicaImpressao.hidden = true;
  previaVazia.hidden = false;
  resumoPrevia.textContent = "";
  resumoPrevia.classList.remove("erro");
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
  const ready = previewFiles.size === selectedLinks.length;
  const fila = element("fila");
  fila.textContent = ready ? "Lote completo" : opened ? "Nota " + (currentNote + 1) + " de " + selectedLinks.length : "";
  if (previewFiles.size) {
    fila.textContent += " · " + previewFiles.size + " de " + selectedLinks.length + " PDFs na prévia";
  }
  if (completedDownloads.size) {
    fila.textContent += " · " + completedDownloads.size + " de " + selectedLinks.length + " PDFs baixados";
  }
  automatico.hidden = completedDownloads.size === selectedLinks.length;
  automatico.textContent = completedDownloads.size ? "Continuar downloads" : "Baixar PDFs em fila";
  direto.textContent = ready ? "Abrir prévia do lote" :
    previewFiles.size ? "Continuar prévia em lote" : "Iniciar prévia em lote";
  const allDownloaded = selectedLinks.length > 0 && completedDownloads.size === selectedLinks.length;
  pasta.hidden = !canKeepFolder && !allDownloaded;
  pasta.textContent = allDownloaded ? "Gerar prévia pela pasta" : "Escolher pasta dos downloads";
  estadoPasta.textContent = allDownloaded ? "Selecione a pasta onde o navegador salvou os PDFs deste lote." :
    downloadFolder ? "Pasta escolhida. A prévia será preparada ao final dos downloads." :
    canKeepFolder ? "Você pode escolher a pasta para abrir a prévia automaticamente ao final." :
    "Ao final da fila, selecione a pasta dos downloads para abrir a prévia.";
  proximo.textContent = opened ? "Abrir próximo DANFSe" : "Abrir primeiro DANFSe";
  proximo.hidden = opened && currentNote === selectedLinks.length - 1;
  reabrir.hidden = !opened;
  anterior.hidden = currentNote < 1;
}

async function openPortalNote(index, signal, type) {
  const url = new URL(selectedLinks[index]);
  setStatus("Abrindo nota " + (index + 1) + " de " + selectedLinks.length + "…");
  const previous = downloadTab === undefined ? null : await chrome.tabs.get(downloadTab).catch(() => null);
  signal.throwIfAborted();
  const inPortal = previous?.url?.startsWith(portal + "/EmissorNacional/Notas/");
  const tab = inPortal ? await chrome.tabs.update(previous.id, {url:url.href, active:true}) :
    await chrome.tabs.create({url:url.href, active:true, windowId:batchTab?.windowId});
  downloadTab = tab.id;
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    signal.throwIfAborted();
    const opened = await chrome.tabs.get(tab.id);
    if (opened.status === "complete" && opened.url === url.href) {
      const response = await chrome.tabs.sendMessage(tab.id, {
        type, path:url.pathname,
      }, {frameId:0}).catch(() => null);
      if (response) {
        currentNote = index;
        renderQueue();
        return {tabId:tab.id, available:response.ok};
      }
    }
    await new Promise(resolve => setTimeout(resolve, 180));
  }
  throw new Error("Confira se a nota abriu no portal e se a sessão continua ativa. Você pode repetir este passo.");
}

async function openPortalDownload(index, signal) {
  return (await openPortalNote(index, signal, "nfse:open-official-download")).available;
}

async function openOfficialDownload(index) {
  if (controller || !selectedLinks[index]) return;
  const signal = begin();
  try {
    const requested = await openPortalDownload(index, signal);
    setStatus(requested ? "Download solicitado no portal. Volte após salvar o PDF." :
      "Abra o botão PDF na nota para iniciar o download e depois volte ao lote.");
  } catch (error) {
    setStatus(signal.aborted ? "Abertura cancelada." : error.message, !signal.aborted);
  } finally {
    finish();
  }
}

function isCurrentDanfse(item, note, startedAt) {
  const startTime = Date.parse(item?.startTime);
  if (!Number.isFinite(startTime) || startTime < startedAt) return false;
  const paths = ["/emissornacional/notas/download/danfse/", "/emissornacional/dps/modalcaptcha/danfse/"];
  return [item.url, item.finalUrl].some(value => {
    try {
      const url = new URL(value);
      return url.origin === portal && paths.some(path => url.pathname.toLowerCase() === path + note.toLowerCase());
    } catch {
      return false;
    }
  });
}

function waitForOfficialPdf(index, signal) {
  signal.throwIfAborted();
  const note = new URL(selectedLinks[index]).pathname.split("/").at(-1);
  const startedAt = Date.now();
  const downloads = chrome.downloads;
  return new Promise((resolve, reject) => {
    let finished = false;
    const settle = (error, file) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      downloads.onChanged.removeListener(changed);
      chrome.tabs.onRemoved.removeListener(closed);
      if (error) reject(error);
      else resolve(file);
    };
    const abort = () => settle(signal.reason);
    const closed = id => {
      if (id === downloadTab) settle(new Error("A aba da nota foi fechada. Reabra a fila para retomar."));
    };
    const changed = async ({id, state}) => {
      if (!["complete", "interrupted"].includes(state?.current)) return;
      try {
        const [item] = await downloads.search({id});
        if (!isCurrentDanfse(item, note, startedAt)) return;
        if (item.state !== "complete" || !/\.pdf$/i.test(item.filename) || item.fileSize === 0) {
          settle(new Error("O PDF desta nota não terminou de baixar. Retome a fila para tentar novamente."));
          return;
        }
        settle(null, {name:item.filename.split(/[\\/]/).at(-1), size:item.fileSize});
      } catch (error) {
        settle(error);
      }
    };
    const timer = setTimeout(() => settle(new Error(
      "O navegador não confirmou o download desta nota. Confira o portal e retome a fila.")), 8 * 60_000);
    signal.addEventListener("abort", abort, {once:true});
    chrome.tabs.onRemoved.addListener(closed);
    downloads.onChanged.addListener(changed);
    openPortalDownload(index, signal).then(requested => {
      if (finished) return;
      setStatus(requested ? "Aguardando o PDF da nota " + (index + 1) + ". Conclua a validação se o portal pedir." :
        "Clique em PDF na nota. A fila continua assim que o download terminar.");
    }).catch(error => settle(error));
  });
}

const batchTab = await chrome.tabs.getCurrent();
const downloadsPermission = {permissions:["downloads"]};

async function loadPortalSelection() {
  const back = element("voltar-lista");
  element("titulo-periodo").textContent = "Notas selecionadas";
  back.hidden = false;
  back.addEventListener("click", async () => {
    try {
      const tab = await chrome.tabs.get(sourceTab);
      if (tab.url?.startsWith(portal + issuedPath)) {
        await chrome.tabs.update(tab.id, {active:true});
        return;
      }
    } catch {}
    await chrome.tabs.create({url:portal + issuedPath});
  });
  const storageKey = "nfsePrintSelection:" + batchTab?.id;
  const stored = await chrome.storage.session.get(storageKey).catch(() => ({}));
  const notes = stored[storageKey];
  if (!Array.isArray(notes) || !notes.length ||
      !notes.every(value => typeof value === "string" && /^[a-z0-9]{1,64}$/i.test(value))) {
    setStatus("A seleção não está mais disponível. Volte ao portal e marque as notas novamente.", true);
    return;
  }
  selectedLinks = [...new Set(notes)].map(note => portal + "/EmissorNacional/Notas/Visualizar/Index/" + note);
  selectedTotal = selectedLinks.length;
  element("quantidade").textContent = selectedTotal === 1 ? "1 nota selecionada." : selectedTotal + " notas selecionadas.";
  element("paginas-portal").hidden = true;
  renderQueue();
  element("lista").hidden = downloadsNotas.hidden = false;
  if (params.get("auto") === "1") {
    const page = new URL(location.href);
    page.searchParams.delete("auto");
    history.replaceState(null, "", page);
    void startPreview();
  }
}

function installPreviewHandler(expectedPage) {
  if (location.href !== expectedPage) return false;
  const $ = window.jQuery;
  if (typeof $?.ajaxPrefilter !== "function") return false;
  const marker = Symbol.for("nfse:danfse-preview");
  if (window[marker]) return true;
  const type = "nfse:danfse-preview";
  const note = location.pathname.split("/").at(-1);
  const path = ("/EmissorNacional/DPS/ModalCaptcha/DANFSe/" + note).toLowerCase();
  const post = (id, state, url) => window.postMessage({type, id, state, url}, location.origin);
  let armed;
  window.addEventListener("message", event => {
    if (event.source !== window || event.origin !== location.origin || event.data?.type !== type) return;
    const {id, state} = event.data;
    if (typeof id !== "string" || !/^[0-9a-f-]{36}$/.test(id)) return;
    if (state === "arm") {
      armed = id;
      post(id, "ready");
    } else if (state === "disarm" && armed === id) {
      armed = undefined;
      $("#modalCaptcha").modal("hide");
    }
  });
  $.ajaxPrefilter(options => {
    if (!armed || !/^post$/i.test(options.type)) return;
    const form = document.querySelector("#modalCaptcha #formModalCaptcha");
    const action = form && URL.parse(form.action, location.href);
    const request = URL.parse(options.url, location.href);
    if (!action || action.origin !== location.origin || request?.href !== action.href ||
        !action.pathname.toLowerCase().startsWith("/emissornacional/dps/modalcaptcha/")) return;
    const id = armed;
    const originalSuccess = options.success;
    // The original form validates the CAPTCHA. Change only how the authorized PDF is opened.
    options.success = function (response, ...args) {
      const value = response?.RedirectUrl;
      const url = response?.Sucesso === true && typeof value === "string" && URL.parse(value, location.href);
      if (!url || url.origin !== location.origin || url.pathname.toLowerCase() !== path ||
          url.search || url.hash || url.username || url.password) {
        return originalSuccess?.call(this, response, ...args);
      }
      if (armed !== id) return;
      armed = undefined;
      $("#modalCaptcha").modal("hide");
      post(id, "authorized", url.href);
    };
  });
  window[marker] = true;
  return true;
}

async function receivePreview(index, signal) {
  const {tabId, available} = await openPortalNote(index, signal, "nfse:preview-ready");
  signal.throwIfAborted();
  if (!available) throw new Error("O botão PDF desta nota não está disponível no portal.");
  const [handler] = await chrome.scripting.executeScript({
    target:{tabId, frameIds:[0]}, world:"MAIN", func:installPreviewHandler, args:[selectedLinks[index]],
  });
  signal.throwIfAborted();
  if (!handler?.result) throw new Error("O portal não abriu o modo de prévia nesta nota. Tente novamente ou use as opções de download.");
  const port = chrome.tabs.connect(tabId, {name:"nfse:danfse-preview", frameId:0});
  return new Promise((resolve, reject) => {
    const closed = () => {
      void chrome.runtime.lastError;
      finishRead(new Error("A aba da nota fechou ou mudou. Continue a prévia para tentar novamente."));
    };
    const abort = () => finishRead(signal.reason);
    const timer = setTimeout(() => finishRead(new Error("A validação da nota demorou. Continue a prévia para tentar novamente.")), 8 * 60_000);
    function finishRead(error, file) {
      signal.removeEventListener("abort", abort);
      clearTimeout(timer);
      port.onDisconnect.removeListener(closed);
      port.disconnect();
      if (error) reject(error);
      else resolve(file);
    }
    port.onDisconnect.addListener(closed);
    signal.addEventListener("abort", abort, {once:true});
    port.onMessage.addListener(message => {
      if (message.error) finishRead(new Error(message.error));
      else if (message.state === "validation") {
        setStatus("Nota " + (index + 1) + " de " + selectedLinks.length + ". Resolva o CAPTCHA e clique em Confirmar no portal.");
      } else if (message.state === "receiving") {
        setStatus("Recebendo o DANFSe oficial da nota " + (index + 1) + "…");
      } else if (typeof message.pdf === "string") {
        try {
          const bytes = Uint8Array.fromBase64(message.pdf);
          if (new TextDecoder().decode(bytes.subarray(0, 5)) !== "%PDF-") throw new Error();
          finishRead(null, new File([bytes], "DANFSe-" + (index + 1) + ".pdf", {type:"application/pdf"}));
        } catch {
          finishRead(new Error("O portal não retornou um PDF válido para esta nota."));
        }
      }
    });
  });
}

async function startPreview() {
  if (controller || !selectedLinks.length) return;
  if (!chrome.scripting?.executeScript) {
    showReloadRecovery("Recarregue a extensão para habilitar a prévia em lote.");
    return;
  }
  const signal = begin();
  cancelar.textContent = "Pausar fila";
  try {
    progresso.max = selectedLinks.length;
    progresso.value = previewFiles.size;
    for (let index = 0; index < selectedLinks.length; index++) {
      if (previewFiles.has(index)) continue;
      previewFiles.set(index, await receivePreview(index, signal));
      progresso.value = previewFiles.size;
      renderQueue();
    }
    if (batchTab?.id !== undefined) await chrome.tabs.update(batchTab.id, {active:true});
    await preparePreview([...previewFiles.values()], signal);
  } catch (error) {
    if (batchTab?.id !== undefined && !signal.aborted) {
      await chrome.tabs.update(batchTab.id, {active:true}).catch(() => {});
    }
    setStatus(signal.aborted ? "Fila pausada. Os PDFs já recebidos seguem na prévia." : error.message, !signal.aborted);
  } finally {
    finish();
  }
}
direto.addEventListener("click", startPreview);

function showReloadRecovery(message = "O navegador ainda carregou uma versão sem a permissão de downloads. Recarregue a extensão e reabra Imprimir notas emitidas pelo portal.") {
  setStatus(message, true);
  recarregar.hidden = false;
}

recarregar.addEventListener("click", () => {
  try {
    chrome.runtime.reload();
  } catch {
    setStatus("Recarregue o NFS-e Automático na lista de extensões do navegador e reabra Imprimir notas emitidas pelo portal.", true);
  }
});

automatico.addEventListener("click", async () => {
  if (controller || !selectedLinks.length) return;
  try {
    const manifest = chrome.runtime.getManifest();
    if (!manifest.optional_permissions?.includes("downloads") && !manifest.permissions?.includes("downloads")) {
      showReloadRecovery();
      return;
    }
  } catch {
    showReloadRecovery();
    return;
  }
  const signal = begin();
  cancelar.textContent = "Pausar fila";
  try {
    let enabled;
    try {
      enabled = await chrome.permissions.request(downloadsPermission);
    } catch (error) {
      if (error.message?.includes("Only permissions specified in the manifest")) {
        showReloadRecovery();
      } else {
        setStatus("O navegador não autorizou o acompanhamento dos downloads. Tente iniciar a fila novamente ou use os botões manuais.", true);
      }
      return;
    }
    if (!enabled) {
      setStatus("Para avançar sozinho, o lote precisa acompanhar os downloads. Você pode seguir pelos botões manuais.", true);
      return;
    }
    clearPreview();
    progresso.max = selectedLinks.length;
    progresso.value = completedDownloads.size;
    for (let index = 0; index < selectedLinks.length; index++) {
      if (completedDownloads.has(index)) continue;
      const downloaded = await waitForOfficialPdf(index, signal);
      completedDownloads.set(index, downloaded);
      progresso.value = completedDownloads.size;
      renderQueue();
    }
    if (batchTab?.id !== undefined) await chrome.tabs.update(batchTab.id, {active:true});
    if (downloadFolder) {
      await preparePreview(await filesFromFolderHandle(), signal);
    } else {
      setStatus("Todos os DANFSe foram baixados. Escolha a pasta dos downloads ou selecione os PDFs para gerar a prévia.");
    }
  } catch (error) {
    setStatus(signal.aborted ? "Fila pausada. Os PDFs baixados seguem no lote." : error.message, !signal.aborted);
  } finally {
    finish();
  }
});

async function filesFromFolder(readFile) {
  const files = [];
  for (let index = 0; index < selectedLinks.length; index++) {
    const record = completedDownloads.get(index);
    try {
      const file = await readFile(record.name);
      if (!file || (record.size > 0 && file.size !== record.size)) throw new Error("Arquivo diferente");
      files.push(file);
    } catch {
      throw new Error("O PDF da nota " + (index + 1) + " não está na pasta escolhida. Confira a pasta ou selecione os PDFs manualmente.");
    }
  }
  return files;
}

function filesFromFolderHandle() {
  return filesFromFolder(async name => (await downloadFolder.getFileHandle(name)).getFile());
}

pasta.addEventListener("click", async () => {
  if (controller) return;
  const allDownloaded = selectedLinks.length > 0 && completedDownloads.size === selectedLinks.length;
  if (!canKeepFolder) {
    if (allDownloaded) arquivosPasta.click();
    return;
  }
  const signal = begin();
  try {
    try {
      downloadFolder = await window.showDirectoryPicker({mode:"read", startIn:"downloads"});
    } catch (error) {
      if (error.name === "AbortError") return;
      canKeepFolder = false;
      downloadFolder = undefined;
      renderQueue();
      setStatus(allDownloaded ? "Clique em Gerar prévia pela pasta para abrir o seletor do navegador." : "");
      return;
    }
    renderQueue();
    if (allDownloaded) await preparePreview(await filesFromFolderHandle(), signal);
  } catch (error) {
    setStatus(signal.aborted ? "Preparação cancelada." : error.message, !signal.aborted);
  } finally {
    finish();
  }
});

arquivosPasta.addEventListener("change", async () => {
  const picked = Array.from(arquivosPasta.files);
  arquivosPasta.value = "";
  if (controller || !picked.length || !selectedLinks.length || completedDownloads.size !== selectedLinks.length) return;
  const rootFiles = new Map();
  for (const file of picked) {
    if (file.webkitRelativePath.split("/").length === 2) rootFiles.set(file.name, file);
  }
  const signal = begin();
  try {
    await preparePreview(await filesFromFolder(name => rootFiles.get(name)), signal);
  } catch (error) {
    setStatus(signal.aborted ? "Preparação cancelada." : error.message, !signal.aborted);
  } finally {
    finish();
  }
});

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
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
    const hash = Array.from(digest, byte => byte.toString(16).padStart(2, "0")).join("");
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
  for (const control of [...dateControls, buscar, arquivos, gerar, proximo, reabrir, anterior, direto, automatico, pasta]) {
    control.disabled = true;
  }
  cancelar.hidden = progresso.hidden = false;
  progresso.removeAttribute("value");
  return controller.signal;
}

function finish() {
  controller = undefined;
  for (const control of [...dateControls, buscar, arquivos, gerar, proximo, reabrir, anterior, direto, automatico, pasta]) {
    control.disabled = false;
  }
  cancelar.hidden = progresso.hidden = true;
  cancelar.textContent = "Cancelar";
}

function resetList() {
  selectedTotal = undefined;
  selectedLinks = [];
  completedDownloads.clear();
  previewFiles.clear();
  currentNote = -1;
  recarregar.hidden = true;
  element("lista").hidden = downloadsNotas.hidden = true;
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
  const count = arquivos.files.length;
  element("arquivos-selecionados").textContent = count ?
    count + (count === 1 ? " PDF selecionado" : " PDFs selecionados") : "Nenhum arquivo selecionado";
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
    element("lista").hidden = downloadsNotas.hidden = false;
    setStatus("");
  } catch (error) {
    setStatus(signal.aborted ? "Consulta cancelada." : error.message, !signal.aborted);
  } finally {
    finish();
  }
});

async function preparePreview(files, signal) {
  clearPreview();
  if (!globalThis.PDFLib) {
    throw new Error("A biblioteca de PDF não foi carregada. Atualize a extensão e reabra esta tela.");
  }
  const {bytes, pages, multipage} = await assemble(files, signal);
  signal.throwIfAborted();
  previewUrl = URL.createObjectURL(new Blob([bytes], {type:"application/pdf"}));
  previa.src = previewUrl;
  element("abrir").href = previewUrl;
  const download = element("baixar");
  download.href = previewUrl;
  download.download = "DANFSe-lote.pdf";
  previa.hidden = acoes.hidden = dicaImpressao.hidden = false;
  previaVazia.hidden = true;
  const mismatch = selectedTotal !== undefined && selectedTotal !== files.length;
  setStatus("");
  resumoPrevia.textContent = files.length + (files.length === 1 ? " PDF" : " PDFs") +
    " · " + pages + (pages === 1 ? " página." : " páginas.") +
    (multipage ? " Os DANFSe com páginas adicionais foram mantidos completos." : "") +
    (mismatch ? " O portal listou " + selectedTotal + " notas no período. Confira os PDFs escolhidos." : "");
  resumoPrevia.classList.toggle("erro", mismatch);
  element("titulo-previa").focus({preventScroll:true});
  element("cartao-previa").scrollIntoView({block:"start"});
}

element("montar").addEventListener("submit", async event => {
  event.preventDefault();
  if (controller || !arquivos.files.length) return;
  const files = [...arquivos.files];
  const signal = begin();
  try {
    await preparePreview(files, signal);
  } catch (error) {
    setStatus(signal.aborted ? "Preparação cancelada." : error.name === "TimeoutError" ?
      "O portal demorou para responder. Tente novamente." : error.message, !signal.aborted);
  } finally {
    finish();
  }
});

if (fromSelection) void loadPortalSelection();
