# -*- coding: utf-8 -*-
"""
Servidor do Dashboard de Cotações - Kaiani
Le os BDs (.xlsx/.xlsm) da pasta pai, normaliza os registros e serve os dados
para o painel web. Tambem consulta a cotacao do dolar em tempo real e le as
planilhas externas de LME e SMM (pasta "fontes externas").

Uso:  python servidor.py
"""
import os
import re
import sys
import json
import time
import bisect
import threading
import unicodedata
import urllib.request
from http.server import ThreadingHTTPServer, SimpleHTTPRequestHandler

try:
    import pandas as pd
    import numpy as np
except ImportError:
    print("Dependencias ausentes. Execute:  pip install pandas openpyxl")
    sys.exit(1)

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8")

BASE = os.path.dirname(os.path.abspath(__file__))
RAIZ = os.path.dirname(BASE)
FONTES = os.path.join(BASE, "fontes externas")
WEB = os.path.join(BASE, "web")
PORTA = 8777

TIPOS_ORDEM = ["Chapas", "Folhas", "Extrudados", "CSA"]

# ---------------------------------------------------------------------------
# Mapa de leitura: arquivo -> (tipo, [(aba, linha_cabecalho_1, linha_cabecalho_2, 1a_linha_dados)])
# ---------------------------------------------------------------------------
MAPA_BD = {
    "bd cotacoes de fornecedores - chapas.xlsx": ("Chapas", [("Cotação", 3, 4, 5)]),
    "bd cotacoes de fornecedores - folhas .xlsm": ("Folhas", [("Cotação", 3, 4, 5)]),
    "bd cotacoes - laminados nacionais.xlsx": ("Folhas", [("BD Cotações", 2, 3, 4)]),
    "bd_cotacao folhas nacionais.xlsx": ("Folhas", [
        ("BD Cotação R$", 3, 4, 5),
        ("BD Cotação", 3, 4, 5),
    ]),
    "bd cotacao extrudado imp.xlsx": ("Extrudados", [("BD cotação IMP", 3, 4, 5)]),
    "bd_cotacoes extrudados nac.xlsx": ("Extrudados", [("BD Cotação NAC", 3, 4, 5)]),
    "bd_cotacoes csa.xlsx": ("CSA", [
        ("Cotações   (novo)", 3, 4, 5),
        ("Cotações  ", 3, 4, 5),
    ]),
}


def normaliza(s):
    if s is None:
        return ""
    s = str(s)
    s = unicodedata.normalize("NFKD", s)
    s = "".join(c for c in s if not unicodedata.combining(c))
    s = s.replace("\n", " ").replace("\t", " ").replace("\xa0", " ")
    s = re.sub(r"\s+", " ", s).strip().lower()
    return s


def _num(v):
    """Converte para float, tratando textos como '-', 'R$ 1,23', '5.340,00'."""
    if v is None:
        return None
    if isinstance(v, (int, float)) and not isinstance(v, bool):
        import math
        if isinstance(v, float) and (math.isnan(v) or math.isinf(v)):
            return None
        return float(v)
    s = str(v).strip()
    if s in ("", "-", "--", "nan", "None", "N/A", "n/a"):
        return None
    s = s.replace("R$", "").replace("US$", "").replace("$", "").replace("%", "").strip()
    if "," in s and "." in s:
        s = s.replace(".", "").replace(",", ".")
    elif "," in s:
        s = s.replace(",", ".")
    try:
        return float(s)
    except ValueError:
        return None


def _usd_kg(valor, col, cambio):
    """Normaliza um valor monetario para US$/kg usando o nome da coluna como
    referencia de unidade (R$ ou US$; por kg ou por tonelada)."""
    if valor is None:
        return None
    n = col or ""
    em_reais = "r$" in n
    por_ton = ("/t" in n) or ("ton" in n)
    if "kg" not in n:
        por_ton = True  # sem unidade explicita, os BDs usam US$/t
    v = float(valor)
    if em_reais:
        if not cambio:
            return None
        v = v / float(cambio)
    if por_ton:
        v = v / 1000.0
    return v


def _premio_usd_kg(valor, col, cambio):
    """Converte um premio (Rotterdam/MidWest) para US$/kg tolerando colunas com
    o rotulo de unidade errado no BD.

    Alguns BDs rotulam a coluna como "por tonelada", mas gravam o valor por kg
    (ex.: "MWPDU R$/t" com 2,70 — que na verdade sao R$/kg). Nesses casos a
    leitura direta sairia ~1000x menor; se o resultado direto ficar fora da
    faixa plausivel de um premio (0,02 a 3,00 US$/kg) e o valor bruto estiver na
    casa das unidades, o valor e reinterpretado como "por kg".
    """
    v = _usd_kg(valor, col, cambio)
    if v is not None and 0.02 <= v <= 3.0:
        return v
    if valor is None:
        return None
    try:
        raw = float(valor)
    except (TypeError, ValueError):
        return None
    if 0.01 <= abs(raw) <= 60.0:
        n = col or ""
        if "r$" in n:
            if not cambio:
                return None
            raw = raw / float(cambio)
        if 0.02 <= raw <= 3.0:
            return raw
    return None


