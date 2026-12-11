/* Dashboard de Cotações - Kaiani */
"use strict";

const CORES = ["#0e5c8f","#e07b39","#1a9d63","#8e5cc7","#c9a227","#b3402f",
               "#127bbf","#2aa2a2","#d4568b","#7fa63b","#5a6b8c","#a0522d"];
const MESES = ["jan","fev","mar","abr","mai","jun","jul","ago","set","out","nov","dez"];
const MAX_MESES = 24;
const MAX_SERIES = 6;
const MAX_ITENS_CUSTO = 5;
const MAX_FORN = 14;

/* paleta fixa da composição de preço (gráfico empilhado) */
const COR_COMP = { lme: "#0e5c8f", premio: "#8e5cc7", conversion: "#e07b39" };
const TAB_HOMOLOG = "__homolog__";

/* indicadores de mercado (comparativo mensal + card de preço atual) */
const INDICADORES = [
  { chave: "Dólar", slug: "dolar", rot: "Dólar · R$/US$", nome: "Dólar", cor: "#1a9d63", dec: 4, unid: "R$/US$" },
  { chave: "MidWest", slug: "midwest", rot: "MidWest · US$/t", nome: "MidWest", cor: "#8e5cc7", dec: 0, unid: "US$/t" },
  { chave: "LME", slug: "lme", rot: "LME · US$/t", nome: "LME", cor: "#0e5c8f", dec: 0, unid: "US$/t" },
  { chave: "Rotterdam", slug: "rotterdam", rot: "Rotterdam · US$/t", nome: "Rotterdam", cor: "#c9a227", dec: 0, unid: "US$/t" },
  { chave: "SMM", slug: "smm", rot: "SMM · US$/t", nome: "SMM", cor: "#e07b39", dec: 0, unid: "US$/t" },
];

let DADOS = { tipos: [], registros: [], resumo: {} };
let EXTERNOS = {};
let HOMOLOGADOS = { grupos: [] };
let DOLAR = {};
let DOLAR_HIST = [];

const estado = {
  tipo: "Chapas",
  fornecedores: new Set(),
  endUses: new Set(),
  ligas: new Set(),
  espessuras: new Set(),
  de: null,
  ate: null,
  unidade: "usd",
  itemFoco: null,
};

const charts = {};
const $ = (id) => document.getElementById(id);

/* ---------------- carregamento da biblioteca de gráficos ---------------- */
/* A copia local (web/chart.umd.min.js) e a fonte principal; se ela nao estiver
   acessivel, tenta os CDNs conhecidos antes de desistir. Assim o painel nunca
   fica "em branco" por causa da biblioteca. */
const CDNS_CHART = [
  "https://cdn.jsdelivr.net/npm/chart.js@4.4.3/dist/chart.umd.min.js",
  "https://unpkg.com/chart.js@4.4.3/dist/chart.umd.min.js",
];

function carregaScript(src) {
  return new Promise((ok, falha) => {
    const s = document.createElement("script");
    s.src = src;
    s.async = true;
    s.onload = () => ok(true);
    s.onerror = () => falha(new Error("falha ao carregar " + src));
    document.head.appendChild(s);
  });
}

async function garanteChart() {
  if (typeof Chart !== "undefined") return true;
  for (const url of CDNS_CHART) {
    try { await carregaScript(url); } catch (e) { /* tenta o proximo */ }
    if (typeof Chart !== "undefined") return true;
  }
  return typeof Chart !== "undefined";
}

/* ---------------- avisos e falhas visiveis ---------------- */
/* Qualquer falha de execucao no painel aparece na faixa de aviso, em vez de
   deixar os graficos silenciosamente vazios. */
function aviso(msg) {
  const el = $("aviso-chart");
  if (!el) return;
  el.style.display = "block";
  el.textContent = msg;
}
function semAviso() {
  const el = $("aviso-chart");
  if (el) el.style.display = "none";
}
function seguro(nome, fn) {
  try { fn(); }
  catch (e) {
    console.error("[Kaiani] falha em " + nome + ":", e);
    aviso("Falha ao montar \"" + nome + "\": " + ((e && e.message) || e) + ".");
  }
}

/* mensagem sobre a area do grafico quando nao ha dados (evita canvas vazio) */
function vazio(key, canvasId, msg) {
  const el = $(canvasId);
  if (key && charts[key]) { charts[key].destroy(); charts[key] = null; }
  if (!el) return;
  const wrap = el.parentNode;
  if (!wrap) return;
  let d = wrap.querySelector(".chart-vazio");
  if (!msg) { if (d) d.remove(); return; }
  if (!d) { d = document.createElement("div"); d.className = "chart-vazio"; wrap.appendChild(d); }
  d.textContent = msg;
}

/* ---------------- utilitários ---------------- */
const fmt = (v, d = 2) => (v === null || v === undefined || isNaN(v))
  ? "–" : Number(v).toLocaleString("pt-BR", { minimumFractionDigits: d, maximumFractionDigits: d });
const avg = (a) => (a && a.length ? a.reduce((x, y) => x + y, 0) / a.length : null);
const dtBR = (s) => (s ? s.split("-").reverse().join("/") : "–");
const rotuloMes = (ym) => { const [y, m] = ym.split("-"); return MESES[+m - 1] + "/" + y.slice(2); };
const mesDe = (iso) => iso.slice(0, 7);

/* soma n meses a um 'YYYY-MM' */
function somaMes(ym, n) {
  let y = +ym.slice(0, 4), m = (+ym.slice(5, 7) - 1) + n;
  y += Math.floor(m / 12);
  m = ((m % 12) + 12) % 12;
  return y + "-" + String(m + 1).padStart(2, "0");
}