def _data(v):
    if v is None:
        return None
    if isinstance(v, (pd.Timestamp,)):
        return v.date().isoformat()
    if hasattr(v, "date") and not isinstance(v, str):
        try:
            return v.date().isoformat()
        except Exception:
            pass
    # serial do Excel (ex.: 44631)
    if isinstance(v, (int, float)) and not isinstance(v, bool) and 20000 < float(v) < 80000:
        try:
            return (pd.Timestamp("1899-12-30") + pd.to_timedelta(float(v), unit="D")).date().isoformat()
        except Exception:
            pass
    s = str(v).strip()
    if not s or s.lower() in ("nan", "nat", "-"):
        return None
    try:
        # formato ISO (AAAA-MM-DD) nao deve ser lido como dia-first
        dayfirst = not bool(re.match(r"^\d{4}[-/]\d{1,2}[-/]\d{1,2}", s))
        d = pd.to_datetime(s, dayfirst=dayfirst, errors="coerce")
        if pd.isna(d):
            return None
        return d.date().isoformat()
    except Exception:
        return None


def _colunas(raw, h1, h2):
    """Junta as duas linhas de cabecalho em um nome unico por coluna."""
    linha1 = raw.iloc[h1].tolist() if h1 is not None and h1 < len(raw) else []
    linha2 = raw.iloc[h2].tolist() if h2 is not None and h2 < len(raw) else []
    n = max(len(linha1), len(linha2))
    nomes = []
    for i in range(n):
        a = linha1[i] if i < len(linha1) else None
        b = linha2[i] if i < len(linha2) else None
        a = "" if a is None or (isinstance(a, float) and pd.isna(a)) else str(a).strip()
        b = "" if b is None or (isinstance(b, float) and pd.isna(b)) else str(b).strip()
        nomes.append((a + " " + b).strip())
    return nomes


def _achar(cols_norm, exato=None, contem=None, contem_todos=None, nao_contem=None):
    """Retorna o indice da 1a coluna que satisfaz os criterios."""
    for i, nome in enumerate(cols_norm):
        if exato is not None and nome not in exato:
            continue
        if contem is not None and not any(p in nome for p in contem):
            continue
        if contem_todos is not None and not all(p in nome for p in contem_todos):
            continue
        if nao_contem is not None and any(p in nome for p in nao_contem):
            continue
        return i
    return None


def _ler_aba(path, aba, h1, h2, d0):
    raw = pd.read_excel(path, sheet_name=aba, header=None, dtype=object)
    nomes = _colunas(raw, h1, h2)
    cols = [normaliza(n) for n in nomes]

    idx = {
        "data": _achar(cols, exato=["data", "mes", "mês", "data "]),
        "gca": _achar(cols, exato=["gca"]),
        "fornecedor": _achar(cols, contem=["fornecedor"]),
        "pais": _achar(cols, exato=["pais", "país"]),
        "porto": _achar(cols, contem=["porto de origem"]),
        "liga": _achar(cols, contem=["liga", "tempera", "têmpera"]),
        "espessura": _achar(cols, contem=["espessura"]),
        "largura": _achar(cols, contem=["largura"]),
        "comprimento": _achar(cols, contem=["comprimento"]),
        "diametro": _achar(cols, contem=["diametro", "diâ"]),
        "end_use": _achar(cols, contem=["end use", "aplicacao", "aplicação"]),
        "tipo_item": _achar(cols, contem=["tipo "]),
        "conversion": _achar(cols, contem=["conversion", "conversao", "conversão"]),
        "frete": _achar(cols, contem=["frete"]),
        "fob_usd": _achar(cols, contem=["fob"], contem_todos=["$"]),
        "valor_usd_kg": _achar(cols, contem=["valor us$/kg", "valor us$/kg", "valor us$"]),
        "net_brl": _achar(cols, contem=["net"]),
        "preco_brl": _achar(cols, contem=["valor de estoque r$/kg"]),
        "cambio": _achar(cols, contem=["dolar", "cambio", "câmbio", "taxa de cambio"]),
        "cond_pgto": _achar(cols, contem=["condi"]),
        "moq": _achar(cols, contem=["moq"]),
        "lead": _achar(cols, contem=["lead time"]),
        "validade": _achar(cols, contem=["validade"]),
        "periodo": _achar(cols, contem=["periodo"]),
        "lme_usd_t": _achar(cols, contem=["lme"], nao_contem=["conversion", "conversao", "conversão", "lingote", "ref", "r$/kg", "r$/t", "reais"]),
        "lme_brl_kg": _achar(cols, contem=["lme"], contem_todos=["r$/kg"]),
        "rotterdam_usd_t": _achar(cols, contem=["rotterd"], contem_todos=["us$"]),
        "rotterdam_brl_kg": _achar(cols, contem=["rotterd"], contem_todos=["r$"]),
        "midwest_usd_t": _achar(cols, contem=["mwpdu"], contem_todos=["us$"]),
        "midwest_brl_kg": _achar(cols, contem=["mwpdu"], contem_todos=["r$"]),
        "lingote_brl": _achar(cols, contem=["lingote"], contem_todos=["r$"]),
    }
    # lme_usd_t pode ter caido em coluna errada (ex.: "us$/kg"); rejeita se for r$/kg
    if idx["lme_usd_t"] is not None and "r$" in cols[idx["lme_usd_t"]] and "us$" not in cols[idx["lme_usd_t"]]:
        idx["lme_usd_t"] = None

    # nomes das colunas de composicao de preco (usados para normalizar unidades)
    def _col_nome(chave):
        i = idx.get(chave)
        return cols[i] if i is not None else ""

    col_conv = _col_nome("conversion")
    col_lme = _col_nome("lme_usd_t")
    col_rot = _col_nome("rotterdam_usd_t")
    col_rot_brl = _col_nome("rotterdam_brl_kg")
    col_mid = _col_nome("midwest_usd_t")
    col_mid_brl = _col_nome("midwest_brl_kg")

    def val(row, chave):
        i = idx.get(chave)
        if i is None or i >= len(row):
            return None
        return row[i]

    registros = []
    for _, linha in raw.iloc[d0:].iterrows():
        row = linha.tolist()
        if idx["data"] is None:
            continue
        data = _data(val(linha, "data"))
        if data is None:
            continue
        forn = val(linha, "fornecedor")
        fornecedor = "" if forn is None or (isinstance(forn, float) and pd.isna(forn)) else str(forn).strip()
        if not fornecedor:
            continue

        def txt(chave):
            v = val(linha, chave)
            if v is None or (isinstance(v, float) and pd.isna(v)):
                return None
            s = str(v).strip()
            return None if s in ("", "-", "--", "nan") else s

        cambio = _num(val(linha, "cambio"))
        # descarta cambio irreal (ex.: 1.0 nas abas antigas da CSA), que
        # corromperia a conversao US$/R$ dos precos
        if cambio is not None and not (2.0 <= cambio <= 15.0):
            cambio = None
        fob = _num(val(linha, "fob_usd"))
        net = _num(val(linha, "net_brl"))
        preco_brl = _num(val(linha, "preco_brl"))
        if preco_brl is None:
            preco_brl = net
        preco_usd = fob
        if preco_usd is None:
            preco_usd = _num(val(linha, "valor_usd_kg"))
        if preco_usd is None and preco_brl is not None and cambio:
            preco_usd = round(preco_brl / cambio, 4)

        # ---- componentes da composicao de preco (normalizados para US$/kg) ----
        conv_v = _num(val(linha, "conversion"))
        lme_v = _num(val(linha, "lme_usd_t"))
        rot_v = _num(val(linha, "rotterdam_usd_t"))
        rot_c = col_rot
        if rot_v is None:
            rv = _num(val(linha, "rotterdam_brl_kg"))
            if rv is not None:
                rot_v, rot_c = rv, col_rot_brl
        mid_v = _num(val(linha, "midwest_usd_t"))
        mid_c = col_mid
        if mid_v is None:
            mv = _num(val(linha, "midwest_brl_kg"))
            if mv is not None:
                mid_v, mid_c = mv, col_mid_brl

        conv_usd = _usd_kg(conv_v, col_conv, cambio)
        # descarta conversion negativa ou absurda (ex.: -149629 no BD da Hongbo)
        if conv_usd is not None and not (0.0 < conv_usd <= 20.0):
            conv_usd, conv_v = None, None
        lme_usd = _usd_kg(lme_v, col_lme, cambio)
        rot_usd = _premio_usd_kg(rot_v, rot_c, cambio)
        mid_usd = _premio_usd_kg(mid_v, mid_c, cambio)
        # sanidade do LME: fora de ~1,0-12,0 US$/kg a leitura e descartada
        # (unidade trocada); a composicao deriva o LME do preco quando faltar
        if lme_usd is not None and not (1.0 <= lme_usd <= 12.0):
            lme_usd = None
        prem_usd, prem_fonte = None, None
        if rot_usd is not None:
            prem_usd, prem_fonte = rot_usd, "Rotterdam"
        elif mid_usd is not None:
            prem_usd, prem_fonte = mid_usd, "MidWest"

        liga = txt("liga")
        esp = txt("espessura")
        end_use = txt("end_use")
        di = txt("diametro")
        partes = [p for p in [end_use, liga, (esp + ("" if not esp else "")) if esp else None, (("Ø " + di) if di else None)] if p]
        item_label = " ".join(partes) if partes else (liga or fornecedor)

        registros.append({
            "tipo": None,  # preenchido depois
            "aba": aba,
            "data": data,
            "gca": txt("gca"),
            "fornecedor": fornecedor,
            "pais": txt("pais"),
            "porto": txt("porto"),
            "liga": liga,
            "espessura": esp,
            "largura": txt("largura"),
            "comprimento": txt("comprimento"),
            "diametro": di,
            "end_use": end_use,
            "tipo_item": txt("tipo_item"),
            "conversion": conv_v,
            "conv_usd_kg": conv_usd,
            "lme_usd_kg": lme_usd,
            "prem_usd_kg": prem_usd,
            "prem_fonte": prem_fonte,
            "frete": _num(val(linha, "frete")),
            "cambio": cambio,
            "preco_brl_kg": preco_brl,
            "preco_usd_kg": preco_usd,
            "net_brl_kg": net,
            "cond_pgto": txt("cond_pgto"),
            "moq": txt("moq"),
            "lead_time": txt("lead"),
            "validade": _data(val(linha, "validade")),
            "periodo": txt("periodo"),
            "lme_usd_t": (lme_usd * 1000.0) if lme_usd is not None else None,
            "lme_brl_kg": _num(val(linha, "lme_brl_kg")),
            "rotterdam_usd_t": (rot_usd * 1000.0) if rot_usd is not None else None,
            "rotterdam_brl_kg": _num(val(linha, "rotterdam_brl_kg")),
            "midwest_usd_t": (mid_usd * 1000.0) if mid_usd is not None else None,
            "midwest_brl_kg": _num(val(linha, "midwest_brl_kg")),
            "lingote_brl_kg": _num(val(linha, "lingote_brl")),
            "item_label": item_label,
        })
    return registros