function esc(s) {
  return String(s === null || s === undefined ? "" : s)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/* normaliza texto para comparacao de filtros (caixa/acentos) */
const normF = (s) => String(s === null || s === undefined ? "" : s)
  .trim().toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");

/* verdadeiro se o conjunto esta vazio ou contem o valor (comparacao normalizada) */
function inclui(set, valor) {
  if (!set.size) return true;
  const n = normF(valor);
  for (const s of set) if (normF(s) === n) return true;
  return false;
}

function registrosFiltrados() {
  return DADOS.registros.filter(r => {
    if (r.tipo !== estado.tipo) return false;
    if (!inclui(estado.fornecedores, r.fornecedor)) return false;
    if (!inclui(estado.endUses, r.end_use)) return false;
    if (!inclui(estado.ligas, r.liga)) return false;
    if (!inclui(estado.espessuras, r.espessura)) return false;
    if (estado.de && r.data < estado.de) return false;
    if (estado.ate && r.data > estado.ate) return false;
    return true;
  });
}
const valorPreco = (r) => (estado.unidade === "usd" ? r.preco_usd_kg : r.preco_brl_kg);
const unidadeLabel = () => (estado.unidade === "usd" ? "US$/kg" : "R$/kg");

/* média por mês: Map('YYYY-MM' -> média) */
function mediaPorMes(regs, campoFn) {
  const acc = new Map();
  for (const r of regs) {
    const v = campoFn(r);
    if (v === null || v === undefined || isNaN(v)) continue;
    const k = mesDe(r.data);
    if (!acc.has(k)) acc.set(k, []);
    acc.get(k).push(v);
  }
  const out = new Map();
  for (const [k, a] of acc) out.set(k, avg(a));
  return out;
}

/* regressão linear sobre índices (x = 0..n-1) */
function regressaoIndices(vals) {
  const n = vals.length;
  if (n < 2) return null;
  let sx = 0, sy = 0, sxy = 0, sxx = 0;
  for (let i = 0; i < n; i++) { sx += i; sy += vals[i]; sxy += i * vals[i]; sxx += i * i; }
  const den = n * sxx - sx * sx;
  if (den === 0) return null;
  const slope = (n * sxy - sx * sy) / den;
  const b = (sy - slope * sx) / n;
  const totalPct = b ? ((b + slope * (n - 1) - b) / b) * 100 : 0;
  return { slope, b, totalPct, n, yIni: b, yFim: b + slope * (n - 1) };
}

/* seta/tendência textual */
function seta(pct) { return pct >= 0 ? "▲ " : "▼ "; }
function cls(pct) { return pct >= 0 ? "up" : "down"; }

/* ---------------- componente multiselect ---------------- */
function MultiSelect(hostId, cfg) {
  const host = $(hostId);
  host.innerHTML =
    '<div class="ms">' +
      '<button type="button" class="ms-btn"><span class="ms-txt vazio"></span><span class="caret">▾</span></button>' +
      '<div class="ms-panel"><input class="ms-busca" placeholder="Buscar..."><div class="ms-lista"></div></div>' +
    "</div>";
  const btn = host.querySelector(".ms-btn");
  const txt = host.querySelector(".ms-txt");
  const panel = host.querySelector(".ms-panel");
  const busca = host.querySelector(".ms-busca");
  const lista = host.querySelector(".ms-lista");
  let aberto = false;

  function atualizaTexto() {
    const sel = cfg.sel();
    const vazio = sel.size === 0;
    txt.classList.toggle("vazio", vazio);
    txt.textContent = vazio ? cfg.rotulo : (sel.size === 1 ? [...sel][0] : sel.size + " selecionados");
    txt.title = vazio ? "" : [...sel].join(", ");
  }
  function renderLista(filtro) {
    const f = (filtro || "").toLowerCase();
    const sel = cfg.sel();
    const opcoes = cfg.opcoes().filter(o => o.toLowerCase().includes(f));
    let html = '<label class="ms-opt todos"><input type="checkbox"' + (sel.size === 0 ? " checked" : "") +
      ' data-todos="1">Todos</label>';
    html += opcoes.map(o =>
      '<label class="ms-opt"><input type="checkbox"' + (sel.has(o) ? " checked" : "") +
      ' data-v="' + esc(o) + '">' + esc(o) + "</label>").join("");
    if (!opcoes.length) html += '<div class="ms-vazio">Nada encontrado</div>';
    lista.innerHTML = html;
    lista.querySelectorAll("input[data-todos]").forEach(cb => {
      cb.onchange = () => { cfg.sel().clear(); cfg.onChange(); };
    });
    lista.querySelectorAll("input[data-v]").forEach(cb => {
      cb.onchange = () => {
        const v = cb.getAttribute("data-v");
        const s = cfg.sel();
        s.has(v) ? s.delete(v) : s.add(v);
        cfg.onChange();
        atualizaTexto();
      };
    });
  }
  function abrir(v) {
    aberto = v;
    if (v) msTodos.forEach(o => { if (o !== api) o.fechar(); });
    panel.classList.toggle("aberto", v);
    btn.classList.toggle("aberto", v);
    if (v) { busca.value = ""; renderLista(""); }
  }
  btn.onclick = (e) => { e.stopPropagation(); abrir(!aberto); };
  panel.onclick = (e) => e.stopPropagation();
  busca.oninput = () => renderLista(busca.value);
  document.addEventListener("click", () => abrir(false));

  const api = { refresh: atualizaTexto, fechar: () => abrir(false) };
  msTodos.push(api);
  return api;
}

const msTodos = [];

let msForn = null, msEndUse = null, msLiga = null, msEsp = null;

function refrescaMS() {
  [msForn, msEndUse, msLiga, msEsp].forEach(m => { if (m) m.refresh(); });
}

/* ---------------- dólar em tempo real ---------------- */
async function atualizaDolar() {
  try { DOLAR = await (await fetch("/api/dolar")).json(); }
  catch (e) { DOLAR = { erro: "sem conexão" }; }
  const v = DOLAR.bid ?? DOLAR.ask;
  $("dolar-valor").textContent = v ? fmt(v, 4) : "–";
  const varEl = $("dolar-var");
  if (DOLAR.pct !== null && DOLAR.pct !== undefined) {
    const up = DOLAR.pct >= 0;
    varEl.textContent = (up ? "▲ " : "▼ ") + fmt(Math.abs(DOLAR.pct), 2) + "%";
    varEl.className = "dolar-var " + (up ? "up" : "down");
  } else varEl.textContent = "";
  const meta = [];
  if (DOLAR.fonte) meta.push(DOLAR.fonte);
  if (DOLAR.hora) meta.push(DOLAR.hora);
  $("dolar-meta").textContent = DOLAR.erro ? "falha na consulta" : meta.join(" · ");
}

/* histórico diário do dólar (AwesomeAPI) para o comparativo mensal */
async function carregaDolarHist() {
  try {
    const r = await (await fetch("/api/dolar/historico?dias=400")).json();
    DOLAR_HIST = (r && r.serie) ? r.serie : [];
  } catch (e) { DOLAR_HIST = []; }
  if (estado.tipo !== TAB_HOMOLOG) { renderMercadoCards(); renderMiniMercado(); }
}

/* ---------------- abas e filtros ---------------- */
function mostraView() {
  const ehHomolog = estado.tipo === TAB_HOMOLOG;
  $("view-tipo").style.display = ehHomolog ? "none" : "";
  $("view-homolog").style.display = ehHomolog ? "" : "none";
  const f = document.querySelector(".filtros");
  if (f) f.style.display = ehHomolog ? "none" : "";
}

function renderTabs() {
  const box = $("tabs");
  box.innerHTML = "";
  DADOS.tipos.forEach(t => {
    const b = document.createElement("button");
    const n = (DADOS.resumo[t] || {}).n_registros || 0;
    b.innerHTML = t + '<span class="n">' + n + "</span>";
    if (t === estado.tipo) b.classList.add("ativo");
    b.onclick = () => {
      estado.tipo = t;
      estado.fornecedores.clear(); estado.endUses.clear();
      estado.ligas.clear(); estado.espessuras.clear(); estado.itemFoco = null;
      renderTabs(); refrescaMS(); renderTudo();
    };
    box.appendChild(b);
  });
  // aba especial: fornecedores homologados
  const bh = document.createElement("button");
  bh.className = "tab-homolog";
  const nForn = (HOMOLOGADOS.grupos || []).reduce((a, g) => a + g.fornecedores.length, 0);
  bh.innerHTML = "Fornecedores Homologados" + '<span class="n">' + (nForn || "") + "</span>";
  if (estado.tipo === TAB_HOMOLOG) bh.classList.add("ativo");
  bh.onclick = () => { estado.tipo = TAB_HOMOLOG; renderTabs(); mostraView(); renderTudo(); };
  box.appendChild(bh);
}

/* ---------------- séries de mercado ---------------- */
function ultimoPorItem(regs) {
  const m = new Map();
  for (const r of regs) {
    const k = r.item_label + "||" + r.fornecedor;
    const cur = m.get(k);
    if (!cur || r.data > cur.data) m.set(k, r);
  }
  return Array.from(m.values());
}
function condicaoAtual(regs) {
  const c = regs.filter(r => r.cond_pgto).sort((a, b) => (a.data < b.data ? 1 : -1));
  return c.length ? { cond: c[0].cond_pgto, fornecedor: c[0].fornecedor, data: c[0].data } : null;
}

/* pontos {data, valor} de um indicador (planilha externa ou derivado do BD) */
function resumoSerieExterna(chave) {
  if (EXTERNOS[chave] && EXTERNOS[chave].serie.length) {
    return EXTERNOS[chave].serie.slice().sort((a, b) => (a.data < b.data ? -1 : 1));
  }
  const campo = { LME: "lme_usd_t", MidWest: "midwest_usd_t", Rotterdam: "rotterdam_usd_t" }[chave];
  if (!campo) return [];
  const porMes = new Map();
  for (const r of DADOS.registros) {
    if (r[campo] === null || r[campo] === undefined) continue;
    const mes = mesDe(r.data) + "-01";
    if (!porMes.has(mes)) porMes.set(mes, []);
    porMes.get(mes).push(r[campo]);
  }
  return Array.from(porMes.entries())
    .map(([d, a]) => ({ data: d, valor: avg(a) }))
    .sort((a, b) => (a.data < b.data ? -1 : 1));
}

function seriePontos(chave) {
  if (chave === "Dólar") return DOLAR_HIST || [];
  return resumoSerieExterna(chave);
}

/* Map('YYYY-MM' -> média mensal) de uma lista de pontos {data, valor} */
function mensalDePontos(pontos) {
  const acc = new Map();
  for (const p of (pontos || [])) {
    if (p.valor === null || p.valor === undefined || isNaN(p.valor)) continue;
    const k = mesDe(p.data);
    if (!acc.has(k)) acc.set(k, []);
    acc.get(k).push(p.valor);
  }
  const out = new Map();
  for (const [k, a] of acc) out.set(k, avg(a));
  return out;
}

/* ---------------- cards de mercado (preço atual) ---------------- */
function renderMercadoCards() {
  const box = $("kpis");
  box.innerHTML = "";
  for (const ind of INDICADORES) {
    const mensal = mensalDePontos(seriePontos(ind.chave));
    const labels = Array.from(mensal.keys()).sort();
    let val = "–", obs = "aguardando dados", dir = "";
    if (labels.length) {
      const mesAtual = labels[labels.length - 1];
      const atual = mensal.get(mesAtual);
      val = fmt(atual, ind.dec);
      const ref = rotuloMes(mesAtual);
      const ant = labels.length >= 2 ? mensal.get(labels[labels.length - 2]) : null;
      if (ant) {
        const pct = (atual - ant) / ant * 100;
        dir = cls(pct);
        obs = ref + " · " + seta(pct) + fmt(Math.abs(pct), 2) + "% vs " + rotuloMes(labels[labels.length - 2]);
      } else {
        obs = ref + " · primeiro mês com dados";
      }
      const reg = regressaoIndices(labels.map(l => mensal.get(l)));
      if (reg) obs += " · tendência " + seta(reg.totalPct) + fmt(Math.abs(reg.totalPct), 1) + "%";
    }
    const d = document.createElement("div");
    d.className = "kpi";
    d.style.borderLeftColor = ind.cor;
    d.innerHTML = '<div class="rot">' + esc(ind.rot) + '</div><div class="val">' + val +
      '</div><div class="obs ' + dir + '">' + obs + "</div>";
    box.appendChild(d);
  }
}

/* ---------------- mini-gráficos mensais de mercado ---------------- */
function miniBarOptions(dec, unid) {
  return {
    responsive: true, maintainAspectRatio: false, animation: { duration: 250 },
    interaction: { mode: "index", intersect: false },
    plugins: {
      legend: { display: false },
      tooltip: {
        callbacks: {
          label: (c) => " " + c.dataset.label + ": " + fmt(c.parsed.y, dec) + (unid ? " " + unid : ""),
        },
      },
    },
    scales: {
      x: { grid: { display: false }, ticks: { font: { size: 9 }, maxRotation: 60, autoSkip: true } },
      y: { beginAtZero: false, grid: { color: "#eef2f7" },
           ticks: { font: { size: 9 }, callback: (v) => fmt(v, dec) } },
    },
  };
}

function renderMiniMercado() {
  for (const ind of INDICADORES) {
    const cid = "c-merc-" + ind.slug;
    const subid = "sub-merc-" + ind.slug;
    if (!$(cid)) continue;
    const mensal = mensalDePontos(seriePontos(ind.chave));
    const labels = Array.from(mensal.keys()).sort().slice(-12);
    const rotulos = labels.map(rotuloMes);
    const vals = labels.map(l => (mensal.get(l) ?? null));
    const datasets = [{
      label: ind.nome, data: vals.slice(),
      backgroundColor: ind.cor, borderRadius: 5, maxBarThickness: 24,
    }];
    let projInfo = "";
    if (ind.chave === "Dólar" && vals.length >= 3) {
      const reg = regressaoIndices(vals);
      if (reg) {
        const fut = 3;
        const base = vals.map((_, i) => reg.b + reg.slope * i);
        const proj = base.concat(Array.from({ length: fut }, (_, j) => reg.b + reg.slope * (vals.length + j)));
        datasets[0].data = vals.concat(Array(fut).fill(null));
        datasets.push({
          label: "Projeção", type: "line", data: proj,
          borderColor: "#d64545", borderDash: [6, 4], borderWidth: 2, pointRadius: 0, fill: false,
        });
        for (let j = 1; j <= fut; j++) rotulos.push(rotuloMes(somaMes(labels[labels.length - 1], j)));
        const prox = reg.b + reg.slope * vals.length;
        projInfo = " · projeção " + seta(reg.slope) + fmt(Math.abs(prox), ind.dec) + " (próx.)";
      }
    }
    const sub = $(subid);
    const comDados = vals.some(v => typeof v === "number");
    if (sub) {
      if (comDados) {
        const media = avg(vals.filter(v => typeof v === "number"));
        sub.textContent = rotuloMes(labels[0]) + "–" + rotuloMes(labels[labels.length - 1]) +
          " · média " + fmt(media, ind.dec) + " " + ind.unid + projInfo;
      } else {
        sub.textContent = ind.chave === "SMM"
          ? "aguardando planilha em \"fontes externas\""
          : "sem dados nas planilhas";
      }
    }
    if (!comDados) {
      vazio("merc-" + ind.slug, cid, ind.chave === "SMM"
        ? "Sem dados de SMM. Para preencher, coloque a planilha do SMM na pasta \"fontes externas\" e clique em Recarregar."
        : "Sem dados de " + ind.nome + " nas planilhas lidas.");
      continue;
    }
    criaChart("merc-" + ind.slug, cid, {
      type: "bar",
      data: { labels: rotulos, datasets },
      options: miniBarOptions(ind.dec, ind.unid),
    });
  }
}

/* ---------------- gráficos (colunas) ---------------- */
function baseBarOptions(yLabel, mostrarLegenda) {
  return {
    responsive: true, maintainAspectRatio: false, animation: { duration: 250 },
    interaction: { mode: "index", intersect: false },
    plugins: {
      legend: { display: mostrarLegenda, position: "top", labels: { boxWidth: 12, boxHeight: 12, usePointStyle: true, font: { size: 11 } } },
      tooltip: { callbacks: { label: (c) => " " + c.dataset.label + ": " + fmt(c.parsed.y, 3) + (yLabel ? " " + yLabel : "") } },
    },
    scales: {
      x: { grid: { display: false }, ticks: { font: { size: 10 }, maxRotation: 45, minRotation: 0, autoSkip: true } },
      y: { beginAtZero: false, grid: { color: "#eef2f7" }, ticks: { font: { size: 10 }, callback: (v) => fmt(v, 1) },
           title: { display: !!yLabel, text: yLabel, font: { size: 10 } } },
    },
  };
}
function criaChart(key, canvasId, cfg) {
  const el = $(canvasId);
  if (!el) return;
  if (typeof Chart === "undefined") {
    aviso("A biblioteca de gráficos (Chart.js) não carregou. Verifique se o arquivo web/chart.umd.min.js está acessível.");
    return;
  }
  vazio(key, canvasId, null);   // remove o aviso de "sem dados", se existir
  charts[key] = new Chart(el.getContext("2d"), cfg);
}
function ultimosMeses(set) { return Array.from(set).sort().slice(-MAX_MESES); }

/* escreve o total (LME+Prêmio+Conversion) no topo de cada barra empilhada */
const pluginTotalTopo = {
  id: "totalTopo",
  afterDatasetsDraw(chart) {
    const dsets = chart.data.datasets;
    if (!dsets.length) return;
    const ctx = chart.ctx;
    ctx.save();
    ctx.font = "700 9px 'Segoe UI',sans-serif";
    ctx.fillStyle = "#2c3a4e";
    ctx.textAlign = "center";
    ctx.textBaseline = "bottom";
    const n = chart.data.labels.length;
    for (let i = 0; i < n; i++) {
      let soma = 0, topY = Infinity, x = null;
      for (let di = 0; di < dsets.length; di++) {
        const meta = chart.getDatasetMeta(di);
        if (meta.hidden) continue;
        const el = meta.data[i];
        if (!el || el.y === undefined) continue;
        const v = dsets[di].data[i];
        if (typeof v === "number") soma += v;
        if (el.x !== undefined) x = el.x;
        if (el.y < topY) topY = el.y;
      }
      if (soma > 0 && x !== null && topY !== Infinity) {
        ctx.fillText(fmt(soma, 2), x, topY - 2);
      }
    }
    ctx.restore();
  },
};

/* escreve o valor no topo de cada barra (graficos de serie unica) */
function pluginValorBarra(dec) {
  return {
    id: "valorBarra",
    afterDatasetsDraw(chart) {
      const ds = chart.data.datasets[0];
      const meta = ds ? chart.getDatasetMeta(0) : null;
      if (!meta || !meta.data) return;
      const ctx = chart.ctx;
      ctx.save();
      ctx.font = "700 9.5px 'Segoe UI',sans-serif";
      ctx.fillStyle = "#2c3a4e";
      ctx.textAlign = "center";
      ctx.textBaseline = "bottom";
      meta.data.forEach((el, i) => {
        const v = ds.data[i];
        if (typeof v !== "number" || el.y === undefined) return;
        ctx.fillText(fmt(v, dec), el.x, el.y - 3);
      });
      ctx.restore();
    },
  };
}

/* ---------------- composição de preço em R$/kg ---------------- */
function compBrl(r) {
  const conv = r.conv_usd_kg, preco = r.preco_usd_kg;
  if (conv === null || conv === undefined || preco === null || preco === undefined) return null;
  let cam = r.cambio;
  if (!(cam >= 2 && cam <= 15)) {
    cam = (r.preco_brl_kg && r.preco_usd_kg) ? r.preco_brl_kg / r.preco_usd_kg : null;
  }
  if (!cam) return null;
  const prem = r.prem_usd_kg || 0;
  let lme = r.lme_usd_kg;
  if (lme === null || lme === undefined) lme = preco - conv - prem;
  return { lme: lme * cam, premio: prem * cam, conversion: conv * cam };
}

/* média mensal dos componentes da composição (R$/kg) de um conjunto de registros */
function mediaCompMensal(regs) {
  const acc = new Map();
  for (const r of regs) {
    const c = compBrl(r);
    if (!c) continue;
    const k = mesDe(r.data);
    let d = acc.get(k);
    if (!d) { d = { lme: [], premio: [], conversion: [] }; acc.set(k, d); }
    d.lme.push(c.lme); d.premio.push(c.premio); d.conversion.push(c.conversion);
  }
  const out = new Map();
  for (const [k, d] of acc) out.set(k, { lme: avg(d.lme), premio: avg(d.premio), conversion: avg(d.conversion) });
  return out;
}

function renderHistorico(regs) {
  const cont = new Map();
  for (const r of regs) if (compBrl(r)) cont.set(r.item_label, (cont.get(r.item_label) || 0) + 1);
  const itens = Array.from(cont.entries()).sort((a, b) => b[1] - a[1]).map(x => x[0]).slice(0, MAX_ITENS_CUSTO);

  if (!itens.length) {
    $("sub-historico").textContent = "sem composição disponível no filtro";
    vazio("historico", "c-historico", "Sem composição de preço (LME + Prêmio + Conversion) para o filtro atual. Ajuste os filtros para ver o custo de estoque.");
    return;
  }
  const porItem = new Map();
  const setMeses = new Set();
  for (const it of itens) {
    const m = mediaCompMensal(regs.filter(r => r.item_label === it));
    porItem.set(it, m);
    m.forEach((v, k) => setMeses.add(k));
  }
  const labels = ultimosMeses(setMeses).slice(-12);

  const datasets = [];
  for (const it of itens) {
    const m = porItem.get(it);
    datasets.push({ label: it + " · LME", stack: it, data: labels.map(l => (m.get(l) ? m.get(l).lme : null)),
      backgroundColor: COR_COMP.lme, borderRadius: 2, maxBarThickness: 16 });
    datasets.push({ label: it + " · Prêmio", stack: it, data: labels.map(l => (m.get(l) ? m.get(l).premio : null)),
      backgroundColor: COR_COMP.premio, borderRadius: 2, maxBarThickness: 16 });
    datasets.push({ label: it + " · Conversion", stack: it, data: labels.map(l => (m.get(l) ? m.get(l).conversion : null)),
      backgroundColor: COR_COMP.conversion, borderRadius: 2, maxBarThickness: 16 });
  }
  $("sub-historico").textContent = itens.length + " itens · " +
    (labels.length ? rotuloMes(labels[0]) + "–" + rotuloMes(labels[labels.length - 1]) : "") +
    " · custo de estoque em R$/kg";
  criaChart("historico", "c-historico", {
    type: "bar",
    data: { labels: labels.map(rotuloMes), datasets },
    options: baseStackOptions("R$/kg", false),
    plugins: [pluginTotalTopo],
  });
}

function renderTendencia(regs) {
  const item = estado.itemFoco;
  if (!item) {
    $("sub-foco").textContent = "selecione um item na tabela";
    vazio("tendencia", "c-tendencia", "Clique em uma linha da tabela \"Itens cotados\" para ver a composição do item em foco.");
    return;
  }
  const m = mediaCompMensal(regs.filter(r => r.item_label === item));
  const labels = ultimosMeses(new Set(m.keys())).slice(-12);
  if (!labels.length) {
    $("sub-foco").textContent = "sem composição para \"" + item + "\"";
    vazio("tendencia", "c-tendencia", "Sem composição disponível para \"" + item + "\" no filtro atual.");
    return;
  }
  const datasets = [
    { label: "LME", stack: "c", data: labels.map(l => (m.get(l) ? m.get(l).lme : null)),
      backgroundColor: COR_COMP.lme, borderRadius: 2, maxBarThickness: 38 },
    { label: "Prêmio", stack: "c", data: labels.map(l => (m.get(l) ? m.get(l).premio : null)),
      backgroundColor: COR_COMP.premio, borderRadius: 2, maxBarThickness: 38 },
    { label: "Conversion", stack: "c", data: labels.map(l => (m.get(l) ? m.get(l).conversion : null)),
      backgroundColor: COR_COMP.conversion, borderRadius: 2, maxBarThickness: 38 },
  ];
  const totais = labels.map(l => { const d = m.get(l); return d ? (d.lme || 0) + (d.premio || 0) + (d.conversion || 0) : 0; });
  const reg = regressaoIndices(totais);
  if (reg) {
    datasets.push({
      label: "Tendência", type: "line",
      data: labels.map((_, i) => reg.b + reg.slope * i),
      borderColor: "#d64545", borderDash: [7, 5], borderWidth: 2, pointRadius: 0, fill: false,
    });
    $("sub-foco").textContent = (reg.totalPct >= 0 ? "▲ alta" : "▼ queda") + " de " +
      fmt(Math.abs(reg.totalPct), 1) + "% no período · custo de estoque (R$/kg)";
  } else {
    $("sub-foco").textContent = "custo de estoque (R$/kg)";
  }
  criaChart("tendencia", "c-tendencia", {
    type: "bar",
    data: { labels: labels.map(rotuloMes), datasets },
    options: baseStackOptions("R$/kg", true),
    plugins: [pluginTotalTopo],
  });
}

/* ---------------- preço médio por fornecedor ---------------- */
function renderFornecedores(regs) {
  const u = unidadeLabel();
  const ult = ultimoPorItem(regs);
  const porForn = new Map();
  for (const r of ult) {
    const v = valorPreco(r);
    if (v === null || v === undefined) continue;
    let d = porForn.get(r.fornecedor);
    if (!d) { d = { soma: 0, n: 0, cond: null, data: null }; porForn.set(r.fornecedor, d); }
    d.soma += v; d.n++;
    if (r.cond_pgto && (!d.data || r.data >= d.data)) { d.cond = r.cond_pgto; d.data = r.data; }
  }
  const arr = Array.from(porForn.entries())
    .map(([nome, d]) => ({ nome, media: d.soma / d.n, cond: d.cond }))
    .sort((a, b) => b.media - a.media)
    .slice(0, MAX_FORN);
  const conds = arr.map(x => x.cond || "–");
  $("sub-fornecedores").textContent = arr.length
    ? arr.length + " fornecedores · média das últimas cotações · " + u
    : "sem dados no filtro";

  if (!arr.length) {
    vazio("fornecedores", "c-fornecedores", "Sem cotações de fornecedor no filtro atual. Ajuste os filtros para ver os preços médios.");
    return;
  }
  criaChart("fornecedores", "c-fornecedores", {
    type: "bar",
    data: {
      labels: arr.map(x => x.nome),
      datasets: [{ label: "Preço médio · " + u, data: arr.map(x => x.media),
        backgroundColor: "#0e5c8f", borderRadius: 5, maxBarThickness: 42 }],
    },
    options: {
      responsive: true, maintainAspectRatio: false, animation: { duration: 250 },
      plugins: {
        legend: { display: false },
        tooltip: {
          callbacks: {
            label: (c) => " Preço médio: " + fmt(c.parsed.y, 3) + " " + u,
            afterLabel: (c) => "Pagamento: " + conds[c.dataIndex],
          },
        },
      },
      scales: {
        x: { grid: { display: false }, ticks: { font: { size: 10 }, maxRotation: 40, autoSkip: false } },
        y: { beginAtZero: true, grid: { color: "#eef2f7" },
             ticks: { font: { size: 10 }, callback: (v) => fmt(v, 1) },
             title: { display: true, text: u, font: { size: 10 } } },
      },
    },
    plugins: [pluginValorBarra(3)],
  });
}

/* ---------------- condição de pagamento ---------------- */
function renderPagamento(regs) {
  const boxAtual = $("pgto-atual"), boxHist = $("pgto-historico");
  const regItem = estado.itemFoco ? regs.filter(r => r.item_label === estado.itemFoco) : regs;
  const atual = condicaoAtual(regItem);
  $("sub-pgto").textContent = estado.itemFoco ? ("item em foco: " + estado.itemFoco) : "seleção atual";
  boxAtual.innerHTML = atual
    ? '<div class="rot">Condição atual</div><div class="cond">' + esc(atual.cond) +
      '</div><div class="quem">' + esc(atual.fornecedor) + " · " + dtBR(atual.data) + "</div>"
    : '<div class="rot">Condição atual</div><div class="cond">–</div><div class="quem">sem registros no filtro</div>';

  const ordenado = regItem.filter(r => r.cond_pgto).sort((a, b) => (a.data < b.data ? 1 : -1));
  const linhas = [];
  let anterior = null;
  for (const r of ordenado) {
    linhas.push({ r, mudou: anterior !== null && r.cond_pgto !== anterior });
    anterior = r.cond_pgto;
  }
  boxHist.innerHTML = linhas.slice(0, 60).map(({ r, mudou }) =>
    '<div class="linha' + (mudou ? " mudanca" : "") + '">' +
    '<span class="d">' + dtBR(r.data) + "</span>" +
    "<span>" + esc(r.cond_pgto) + (mudou ? '<span class="tag">alterou</span>' : "") + "</span>" +
    '<span class="d">' + esc(r.fornecedor) + "</span></div>").join("") ||
    '<div class="vazio">Sem histórico de condição de pagamento no filtro.</div>';
}

/* ---------------- tabela ---------------- */
function renderTabela(regs) {
  const grupos = new Map();
  for (const r of regs) {
    const k = r.item_label + "||" + r.fornecedor;
    if (!grupos.has(k)) grupos.set(k, []);
    grupos.get(k).push(r);
  }
  const linhas = [];
  for (const [, lista] of grupos) {
    lista.sort((a, b) => (a.data < b.data ? -1 : 1));
    const ult = lista[lista.length - 1];
    const comPreco = lista.filter(x => valorPreco(x) !== null);
    let delta = null, pct = null;
    if (comPreco.length >= 2) {
      const a = valorPreco(comPreco[comPreco.length - 1]), b = valorPreco(comPreco[comPreco.length - 2]);
      delta = a - b; pct = b ? (delta / b) * 100 : null;
    }
    const cond = condicaoAtual(lista);
    linhas.push({
      item: ult.item_label, fornecedor: ult.fornecedor, origem: (lista.find(x => x.gca) || {}).gca || "",
      pais: ult.pais || "", data: ult.data, usd: ult.preco_usd_kg, brl: ult.preco_brl_kg, delta, pct,
      cond: cond ? cond.cond : null,
    });
  }
  linhas.sort((a, b) => (a.item < b.item ? -1 : a.item > b.item ? 1 : (a.fornecedor < b.fornecedor ? -1 : 1)));
  $("sub-tabela").textContent = linhas.length + " itens/fornecedores · clique para destacar";

  const tbody = document.querySelector("#tabela-itens tbody");
  tbody.innerHTML = linhas.map(l => {
    let cls2 = "flat", txt = "–";
    if (l.pct !== null) {
      cls2 = l.delta > 0 ? "up" : l.delta < 0 ? "down" : "flat";
      txt = (l.delta > 0 ? "▲ " : l.delta < 0 ? "▼ " : "") + fmt(Math.abs(l.pct), 2) + "%";
    }
    const ativo = l.item === estado.itemFoco ? " ativo" : "";
    return '<tr class="' + ativo.trim() + '" data-item="' + esc(l.item) + '">' +
      "<td>" + esc(l.item) + "</td>" +
      "<td>" + esc(l.fornecedor) + "</td>" +
      '<td><span class="badge-origem">' + esc(l.origem || l.pais || "–") + "</span></td>" +
      "<td>" + dtBR(l.data) + "</td>" +
      '<td class="num">' + fmt(l.usd, 3) + "</td>" +
      '<td class="num">' + fmt(l.brl, 2) + "</td>" +
      '<td class="num delta ' + cls2 + '">' + txt + "</td>" +
      "<td>" + esc(l.cond || "–") + "</td></tr>";
  }).join("");

  tbody.querySelectorAll("tr").forEach(tr => {
    tr.onclick = () => { estado.itemFoco = tr.getAttribute("data-item"); renderTudo(); };
  });
}

/* ---------------- fornecedores homologados ---------------- */
function baseStackOptions(unidLabel, mostrarLegenda) {
  const u = unidLabel || "US$/kg";
  return {
    responsive: true, maintainAspectRatio: false, animation: { duration: 250 },
    interaction: { mode: "index", intersect: false },
    plugins: {
      legend: { display: mostrarLegenda !== false, position: "top", labels: { boxWidth: 12, boxHeight: 12, usePointStyle: true, font: { size: 11 } } },
      tooltip: {
        callbacks: {
          label: (c) => " " + c.dataset.label + ": " + fmt(c.parsed.y, 3) + " " + u,
          footer: (items) => {
            const soma = items.filter(i => i.dataset.stack).reduce((a, i) => a + (i.parsed.y || 0), 0);
            return soma ? "Total: " + fmt(soma, 3) + " " + u : "";
          },
        },
      },
    },
    scales: {
      x: { stacked: true, grid: { display: false }, ticks: { font: { size: 10 }, maxRotation: 40, autoSkip: false } },
      y: { stacked: true, beginAtZero: true, grid: { color: "#eef2f7" },
           ticks: { font: { size: 10 }, callback: (v) => fmt(v, 1) },
           title: { display: true, text: u, font: { size: 10 } } },
    },
  };
}

/* tendência do alumínio (LME médio mensal, US$/kg) */
function tendenciaAluminio() {
  const m = new Map();
  for (const r of DADOS.registros) {
    if (r.lme_usd_kg === null || r.lme_usd_kg === undefined) continue;
    const k = mesDe(r.data);
    if (!m.has(k)) m.set(k, []);
    m.get(k).push(r.lme_usd_kg);
  }
  const labels = Array.from(m.keys()).sort();
  const vals = labels.map(k => avg(m.get(k)));
  const reg = regressaoIndices(vals);
  return { ultimo: vals.length ? vals[vals.length - 1] : null, reg };
}

const COMP_VARS = [
  { chave: "lme", rot: "LME", cor: COR_COMP.lme },
  { chave: "premio", rot: "Prêmio", cor: COR_COMP.premio },
  { chave: "conversion", rot: "Conversion", cor: COR_COMP.conversion },
];

function celPreco(usd, brl) {
  if ((usd === null || usd === undefined) && (brl === null || brl === undefined)) return "–";
  let h = usd !== null && usd !== undefined ? fmt(usd, 3) : "–";
  if (brl !== null && brl !== undefined) h += '<span class="sub-preco">R$ ' + fmt(brl, 2) + "</span>";
  return h;
}

function tendenciaFornecedor(f) {
  const vals = (f.historico || []).map(h => h.preco).filter(v => v !== null && v !== undefined);
  if (vals.length < 2) return null;
  return regressaoIndices(vals);
}

function renderHomologados() {
  const tend = tendenciaAluminio();
  const grupos = HOMOLOGADOS.grupos || [];

  // KPIs
  const box = $("homolog-kpis");
  const nForn = grupos.reduce((a, g) => a + g.fornecedores.length, 0);
  const comCot = grupos.reduce((a, g) => a +
    g.fornecedores.filter(f => f.atual && f.atual.preco !== null).length, 0);
  const t = tend.reg ? (tend.reg.totalPct >= 0 ? "up" : "down") : "";
  const tObs = tend.reg
    ? (tend.reg.totalPct >= 0 ? "▲ " : "▼ ") + fmt(Math.abs(tend.reg.totalPct), 1) + "% no período"
    : "sem dados de LME";
  box.innerHTML = [
    { rot: "Fornecedores homologados", val: nForn, obs: grupos.length + " grupos", cor: "#0e5c8f" },
    { rot: "Com cotação em US$", val: comCot, obs: "composição disponível", cor: "#1a9d63" },
    { rot: "LME atual · US$/kg", val: fmt(tend.ultimo, 3), obs: tObs, dir: t, cor: "#0e5c8f" },
    { rot: "Tendência do alumínio (LME)", val: tend.reg ? (tend.reg.totalPct >= 0 ? "▲ alta" : "▼ queda") : "–",
      obs: tend.reg ? fmt(Math.abs(tend.reg.totalPct), 1) + "% (regressão mensal)" : "aguardando dados", dir: t, cor: "#8e5cc7" },
  ].map(k => '<div class="kpi"' + (k.cor ? ' style="border-left-color:' + k.cor + '"' : "") + ">" +
    '<div class="rot">' + k.rot + '</div><div class="val">' + k.val +
    '</div><div class="obs ' + (k.dir || "") + '">' + (k.obs || "") + "</div></div>").join("");

  // grupos
  const cont = $("homolog-grupos");
  cont.innerHTML = "";
  for (const g of grupos) {
    const forns = g.fornecedores;
    const comPreco = forns.filter(f => f.atual && f.atual.preco !== null);

    // barras empilhadas: uma coluna por fornecedor (composição do preço atual)
    const labels = comPreco.map(f => f.nome);
    const datasets = [];
    for (const v of COMP_VARS) {
      if (v.chave === "premio" && g.origem !== "Nacional") continue; // importado: só LME + Conversion
      const vals = comPreco.map(f => (f.atual && f.atual[v.chave] != null) ? f.atual[v.chave] : null);
      datasets.push({
        label: v.rot, data: vals, backgroundColor: v.cor, stack: "comp",
        borderRadius: 3, maxBarThickness: 46,
      });
    }

    // tabela
    const linhas = forns.map(f => {
      const at = f.atual, ant = f.anterior;
      const varp = f.variacao_pct;
      const clsV = varp === null || varp === undefined ? "flat" : (varp > 0 ? "up" : varp < 0 ? "down" : "flat");
      const varTxt = varp === null || varp === undefined ? "–"
        : (varp > 0 ? "▲ " : varp < 0 ? "▼ " : "") + fmt(Math.abs(varp), 2) + "%";
      const reg = tendenciaFornecedor(f);
      const tCls = reg ? (reg.totalPct >= 0 ? "up" : "down") : "flat";
      const tTxt = reg ? (reg.totalPct >= 0 ? "▲ " : "▼ ") + fmt(Math.abs(reg.totalPct), 1) + "%" : "–";
      const prem = at && at.premio ? at.premio : null;
      const premFonte = at && at.premio_fonte ? at.premio_fonte : (g.origem === "Nacional" ? "n/d" : null);
      if (!at) {
        return '<tr>' +
          "<td>" + esc(f.nome) + "</td>" +
          "<td>" + (f.periodo ? dtBR(f.periodo[1]) : "–") + "</td>" +
          '<td class="num">–</td><td class="num">–</td>' +
          '<td class="num delta flat">–</td><td class="num delta flat">–</td>' +
          '<td class="num">–</td><td class="num">–</td><td class="num">–</td>' +
          "<td>sem cotação no BD</td></tr>";
      }
      return '<tr>' +
        "<td>" + esc(f.nome) + "</td>" +
        "<td>" + dtBR(f.periodo ? f.periodo[1] : null) + "</td>" +
        '<td class="num">' + celPreco(ant ? ant.preco : null, ant ? ant.preco_brl : null) + "</td>" +
        '<td class="num">' + celPreco(at.preco, at.preco_brl) + "</td>" +
        '<td class="num delta ' + clsV + '">' + varTxt + "</td>" +
        '<td class="num delta ' + tCls + '">' + tTxt + "</td>" +
        '<td class="num">' + fmt(at.lme, 3) + "</td>" +
        '<td class="num">' + (prem !== null ? fmt(prem, 3) : "–") +
          (premFonte ? '<span class="fonte-tag">' + esc(premFonte) + "</span>" : "") + "</td>" +
        '<td class="num">' + fmt(at.conversion, 3) + "</td>" +
        "<td>" + esc(at.cond_pgto || "–") + "</td></tr>";
    }).join("");

    const obsComp = g.origem === "Nacional"
      ? "LME + Prêmio (Rotterdam/MidWest) + Conversion"
      : "LME + Conversion (importado)";

    const card = document.createElement("div");
    card.className = "secao-grupo";
    card.innerHTML =
      '<div class="secao-titulo">' + esc(g.material) + " · " + esc(g.subgrupo) +
        ' <span class="badge-origem ' + (g.origem === "Nacional" ? "nac" : "imp") + '">' + esc(g.origem) + "</span>" +
      "</div>" +
      '<section class="grade">' +
        '<div class="card span-2">' +
          '<div class="card-head">' +
            "<h2>Composição do preço <span class=\"tag-info\">colunas empilhadas · " + obsComp + "</span></h2>" +
            '<span class="card-sub">' + (labels.length ? labels.length + " fornecedores" : "sem composição em US$") + "</span>" +
          "</div>" +
          '<div class="chart-wrap"><canvas id="c-homolog-' + g.id + '"></canvas></div>' +
          '<div class="tabela-wrap"><table class="tabela-homolog"><thead><tr>' +
            "<th>Fornecedor</th><th>Última cotação</th>" +
            '<th class="num">Anterior US$/kg</th><th class="num">Atual US$/kg</th>' +
            '<th class="num">Δ vs anterior</th><th class="num">Tendência</th>' +
            '<th class="num">LME</th><th class="num">Prêmio</th><th class="num">Conversion</th>' +
            "<th>Pagamento</th></tr></thead><tbody>" + linhas + "</tbody></table></div>" +
        "</div>" +
      "</section>";
    cont.appendChild(card);

    // desenha o gráfico empilhado do grupo
    if (typeof Chart === "undefined") { $("aviso-chart").style.display = "block"; }
    else if (labels.length) {
      criaChart("homolog-" + g.id, "c-homolog-" + g.id, {
        type: "bar",
        data: { labels, datasets },
        options: baseStackOptions(),
      });
    } else {
      const cv = $("c-homolog-" + g.id);
      if (cv) cv.parentNode.innerHTML = '<div class="vazio">Sem dados de composição em US$/kg para este grupo.</div>';
    }
  }
}

/* ---------------- orquestração ---------------- */
function renderTudo() {
  mostraView();
  if (estado.tipo === TAB_HOMOLOG) {
    seguro("Fornecedores Homologados", () => renderHomologados());
    const nForn = (HOMOLOGADOS.grupos || []).reduce((a, g) => a + g.fornecedores.length, 0);
    $("sub-info").textContent = nForn + " fornecedores homologados · " +
      (HOMOLOGADOS.grupos || []).length + " grupos · atualizado " + (HOMOLOGADOS.gerado_em || "–");
    return;
  }
  const regs = registrosFiltrados();
  if (estado.itemFoco && !regs.some(r => r.item_label === estado.itemFoco)) estado.itemFoco = null;
  if (!estado.itemFoco) {
    const cand = ultimoPorItem(regs).sort((a, b) => (a.data > b.data ? -1 : 1));
    if (cand.length) estado.itemFoco = cand[0].item_label;
  }
  /* cada bloco e desenhado de forma independente: uma falha em um grafico nao
     impede os demais de aparecerem */
  seguro("Cards de mercado", () => renderMercadoCards());
  seguro("Comparativo mensal de mercado", () => renderMiniMercado());
  seguro("Preço médio por fornecedor", () => renderFornecedores(regs));
  seguro("Custo de estoque por item", () => renderHistorico(regs));
  seguro("Composição do item em foco", () => renderTendencia(regs));
  seguro("Condição de pagamento", () => renderPagamento(regs));
  seguro("Itens cotados", () => renderTabela(regs));

  const nFiltros = estado.fornecedores.size + estado.endUses.size +
    estado.ligas.size + estado.espessuras.size;
  $("sub-info").textContent = regs.length + " registros em " + estado.tipo +
    (nFiltros ? " · " + nFiltros + " filtro(s) ativo(s)" : "") +
    " · atualizado " + (DADOS.gerado_em || "–");
}

async function carregarDados(recarregar) {
  $("sub-info").textContent = "carregando...";
  const q = recarregar ? "?reload=1" : "";
  const [r1, r2, r3] = await Promise.all([
    fetch("/api/dados" + q).then(r => r.json()),
    fetch("/api/externos").then(r => r.json()),
    fetch("/api/homologados" + q).then(r => r.json()).catch(() => ({ grupos: [] })),
  ]);
  DADOS = r1; EXTERNOS = r2 || {}; HOMOLOGADOS = r3 || { grupos: [] };
  if (estado.tipo !== TAB_HOMOLOG && !DADOS.tipos.includes(estado.tipo)) estado.tipo = DADOS.tipos[0];
  renderTabs(); refrescaMS();
  renderTudo();
  $("rodape-info").textContent = "Cotações Kaiani · dados atualizados em " + (DADOS.gerado_em || "–") +
    " · planilhas externas (LME/SMM/MidWest/Rotterdam) lidas da pasta \"fontes externas\".";
  carregaDolarHist();
}

function init() {
  if (typeof Chart === "undefined") $("aviso-chart").style.display = "block";

  const resumo = () => DADOS.resumo[estado.tipo] || {};
  msForn = MultiSelect("ms-fornecedor", {
    rotulo: "Todos os fornecedores",
    opcoes: () => resumo().fornecedores || [],
    sel: () => estado.fornecedores,
    onChange: () => renderTudo(),
  });
  msEndUse = MultiSelect("ms-enduse", {
    rotulo: "Todos os end uses",
    opcoes: () => resumo().end_uses || [],
    sel: () => estado.endUses,
    onChange: () => renderTudo(),
  });
  msLiga = MultiSelect("ms-liga", {
    rotulo: "Todas as ligas",
    opcoes: () => resumo().ligas || [],
    sel: () => estado.ligas,
    onChange: () => renderTudo(),
  });
  msEsp = MultiSelect("ms-espessura", {
    rotulo: "Todas as espessuras",
    opcoes: () => resumo().espessuras || [],
    sel: () => estado.espessuras,
    onChange: () => renderTudo(),
  });

  $("btn-recarregar").onclick = () => carregarDados(true);
  document.querySelectorAll("#toggle-unidade button").forEach(b => {
    b.onclick = () => {
      estado.unidade = b.getAttribute("data-u");
      document.querySelectorAll("#toggle-unidade button").forEach(x => x.classList.remove("ativo"));
      b.classList.add("ativo");
      renderTudo();
    };
  });
  $("f-de").onchange = (e) => { estado.de = e.target.value || null; renderTudo(); };
  $("f-ate").onchange = (e) => { estado.ate = e.target.value || null; renderTudo(); };

  carregarDados(false);
  atualizaDolar();
  setInterval(atualizaDolar, 30000);
}

document.addEventListener("DOMContentLoaded", init);