def carregar_bds():
    registros = []
    for nome_arq in sorted(os.listdir(RAIZ)):
        if nome_arq.startswith("~$"):
            continue
        chave = normaliza(nome_arq)
        if chave not in MAPA_BD:
            continue
        tipo, abas = MAPA_BD[chave]
        path = os.path.join(RAIZ, nome_arq)
        for aba, h1, h2, d0 in abas:
            try:
                regs = _ler_aba(path, aba, h1, h2, d0)
                for r in regs:
                    r["tipo"] = tipo
                    r["arquivo"] = nome_arq
                registros.extend(regs)
            except Exception as e:
                print(f"[aviso] falha ao ler {nome_arq} / {aba}: {e}")
    _completa_estoque_brl(registros)
    registros.sort(key=lambda r: (r["tipo"], r["data"]))
    for i, r in enumerate(registros):
        r["id"] = i
    return registros


def _mes_num(ym):
    return int(ym[:4]) * 12 + int(ym[5:7])


def _completa_estoque_brl(registros):
    """Garante o valor de estoque em R$/kg em todos os registros.

    Usa a coluna "Valor de estoque R$/kg" do BD quando existir; caso contrario
    converte o preco ja normalizado em US$/kg pelo cambio do periodo (cambio da
    propria linha ou, na falta, a mediana do mes entre todos os BDs)."""
    import statistics
    from collections import defaultdict
    por_mes = defaultdict(list)
    for r in registros:
        c = r.get("cambio")
        if c and 2.0 <= c <= 15.0:
            por_mes[r["data"][:7]].append(c)
    ref = {m: statistics.median(v) for m, v in por_mes.items()}
    if not ref:
        return
    meses = sorted(ref)
    geral = statistics.median([v for vs in por_mes.values() for v in vs])

    def cambio_ref(m):
        if m in ref:
            return ref[m]
        i = bisect.bisect_left(meses, m)
        opcoes = []
        if i < len(meses):
            opcoes.append(meses[i])
        if i > 0:
            opcoes.append(meses[i - 1])
        if not opcoes:
            return geral
        return ref[min(opcoes, key=lambda x: abs(_mes_num(x) - _mes_num(m)))]

    for r in registros:
        if r.get("preco_brl_kg") is not None:
            continue
        usd = r.get("preco_usd_kg")
        if usd is None:
            continue
        cam = r.get("cambio")
        if not (cam and 2.0 <= cam <= 15.0):
            cam = cambio_ref(r["data"][:7])
        r["preco_brl_kg"] = round(usd * cam, 4)


def _distintos(regs, campo):
    """Valores distintos de um campo, deduplicados sem diferenciar acentos/caixa
    (mantem a primeira forma encontrada como rotulo)."""
    vistos = {}
    for r in regs:
        v = r.get(campo)
        if not v:
            continue
        k = normaliza(v)
        if k not in vistos:
            vistos[k] = v
    return [vistos[k] for k in sorted(vistos)]


def montar_resumo(registros):
    resumo = {}
    for tipo in TIPOS_ORDEM:
        regs = [r for r in registros if r["tipo"] == tipo]
        itens = sorted({r["item_label"] for r in regs if r["item_label"]})
        forns = sorted({r["fornecedor"] for r in regs if r["fornecedor"]})
        datas = [r["data"] for r in regs if r["data"]]
        resumo[tipo] = {
            "n_registros": len(regs),
            "itens": itens,
            "fornecedores": forns,
            "end_uses": _distintos(regs, "end_use"),
            "ligas": _distintos(regs, "liga"),
            "espessuras": _distintos(regs, "espessura"),
            "periodo": [min(datas), max(datas)] if datas else None,
        }
    return resumo


# ---------------------------------------------------------------------------
# Fornecedores homologados
# ---------------------------------------------------------------------------
# Cada grupo tem um tipo de "origem" (Nacional/Importado) e a lista de
# fornecedores homologados. "tipos" restringe em quais bases (Chapas, Folhas,
# Extrudados, CSA) os registros sao procurados. "padroes" sao sequencias de
# palavras (normalizadas) usadas para identificar o fornecedor nos BDs.
HOMOLOGADOS = [
    {"id": "chapas_nacionais", "material": "Chapas", "subgrupo": "Fornecedores Nacionais",
     "origem": "Nacional", "tipos": ["Folhas", "Chapas"], "fornecedores": [
        {"nome": "MultiAços", "padroes": ["multiacos"]},
        {"nome": "Almax", "padroes": ["almax"], "nao": ["matriz"]},
        {"nome": "Matriz", "padroes": ["matriz"]},
        {"nome": "Shockmetais", "padroes": ["shock"]},
        {"nome": "Domínio", "padroes": ["dominio"]},
     ]},
    {"id": "chapas_importados", "material": "Chapas", "subgrupo": "Materiais Importados",
     "origem": "Importado", "tipos": ["Chapas"], "fornecedores": [
        {"nome": "Rapuso - Alnan", "padroes": ["rapuso alnan"]},
        {"nome": "Alnan", "padroes": ["alnan"]},
        {"nome": "Rapuso", "padroes": ["rapuso"]},
        {"nome": "ALG", "padroes": ["alg"]},
     ]},
    {"id": "extrudados_nacionais", "material": "Extrudados", "subgrupo": "Nacionais",
     "origem": "Nacional", "tipos": ["Extrudados"], "fornecedores": [
        {"nome": "Altref", "padroes": ["altref"]},
        {"nome": "Portal", "padroes": ["portal"]},
        {"nome": "Alumax", "padroes": ["alumax"]},
        {"nome": "Hydro", "padroes": ["hydro"]},
        {"nome": "Tesla", "padroes": ["tesla"]},
        {"nome": "Extrutech", "padroes": ["extrutech"]},
        {"nome": "Domínio", "padroes": ["dominio"]},
     ]},
    {"id": "folhas_nacionais", "material": "Folhas", "subgrupo": "Nacionais",
     "origem": "Nacional", "tipos": ["Folhas"], "fornecedores": [
        {"nome": "CBA", "padroes": ["cba"]},
        {"nome": "Novelis", "padroes": ["novelis"]},
     ]},
    {"id": "folhas_importadas", "material": "Folhas", "subgrupo": "Importadas",
     "origem": "Importado", "tipos": ["Folhas"], "fornecedores": [
        {"nome": "DS-Tai", "padroes": ["ds tai"]},
        {"nome": "Longding", "padroes": ["longding"]},
        {"nome": "Chiripal", "padroes": ["chiripal"]},
        {"nome": "Longyin", "padroes": ["longyin"]},
        {"nome": "Hontron", "padroes": ["hontron"]},
        {"nome": "Hemei", "padroes": ["hemei"]},
     ]},
    {"id": "csa_sanzhong", "material": "CSA", "subgrupo": "Sanzhong",
     "origem": "Importado", "tipos": ["CSA"], "fornecedores": [
        {"nome": "Sanzhong", "padroes": ["sanzhong"]},
     ]},
]


def _tokens(s):
    return [t for t in re.split(r"[^a-z0-9]+", normaliza(s)) if t]


def _bate(no_tokens, padrao):
    """Verifica se a sequencia de palavras 'padrao' aparece em 'no_tokens'."""
    pt = padrao.split()
    if not pt:
        return False
    for i in range(len(no_tokens) - len(pt) + 1):
        if no_tokens[i:i + len(pt)] == pt:
            return True
    return False


def _classificar_fornecedor(r):
    """Retorna (grupo, fornecedor_def) ao qual o registro pertence."""
    toks = _tokens(r["fornecedor"])
    for g in HOMOLOGADOS:
        if r["tipo"] not in g["tipos"]:
            continue
        for f in g["fornecedores"]:
            if f.get("nao") and any(_bate(toks, p) for p in f["nao"]):
                continue
            if any(_bate(toks, p) for p in f["padroes"]):
                return g, f
    return None, None


def _composicao(r, origem):
    """Componentes da composicao do preco (US$/kg) para um registro.

    Importado -> LME + Conversion.  Nacional -> LME + Premio + Conversion.
    Quando o LME nao vem explicito no BD, ele e derivado do preco cotado.
    """
    preco = r.get("preco_usd_kg")
    conv = r.get("conv_usd_kg")
    if preco is None or conv is None:
        return None
    prem = r.get("prem_usd_kg") if origem == "Nacional" else None
    prem_fonte = r.get("prem_fonte") if origem == "Nacional" else None
    lme = r.get("lme_usd_kg")
    p = prem if prem is not None else 0.0
    if lme is None:
        lme = preco - conv - p
    return {"preco": preco, "conversion": conv, "lme": lme,
            "premio": p, "premio_fonte": prem_fonte}


def _media(vals):
    vals = [v for v in vals if v is not None]
    return sum(vals) / len(vals) if vals else None


def homologados_json(registros):
    # atribui cada registro a no maximo um fornecedor homologado
    atrib = {}
    for r in registros:
        g, f = _classificar_fornecedor(r)
        if g is not None:
            atrib[id(r)] = (g["id"], f["nome"])

    grupos_out = []
    for g in HOMOLOGADOS:
        forns_out = []
        for f in g["fornecedores"]:
            regs = [r for r in registros if atrib.get(id(r)) == (g["id"], f["nome"])]
            regs.sort(key=lambda r: r["data"])
            por_mes = {}
            for r in regs:
                m = r["data"][:7]
                d = por_mes.get(m)
                if d is None:
                    d = por_mes[m] = {"preco": [], "brl": [], "conversion": [], "lme": [],
                                      "premio": [], "fonte": None, "cond": None}
                c = _composicao(r, g["origem"])
                if c:
                    d["preco"].append(c["preco"])
                    d["conversion"].append(c["conversion"])
                    d["lme"].append(c["lme"])
                    d["premio"].append(c["premio"])
                    if c["premio_fonte"]:
                        d["fonte"] = c["premio_fonte"]
                if r.get("preco_brl_kg") is not None:
                    d["brl"].append(r["preco_brl_kg"])
                if r.get("cond_pgto"):
                    d["cond"] = r["cond_pgto"]
            historico = []
            for m in sorted(por_mes):
                d = por_mes[m]
                historico.append({
                    "mes": m,
                    "preco": _media(d["preco"]),
                    "preco_brl": _media(d["brl"]),
                    "conversion": _media(d["conversion"]),
                    "lme": _media(d["lme"]),
                    "premio": _media(d["premio"]),
                    "premio_fonte": d["fonte"],
                    "cond_pgto": d["cond"],
                })
            if not historico:
                forns_out.append({
                    "nome": f["nome"], "material": g["material"], "origem": g["origem"],
                    "n_registros": 0, "periodo": None, "atual": None,
                    "anterior": None, "variacao_pct": None, "historico": [],
                })
                continue
            atual = historico[-1]
            anterior = historico[-2] if len(historico) >= 2 else None
            var = None
            base = atual["preco"] if atual["preco"] is not None else atual["preco_brl"]
            base_ant = (anterior["preco"] if anterior and anterior["preco"] is not None
                        else (anterior["preco_brl"] if anterior else None))
            if base is not None and base_ant:
                var = (base - base_ant) / base_ant * 100.0
            forns_out.append({
                "nome": f["nome"], "material": g["material"], "origem": g["origem"],
                "n_registros": len(regs),
                "periodo": [regs[0]["data"], regs[-1]["data"]],
                "atual": atual, "anterior": anterior, "variacao_pct": var,
                "historico": historico,
            })
        grupos_out.append({
            "id": g["id"], "material": g["material"], "subgrupo": g["subgrupo"],
            "origem": g["origem"], "fornecedores": forns_out,
        })
    return {"gerado_em": time.strftime("%Y-%m-%d %H:%M:%S"), "grupos": grupos_out}


# ---------------------------------------------------------------------------
# Planilhas externas (LME / SMM / MidWest / Rotterdam)
# ---------------------------------------------------------------------------
def _ler_externo(path):
    """Le uma planilha com colunas Data e Valor (uma linha por data)."""
    try:
        if path.lower().endswith(".csv"):
            raw = pd.read_csv(path, header=None, dtype=object, sep=None, engine="python")
        else:
            raw = pd.read_excel(path, sheet_name=0, header=None, dtype=object)
    except Exception as e:
        print(f"[aviso] externo {os.path.basename(path)}: {e}")
        return []
    # tenta achar a linha de cabecalho (contem 'data' e 'valor'/'preco'/'price')
    hrow, col_data, col_valor = None, 0, 1
    for i in range(min(10, len(raw))):
        linha = [normaliza(x) for x in raw.iloc[i].tolist()]
        cd = next((j for j, c in enumerate(linha) if c in ("data", "mes", "mês", "date")), None)
        cv = next((j for j, c in enumerate(linha) if any(p in c for p in ("valor", "preco", "preço", "price", "cotacao", "cotação", "us$", "$/t", "usd"))), None)
        if cd is not None and cv is not None and cd != cv:
            hrow, col_data, col_valor = i, cd, cv
            break
    inicio = hrow + 1 if hrow is not None else 0
    saida = []
    for _, linha in raw.iloc[inicio:].iterrows():
        row = linha.tolist()
        if col_data >= len(row):
            continue
        d = _data(row[col_data])
        if d is None:
            continue
        v = _num(row[col_valor]) if col_valor < len(row) else None
        if v is None:
            continue
        saida.append({"data": d, "valor": v})
    return saida


def carregar_externos():
    if not os.path.isdir(FONTES):
        os.makedirs(FONTES, exist_ok=True)
    resultado = {}
    for fn in sorted(os.listdir(FONTES)):
        if fn.startswith("~$"):
            continue
        if not fn.lower().endswith((".xlsx", ".xlsm", ".xls", ".csv")):
            continue
        nome = normaliza(fn)
        if "lme" in nome:
            chave = "LME"
        elif "smm" in nome:
            chave = "SMM"
        elif "midwest" in nome or "mwpdu" in nome:
            chave = "MidWest"
        elif "rotterd" in nome:
            chave = "Rotterdam"
        else:
            chave = os.path.splitext(fn)[0]
        serie = _ler_externo(os.path.join(FONTES, fn))
        if serie:
            resultado[chave] = {"arquivo": fn, "serie": serie}
    return resultado


# ---------------------------------------------------------------------------
# Cache
# ---------------------------------------------------------------------------
_cache = {"dados": None, "ts": 0, "externos": None, "externos_ts": 0,
          "homologados": None}
_lock = threading.RLock()


def dados_json(forcar=False):
    with _lock:
        if forcar or _cache["dados"] is None:
            regs = carregar_bds()
            _cache["dados"] = {
                "gerado_em": time.strftime("%Y-%m-%d %H:%M:%S"),
                "tipos": TIPOS_ORDEM,
                "resumo": montar_resumo(regs),
                "registros": regs,
            }
            _cache["homologados"] = None  # invalida ao recarregar os BDs
            _cache["ts"] = time.time()
        return _cache["dados"]


def homologados_cache(forcar=False):
    with _lock:
        dados_json()  # garante BDs carregados
        if forcar:
            _cache["homologados"] = None
        if _cache["homologados"] is None:
            _cache["homologados"] = homologados_json(_cache["dados"]["registros"])
        return _cache["homologados"]


def externos_json(forcar=False):
    with _lock:
        if forcar or _cache["externos"] is None or (time.time() - _cache["externos_ts"]) > 30:
            _cache["externos"] = carregar_externos()
            _cache["externos_ts"] = time.time()
        return _cache["externos"]


# ---------------------------------------------------------------------------
# Dolar em tempo real
# ---------------------------------------------------------------------------
_dolar = {"json": None, "ts": 0}
_dolar_lock = threading.Lock()


def _http_json(url, timeout=8):
    req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return json.loads(resp.read().decode("utf-8"))


def cotacao_dolar():
    with _dolar_lock:
        if _dolar["json"] is not None and (time.time() - _dolar["ts"]) < 30:
            return _dolar["json"]
        info = {"fonte": None, "bid": None, "ask": None, "pct": None, "hora": None, "erro": None}
        # 1) AwesomeAPI (Ptax/mercado)
        try:
            j = _http_json("https://economia.awesomeapi.com.br/last/USD-BRL")
            d = j.get("USDBRL", {})
            info.update({
                "fonte": "AwesomeAPI",
                "bid": _num(d.get("bid")),
                "ask": _num(d.get("ask")),
                "pct": _num(d.get("pctChange")),
                "hora": d.get("create_date"),
            })
        except Exception as e1:
            info["erro"] = str(e1)
            # 2) open.er-api.com (fallback sem chave)
            try:
                j = _http_json("https://open.er-api.com/v6/latest/USD")
                v = (j.get("rates") or {}).get("BRL")
                info.update({
                    "fonte": "open.er-api",
                    "bid": _num(v),
                    "ask": _num(v),
                    "hora": j.get("time_last_update_utc"),
                    "erro": None,
                })
            except Exception as e2:
                info["erro"] = f"{e1} | {e2}"
        _dolar["json"] = info
        _dolar["ts"] = time.time()
        return info


def _historico_awesome(dias):
    """Historico diario do dolar pela AwesomeAPI (cotacoes de fechamento)."""
    n = max(1, min(int(dias), 360))  # a API limita a 360 dias
    url = f"https://economia.awesomeapi.com.br/json/daily/USD-BRL/{n}"
    dados = _http_json(url)
    serie = []
    for d in dados or []:
        ts = _num(d.get("timestamp"))
        bid = _num(d.get("bid"))
        ask = _num(d.get("ask"))
        if not ts:
            continue
        dt = time.strftime("%Y-%m-%d", time.gmtime(ts))
        v = ((bid + ask) / 2.0) if (bid and ask) else (bid or ask)
        if v:
            serie.append({"data": dt, "valor": v})
    serie.sort(key=lambda x: x["data"])  # a API retorna do mais recente p/ o mais antigo
    return serie


def _historico_bcb(dias):
    """Fallback: Ptax (BCB) serie 1."""
    from datetime import date, timedelta
    fim = date.today()
    ini = fim - timedelta(days=dias)
    url = ("https://api.bcb.gov.br/dados/serie/bcdo1/dados?formato=json"
           f"&dataInicial={ini.strftime('%d/%m/%Y')}&dataFinal={fim.strftime('%d/%m/%Y')}")
    dados = _http_json(url)
    serie = []
    for d in dados or []:
        dt = _data(d.get("data"))
        v = _num(d.get("valor"))
        if dt and v:
            serie.append({"data": dt, "valor": v})
    return serie


def historico_dolar(dias=90):
    """Historico diario do dolar para o mini-grafico (AwesomeAPI; BCB como plano B)."""
    erros = []
    for fonte, fn in (("AwesomeAPI", _historico_awesome), ("BCB", _historico_bcb)):
        try:
            serie = fn(dias)
            if serie:
                return {"fonte": fonte, "serie": serie}
            erros.append(f"{fonte}: vazio")
        except Exception as e:
            erros.append(f"{fonte}: {e}")
    return {"serie": [], "erro": " | ".join(erros)}


# ---------------------------------------------------------------------------
# Servidor HTTP
# ---------------------------------------------------------------------------
class Handler(SimpleHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=WEB, **kwargs)

    def log_message(self, fmt, *args):
        pass

    def end_headers(self):
        # evita cache dos arquivos estaticos (HTML/JS/CSS sempre frescos no navegador)
        if not getattr(self, "_sem_cache", False):
            self.send_header("Cache-Control", "no-store, no-cache, must-revalidate")
            self.send_header("Pragma", "no-cache")
            self.send_header("Expires", "0")
        super().end_headers()

    def _json(self, obj, status=200):
        self._sem_cache = True
        corpo = json.dumps(obj, ensure_ascii=False, default=str).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(corpo)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(corpo)

    def do_GET(self):
        from urllib.parse import urlparse, parse_qs
        u = urlparse(self.path)
        rota = u.path
        q = parse_qs(u.query)
        try:
            if rota == "/api/dados":
                self._json(dados_json(forcar="reload" in q))
            elif rota == "/api/homologados":
                self._json(homologados_cache(forcar="reload" in q))
            elif rota == "/api/externos":
                self._json(externos_json(forcar="reload" in q))
            elif rota == "/api/dolar":
                self._json(cotacao_dolar())
            elif rota == "/api/dolar/historico":
                self._json(historico_dolar(int(q.get("dias", ["90"])[0])))
            elif rota in ("/", ""):
                self.path = "/index.html"
                super().do_GET()
            else:
                super().do_GET()
        except Exception as e:
            self._json({"erro": str(e)}, 500)


class Servidor(ThreadingHTTPServer):
    daemon_threads = True

    def handle_error(self, request, client_address):
        # ignora cancelamentos de conexao do navegador (nao sao erros reais)
        exc = sys.exc_info()[1]
        if isinstance(exc, (ConnectionResetError, ConnectionAbortedError, BrokenPipeError)):
            return
        super().handle_error(request, client_address)


def main():
    os.makedirs(FONTES, exist_ok=True)
    print("=" * 60)
    print("  Dashboard de Cotações - Kaiani")
    print("  Pasta raiz dos BDs :", RAIZ)
    print("  Planilhas externas :", FONTES)
    print("  Painel             : http://localhost:%d" % PORTA)
    print("=" * 60)
    print("Pressione Ctrl+C para encerrar.\n")
    srv = Servidor(("127.0.0.1", PORTA), Handler)
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        print("\nEncerrado.")
        srv.shutdown()


if __name__ == "__main__":
    main()
