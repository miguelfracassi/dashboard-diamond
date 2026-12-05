# -*- coding: utf-8 -*-
# pip install -U discord.py aiohttp
"""
Diamond Sistema - bot do painel https://diamondbot.dsh.cordbots.fun
Execute com:  python main.py
Requer Python 3.11+ e discord.py 2.6 ou superior (Components V2).
"""

import asyncio
import hashlib
import json
import logging
import re
import sys
import time
import traceback
import unicodedata
from collections import deque
from datetime import datetime, timedelta, timezone
from typing import Optional
from urllib.parse import quote, unquote

import aiohttp
import discord
from discord import app_commands
from discord.ext import commands, tasks

# ============================================================
# CONSTANTES (edite aqui)
# ============================================================
TOKEN = "MTU0MzQ1MjA5MTgwNzE3ODk4Mg.GWIBxJ.tn1R1Ve34LqFhYgGTWrSSSrZzfXRGJ7kxSYhQM"
SITE_URL = "https://diamondbot.dsh.cordbots.fun"
API_KEY = "sk_live_319ea5d9aab323440a141a1e"   # gerada na página /api do painel
GUILD_ID = 1345881147829260399                   # servidor Diamond Studios
POLL_SECONDS = 3
HEARTBEAT_SECONDS = 30
CONFIG_SECONDS = 60
MAX_TICKETS_POR_USUARIO = 3
# Sem a intent message_content (privilegiada) a transcrição só terá o texto do próprio bot.
# Se ativar aqui, habilite também "Message Content Intent" no Developer Portal.
INTENT_MESSAGE_CONTENT = False

# ============================================================
# LOG, FUSO E CONSTANTES INTERNAS
# ============================================================
logging.basicConfig(level=logging.INFO, format="%(asctime)s [%(levelname)s] %(message)s", datefmt="%d/%m/%Y %H:%M:%S")
logging.getLogger("discord").setLevel(logging.WARNING)
log = logging.getLogger("diamond")

try:
    from zoneinfo import ZoneInfo
    TZ = ZoneInfo("America/Sao_Paulo")
except Exception:  # sem tzdata (Windows): UTC-3 fixo
    TZ = timezone(timedelta(hours=-3))

GUILD_OBJ = discord.Object(id=GUILD_ID)
NO_MENTIONS = discord.AllowedMentions.none()
TICKET_MENTIONS = discord.AllowedMentions(everyone=False, users=True, roles=True)
STYLE_MAP = {
    "pri": discord.ButtonStyle.primary,
    "sec": discord.ButtonStyle.secondary,
    "suc": discord.ButtonStyle.success,
    "dan": discord.ButtonStyle.danger,
}
DEFAULT_508 = "Você não tem permissão para usar este botão. (Erro 508)"
GENERIC_ERROR = "Ocorreu um erro inesperado. Tente novamente em instantes."
DEFAULT_PANEL_ATT = {"format": "embed", "title": "Central de Atendimento", "description": "Selecione uma categoria abaixo para abrir um ticket.", "no_color": True}
DEFAULT_PANEL_SHOP = {"format": "embed", "title": "Loja", "description": "Selecione um produto abaixo para iniciar sua compra.", "no_color": True}
DEFAULT_TICKET_MSG = {
    "format": "embed",
    "title": "Ticket #{id-do-ticket}",
    "description": "{quem-abriu}, descreva sua solicitação.\n\n**Categoria:** {categoria}\n**Motivo:** {motivo}\n**Atendente:** {atendente-que-atendeu}",
    "footer": "{servidor} • {data-e-hora}",
    "no_color": True,
}


# ============================================================
# ESTADO GLOBAL
# ============================================================
class State:
    def __init__(self):
        self.cfg: dict = {}
        self.cfg_hash = ""
        self.site_ok = False
        self.last_401 = False
        self.started = time.time()
        self.commands_total = 0
        self.messages_sent = 0
        self.events_total = 0
        self.presence_key = None
        self.claimed: dict[int, int] = {}
        self.paid: set[int] = set()
        self.done_jobs = deque(maxlen=500)
        self.inflight: set[str] = set()


state = State()
bg_tasks: set = set()
outbox: asyncio.Queue = asyncio.Queue(maxsize=1000)


def bg(coro, name="tarefa"):
    """Executa uma corrotina em segundo plano sem travar o handler."""
    t = asyncio.create_task(coro)
    bg_tasks.add(t)

    def _done(task):
        bg_tasks.discard(task)
        if not task.cancelled() and task.exception():
            log.warning("Falha em %s: %s", name, task.exception())

    t.add_done_callback(_done)
    return t


# ============================================================
# CLIENTE HTTP (API DO SITE)
# ============================================================
class Api:
    def __init__(self):
        self.session: Optional[aiohttp.ClientSession] = None

    async def start(self):
        self.session = aiohttp.ClientSession(headers={
            "Authorization": f"Bearer {API_KEY}",
            "Content-Type": "application/json",
            "Accept": "application/json",
        })

    async def close(self):
        if self.session and not self.session.closed:
            await self.session.close()

    async def call(self, method, path, body=None, retries=3, timeout=20):
        """Retorna (ok, dados, vale_tentar_de_novo)."""
        url = SITE_URL.rstrip("/") + path
        for attempt in range(1, retries + 1):
            try:
                async with self.session.request(method, url, json=body, timeout=aiohttp.ClientTimeout(total=timeout)) as r:
                    if r.status == 401:
                        if not state.last_401:
                            log.error("O site respondeu 401: chave de API inválida. Gere outra na página /api do painel.")
                        state.last_401 = True
                        state.site_ok = False
                        return False, None, True
                    if r.status >= 500 or r.status == 429:
                        raise RuntimeError(f"HTTP {r.status}")
                    if r.status >= 400:
                        log.warning("O site recusou %s %s (HTTP %s)", method, path, r.status)
                        return False, None, False
                    state.last_401 = False
                    state.site_ok = True
                    try:
                        data = await r.json(content_type=None)
                    except Exception:
                        data = {}
                    return True, (data if data is not None else {}), False
            except (aiohttp.ClientError, asyncio.TimeoutError, RuntimeError) as e:
                state.site_ok = False
                if attempt < retries:
                    await asyncio.sleep(min(2 ** attempt, 10))
                else:
                    log.warning("Site indisponível em %s %s (%s)", method, path, type(e).__name__)
        return False, None, True

    async def json(self, method, path, body=None, retries=3, timeout=20):
        ok, data, _ = await self.call(method, path, body, retries, timeout)
        return data if ok else None


api = Api()


def enqueue(method, path, body=None, attempts=0):
    """Envio com nova tentativa em segundo plano (eventos, vendas, patches, acks)."""
    try:
        outbox.put_nowait((method, path, body, attempts))
    except asyncio.QueueFull:
        log.warning("Fila de envio cheia; descartando %s %s", method, path)


async def outbox_worker():
    while True:
        method, path, body, attempts = await outbox.get()
        try:
            ok, _, retry = await api.call(method, path, body, retries=2)
            if not ok and retry and attempts < 5:
                await asyncio.sleep(10)
                enqueue(method, path, body, attempts + 1)
        except Exception as e:
            log.warning("Falha na fila de envio: %s", e)


def mod_on(name):
    m = state.cfg.get("modules")
    return bool(m.get(name, True)) if isinstance(m, dict) else True


def emit(type_, data=None):
    if not mod_on("logs") and type_ not in ("error", "sale_confirmed"):
        return
    state.events_total += 1
    enqueue("POST", "/api/events", {"type": type_, "ts": datetime.now(timezone.utc).isoformat(), "data": data or {}})


def report_error(where, exc):
    log.error("Erro em %s: %s", where, exc, exc_info=exc if isinstance(exc, BaseException) else None)
    emit("error", {"where": where, "error": f"{type(exc).__name__}: {exc}"[:500]})


# ============================================================
# UTILITÁRIOS
# ============================================================
def fill(text, vars):
    """Troca {placeholders} em uma passada só."""
    if not text:
        return ""
    return re.sub(r"\{([^{}\n]+)\}", lambda m: str(vars.get(m.group(1), m.group(0))), str(text))


def parse_color(s):
    try:
        return discord.Colour(int(str(s).strip().lstrip("#"), 16))
    except Exception:
        return None


def safe_emoji(e):
    if not e or not isinstance(e, str):
        return None
    e = e.strip()
    if re.fullmatch(r"<a?:\w+:\d+>", e):
        return e
    if any(ord(c) > 127 for c in e) and not e.isalnum():
        return e
    return None


def san_id(s):
    return re.sub(r"[^A-Za-z0-9_\-]", "", str(s))[:40] or "x"


def unaccent(s):
    return unicodedata.normalize("NFKD", s).encode("ascii", "ignore").decode()


def now_sp(ts=None):
    dt = datetime.fromtimestamp(ts, TZ) if ts else datetime.now(TZ)
    return dt.strftime("%d/%m/%Y %H:%M")


def money(cur, value):
    v = str(value if value is not None else "").strip()
    if cur == "rb":
        return f"{v} Robux"
    return v if v.upper().startswith("R$") else f"R$ {v}"


def ptype_label(t):
    return {"uma_vez": "Uma vez", "para_sempre": "Para sempre"}.get(t, str(t or "Preço"))


def chunks(seq, n):
    return [seq[i:i + n] for i in range(0, len(seq), n)]


def split_text(text, n=1900):
    text = str(text)
    return [text[i:i + n] for i in range(0, len(text), n)] or [""]


def clean(kw):
    return {k: v for k, v in kw.items() if v is not None}


def has_role(member, role_id):
    if not role_id:
        return True
    return isinstance(member, discord.Member) and any(str(r.id) == str(role_id) for r in member.roles)


def get_guild():
    return bot.get_guild(GUILD_ID)


def fmt_uptime(sec):
    sec = int(sec)
    d, r = divmod(sec, 86400)
    h, r = divmod(r, 3600)
    m, s = divmod(r, 60)
    return f"{d}d {h}h {m}m {s}s" if d else f"{h}h {m}m {s}s"


def encode_topic(info):
    """O estado do ticket fica no tópico do canal (sobrevive a reinícios)."""
    def build(i):
        return "DS|" + "|".join(f"{k}={quote(str(v), safe='')}" for k, v in i.items() if v not in ("", None))
    i = dict(info)
    t = build(i)
    while len(t) > 1000 and len(i.get("rs", "")) > 10:
        i["rs"] = i["rs"][: len(i["rs"]) // 2]
        t = build(i)
    return t[:1024]


def parse_topic(topic):
    if not topic or not topic.startswith("DS|"):
        return None
    info = {}
    for part in topic[3:].split("|"):
        if "=" in part:
            k, v = part.split("=", 1)
            info[k] = unquote(v)
    return info if info.get("op") and info.get("src") else None


def channel_name(tpl, member, cat):
    name = fill(tpl or "ticket-{quem-abriu}", {"quem-abriu": member.name, "categoria": cat, "id-do-ticket": ""})
    name = unaccent(name).lower().replace(" ", "-")
    name = re.sub(r"[^a-z0-9_\-]", "", name)
    name = re.sub(r"-{2,}", "-", name).strip("-")
    return (name or "ticket")[:100]


def count_open_tickets(guild):
    return sum(1 for c in guild.text_channels if parse_topic(c.topic))


async def reply(interaction, content=None, *, ephemeral=True, **kw):
    try:
        if interaction.response.is_done():
            await interaction.followup.send(content, ephemeral=ephemeral, **kw)
        else:
            await interaction.response.send_message(content, ephemeral=ephemeral, **kw)
    except discord.HTTPException as e:
        log.warning("Não consegui responder à interação: %s", e)


async def step_reply(interaction, content, view=None):
    """Responde uma etapa de fluxo efêmero (cria ou edita a mensagem efêmera)."""
    try:
        if interaction.response.is_done():
            await interaction.edit_original_response(content=content, view=view)
        elif interaction.message is not None and interaction.message.flags.ephemeral:
            await interaction.response.edit_message(content=content, view=view)
        elif view is not None:
            await interaction.response.send_message(content, view=view, ephemeral=True)
        else:
            await interaction.response.send_message(content, ephemeral=True)
    except discord.HTTPException as e:
        log.warning("Falha ao responder etapa: %s", e)


async def handle_error(interaction, error, where):
    original = getattr(error, "original", error)
    report_error(where, original)
    await reply(interaction, GENERIC_ERROR)


async def resolve_channel(cid):
    if not cid or not str(cid).isdigit():
        return None
    ch = bot.get_channel(int(cid))
    if ch is None:
        try:
            ch = await bot.fetch_channel(int(cid))
        except discord.HTTPException:
            return None
    return ch if hasattr(ch, "send") else None


# ============================================================
# RENDERIZAÇÃO DE <MESSAGE>
# ============================================================
def _first_image(msg, blocks):
    for b in blocks:
        if b.get("t") == "img" and b.get("u"):
            return str(b["u"])
    return str(msg.get("image") or "") or None


def build_message(msg, vars, *, buttons=None, selects=None, mention=None):
    """Converte <MESSAGE> em kwargs de envio (embed+view ou LayoutView V2)."""
    msg = msg if isinstance(msg, dict) else {}
    buttons = list(buttons or [])
    selects = list(selects or [])[:4]
    fmt = str(msg.get("format") or "embed").lower()
    title = fill(msg.get("title"), vars)
    desc = fill(msg.get("description"), vars)
    footer = fill(msg.get("footer"), vars)
    blocks = [b for b in (msg.get("blocks") or []) if isinstance(b, dict)]
    colour = None if msg.get("no_color") else parse_color(msg.get("color"))

    if fmt == "v2":
        return _build_v2(msg, vars, title, desc, footer, blocks, colour, buttons, selects, mention)

    # ---- embed ----
    embed = discord.Embed(title=title[:256] or None, colour=colour)
    parts = [desc] + [fill(b.get("x"), vars) for b in blocks if b.get("t") == "txt" and b.get("x")]
    body = "\n\n".join(p for p in parts if p)[:4096]
    embed.description = body or None
    if footer:
        embed.set_footer(text=footer[:2048])
    image = _first_image(msg, blocks)
    if image:
        embed.set_image(url=image)
    if not (title or body or footer or image):
        embed.description = "\u200b"
    view = discord.ui.View(timeout=None)
    for it in selects + buttons[:20]:
        try:
            view.add_item(it)
        except ValueError:
            break
    return {"embed": embed, "view": view if view.children else None, "content": mention}


def _build_v2(msg, vars, title, desc, footer, blocks, colour, buttons, selects, mention):
    limit = 40
    buttons = buttons[: (5 if selects else 15)]
    btn_rows = [discord.ui.ActionRow(*c) for c in chunks(buttons, 5)]
    sel_rows = [discord.ui.ActionRow(s) for s in selects]
    reserved = 1 + sum(2 for _ in sel_rows) + sum(1 + len(c) for c in chunks(buttons, 5))
    room = limit - reserved
    chars = 3800
    kids = []
    seen_img = False

    def add_text(s):
        nonlocal room, chars
        s = (s or "").strip()
        if not s or room < 1 or chars < 1:
            return
        s = s[: min(3900, chars)]
        chars -= len(s)
        room -= 1
        kids.append(discord.ui.TextDisplay(s))

    def add_block(b):
        nonlocal room, seen_img
        t = b.get("t")
        if t == "txt":
            add_text(fill(b.get("x"), vars))
        elif t == "sep" and room >= 1:
            try:
                big = int(b.get("s") or 0) > 0
            except (TypeError, ValueError):
                big = False
            kids.append(discord.ui.Separator(visible=bool(b.get("v", True)),
                                             spacing=discord.SeparatorSpacing.large if big else discord.SeparatorSpacing.small))
            room -= 1
        elif t == "img" and b.get("u") and room >= 2:
            kids.append(discord.ui.MediaGallery(discord.MediaGalleryItem(media=str(b["u"]))))
            room -= 2
            seen_img = True

    def add_main_image():
        nonlocal room
        if msg.get("image") and room >= 2:
            kids.append(discord.ui.MediaGallery(discord.MediaGalleryItem(media=str(msg["image"]))))
            room -= 2

    add_text(mention)
    parts = [p for p in (msg.get("parts") or []) if isinstance(p, dict)]
    order = msg.get("order")
    ordered = isinstance(order, list) and bool(order)
    tail = []
    if parts:
        # Ordem das partes escolhida no painel (arrastar): title, desc, footer, txt, sep, img, sel, btns
        for p in parts:
            t = p.get("t")
            if t == "title":
                add_text(f"## {title}" if title else "")
            elif t == "desc":
                add_text(desc)
            elif t == "footer":
                add_text(f"-# {footer}" if footer else "")
            elif t in ("txt", "sep", "img"):
                add_block(p)
            elif t == "sel":
                kids.extend(sel_rows)
            elif t == "btns":
                kids.extend(btn_rows)
    elif ordered:
        # Formato antigo: "title", "desc", "image", "buttons", "select", "footer" e "b0", "b1"... (blocos extras)
        used = set()
        for tok in order:
            tok = str(tok)
            if tok in used:
                continue
            used.add(tok)
            if tok == "title":
                add_text(f"## {title}" if title else "")
            elif tok == "desc":
                add_text(desc)
            elif tok == "footer":
                add_text(f"-# {footer}" if footer else "")
            elif tok == "image":
                add_main_image()
            elif tok == "buttons":
                kids.extend(btn_rows)
            elif tok == "select":
                kids.extend(sel_rows)
            elif tok[:1] == "b" and tok[1:].isdigit() and int(tok[1:]) < len(blocks):
                add_block(blocks[int(tok[1:])])
        if "select" not in used:
            kids.extend(sel_rows)
        if "buttons" not in used:
            kids.extend(btn_rows)
    else:
        add_text(f"## {title}" if title else "")
        add_text(desc)
        for b in blocks:
            add_block(b)
        if not seen_img:
            add_main_image()
        add_text(f"-# {footer}" if footer else "")
        tail = [*sel_rows, *btn_rows]
    if not kids and not tail:
        kids.append(discord.ui.TextDisplay("\u200b"))
    container = discord.ui.Container(*kids, *tail, accent_colour=colour)
    view = discord.ui.LayoutView(timeout=None)
    view.add_item(container)
    return {"view": view}


# ============================================================
# ITENS PERSISTENTES (DynamicItem)
# ============================================================
class TicketButton(discord.ui.DynamicItem[discord.ui.Button],
                   template=r"tk:(?P<action>atender|fechar|pago|custom):(?P<tid>\d+)(?::(?P<bid>[A-Za-z0-9_\-]{1,40}))?"):
    def __init__(self, action, tid, bid=None, *, label=None, style=discord.ButtonStyle.secondary, emoji=None):
        cid = f"tk:{action}:{int(tid)}" + (f":{bid}" if action == "custom" and bid else "")
        super().__init__(discord.ui.Button(label=label, style=style, emoji=emoji, custom_id=cid))
        self.action = action
        self.tid = int(tid)
        self.bid = bid if action == "custom" else None

    @classmethod
    async def from_custom_id(cls, interaction, item, match):
        return cls(match["action"], int(match["tid"]), match["bid"], label=item.label, style=item.style, emoji=item.emoji)

    async def callback(self, interaction):
        await handle_ticket_button(interaction, self)

    async def on_error(self, interaction, error):
        await handle_error(interaction, error, "botão de ticket")


class MsgSelect(discord.ui.DynamicItem[discord.ui.Select], template=r"msg:select:(?P<n>\d+)"):
    """Menu de seleção de mensagens personalizadas: o valor da opção é a resposta (até 100 caracteres)."""
    def __init__(self, n=0, *, placeholder=None, options=None):
        super().__init__(discord.ui.Select(custom_id=f"msg:select:{int(n)}", placeholder=placeholder, options=options or []))

    @classmethod
    async def from_custom_id(cls, interaction, item, match):
        return cls(int(match["n"]), placeholder=item.placeholder, options=item.options)

    async def callback(self, interaction):
        vals = (interaction.data or {}).get("values") or []
        await reply(interaction, str(vals[0]) if vals else "Nenhuma opção selecionada.")

    async def on_error(self, interaction, error):
        await handle_error(interaction, error, "menu de mensagem")


def message_selects(msg):
    s = msg.get("select") if isinstance(msg, dict) else None
    if not isinstance(s, dict):
        return []
    opts, seen = [], set()
    for i, o in enumerate((s.get("options") or [])[:25]):
        if not isinstance(o, dict) or not o.get("label"):
            continue
        label = str(o["label"])[:100]
        val = str(o.get("reply") or label)[:100]
        if val in seen:
            val = val[:96] + f"~{i:02d}"
        seen.add(val)
        opts.append(discord.SelectOption(label=label, value=val, description=str(o.get("description") or "")[:100] or None, emoji=safe_emoji(o.get("emoji"))))
    return [MsgSelect(0, placeholder=str(s.get("placeholder") or "Selecione…")[:150], options=opts)] if opts else []


class PanelSelect(discord.ui.DynamicItem[discord.ui.Select],
                  template=r"panel:select:(?P<panel>attendance|shop)(?::(?P<page>\d+))?"):
    def __init__(self, panel, page=0, *, placeholder=None, options=None):
        cid = f"panel:select:{panel}" + (f":{page}" if page else "")
        super().__init__(discord.ui.Select(custom_id=cid, placeholder=placeholder, options=options or []))
        self.panel = panel

    @classmethod
    async def from_custom_id(cls, interaction, item, match):
        return cls(match["panel"], int(match["page"] or 0), placeholder=item.placeholder, options=item.options)

    async def callback(self, interaction):
        values = (interaction.data or {}).get("values") or []
        if not values:
            return await reply(interaction, "Nenhuma opção selecionada.")
        await handle_panel_select(interaction, self.panel, str(values[0]))

    async def on_error(self, interaction, error):
        await handle_error(interaction, error, "menu de painel")


# ============================================================
# BOTÕES DE MENSAGEM E PAINÉIS
# ============================================================
def default_buttons(src):
    base = [{"id": "d_atender", "label": "Atender", "style": "suc", "action": "atender", "enabled": True}]
    if src == "shop":
        base.append({"id": "d_pago", "label": "Pagamento confirmado", "style": "suc", "action": "pago", "enabled": True})
    base.append({"id": "d_fechar", "label": "Fechar Ticket", "style": "dan", "action": "fechar", "enabled": True})
    return base


def make_button(b, tid, v, info=None, tcfg=None, guild=None):
    if not isinstance(b, dict) or not b.get("enabled", True):
        return None
    action = b.get("action") if b.get("action") in ("atender", "fechar", "pago", "custom") else "custom"
    style = STYLE_MAP.get(b.get("style"), discord.ButtonStyle.secondary)
    label = fill(b.get("label"), v)[:80] or None
    emoji = safe_emoji(b.get("emoji"))
    if not label and not emoji:
        label = "Botão"
    if action == "atender" and info and info.get("cl"):
        member = guild.get_member(int(info["cl"])) if guild else None
        name = member.display_name if member else "Atendente"
        done = fill((tcfg or {}).get("done_label") or "Atendido por: {atendente}", {**v, "atendente": name})
        return discord.ui.Button(label=done[:80], style=discord.ButtonStyle.secondary, disabled=True,
                                 custom_id=f"tk:done:{tid}:{san_id(b.get('id'))}")
    return TicketButton(action, tid, san_id(b.get("id")), label=label, style=style, emoji=emoji)


def message_buttons(msg, tid, v):
    if not isinstance(msg, dict):
        return []
    return [it for b in (msg.get("buttons") or []) if (it := make_button(b, tid, v))]


def build_panel(which, guild):
    vars = {"servidor": guild.name, "server": guild.name, "members": str(guild.member_count)}
    if which == "attendance":
        a = state.cfg.get("attendance") or {}
        sel = a.get("select") or {}
        cats = [c for c in (sel.get("categories") or []) if isinstance(c, dict) and c.get("id")]
        if not cats:
            raise PanelError("Nenhuma categoria de atendimento configurada no painel.")
        opts = [discord.SelectOption(label=str(c.get("name") or c["id"])[:100], value=str(c["id"])[:100],
                                     description=(str(c.get("description") or "")[:100] or None),
                                     emoji=safe_emoji(c.get("emoji"))) for c in cats[:25]]
        s = PanelSelect("attendance", 0, placeholder=str(sel.get("placeholder") or "Selecione uma categoria…")[:150], options=opts)
        msg = a.get("panel") or DEFAULT_PANEL_ATT
        return build_message(msg, vars, buttons=message_buttons(msg, 0, vars), selects=[s])
    sh = state.cfg.get("shop") or {}
    products = [p for p in (sh.get("products") or []) if isinstance(p, dict) and p.get("id")]
    if not products:
        raise PanelError("Nenhum produto configurado na lojinha.")
    opts = []
    for p in products[:100]:
        prices = " / ".join(f"{ptype_label(x.get('type'))}: {money(p.get('currency'), x.get('value'))}"
                            for x in (p.get("prices") or []) if isinstance(x, dict))
        desc = " | ".join(x for x in (str(p.get("category") or ""), prices) if x)
        opts.append(discord.SelectOption(label=str(p.get("name") or p["id"])[:100], value=str(p["id"])[:100], description=desc[:100] or None))
    pages = chunks(opts, 25)
    selects = [PanelSelect("shop", i, placeholder=("Selecione um produto…" if len(pages) == 1 else f"Selecione um produto ({i + 1}/{len(pages)})…"),
                           options=pg) for i, pg in enumerate(pages)]
    msg = sh.get("panel") or DEFAULT_PANEL_SHOP
    return build_message(msg, vars, buttons=message_buttons(msg, 0, vars), selects=selects)


class PanelError(ValueError):
    pass


async def reset_panel(message, panel):
    """Recoloca o menu no estado inicial (o Discord mantém a opção marcada)."""
    try:
        kw = build_panel(panel, message.guild)
        await message.edit(**kw, allowed_mentions=NO_MENTIONS)
    except Exception as e:
        log.debug("Não consegui resetar o painel: %s", e)


# ============================================================
# TICKETS
# ============================================================
def ticket_cfg(src):
    return (state.cfg.get(src) or {}).get("ticket") or {} if src in ("attendance", "shop") else {}


def ticket_vars(guild, info, tid):
    cl = info.get("cl")
    try:
        when = now_sp(int(info.get("ts") or time.time()))
    except ValueError:
        when = now_sp()
    return {
        "motivo": info.get("rs", ""), "categoria": info.get("cat", ""),
        "quem-abriu": f"<@{info['op']}>",
        "atendente-que-atendeu": f"<@{cl}>" if cl else "Ninguém ainda",
        "data-e-hora": when, "id-do-ticket": str(tid), "servidor": guild.name,
        "produto": info.get("pn", ""), "valor": info.get("vl", ""), "pagamento": info.get("pay", ""),
    }


def ticket_buttons(tcfg, info, tid, v, guild):
    raw, seen = [], set()
    for b in list((tcfg.get("message") or {}).get("buttons") or []) + list(tcfg.get("buttons") or []):
        if isinstance(b, dict) and b.get("id") not in seen:
            seen.add(b.get("id"))
            raw.append(b)
    if not raw:
        raw = default_buttons(info["src"])
    return [it for b in raw if (it := make_button(b, tid, v, info, tcfg, guild))]


def render_ticket(guild, info, tid):
    tcfg = ticket_cfg(info["src"])
    v = ticket_vars(guild, info, tid)
    items = ticket_buttons(tcfg, info, tid, v, guild)
    msg = tcfg.get("message") or DEFAULT_TICKET_MSG
    mention = " ".join(x for x in (f"<@&{info['ro']}>" if info.get("ro") else "", f"<@{info['op']}>") if x)
    return build_message(msg, v, buttons=items, mention=mention)


def find_button_def(src, action, bid):
    sources = [src] if src in ("attendance", "shop") else ["attendance", "shop"]
    for s in sources:
        tcfg = ticket_cfg(s)
        for b in list((tcfg.get("message") or {}).get("buttons") or []) + list(tcfg.get("buttons") or []):
            if isinstance(b, dict) and b.get("action") == action and (action != "custom" or san_id(b.get("id")) == bid):
                return b
    return None


def payment_embed(pay, valor):
    if pay.get("type") == "robux":
        desc = f"**Valor:** {valor}\n**ID do gamepass ou grupo:** `{pay.get('roblox_id') or 'não informado'}`"
        title = "Instruções de pagamento - Robux"
    else:
        desc = (f"**Valor:** {valor}\n**Titular:** {pay.get('holder') or 'não informado'}\n"
                f"**Tipo da chave:** {pay.get('key_type') or 'não informado'}\n**Chave:** `{pay.get('key') or 'não informada'}`")
        title = "Instruções de pagamento - PIX"
    return discord.Embed(title=title, description=desc)


async def open_ticket(guild, member, *, source, category_label, reason, name_tpl, category_id, role_id, extra=None, pay=None):
    """Cria o canal do ticket. Retorna (canal, erro)."""
    if not mod_on("tickets"):
        return None, "Módulo de tickets desativado."
    abertos = sum(1 for c in guild.text_channels if (i := parse_topic(c.topic)) and i.get("op") == str(member.id))
    if abertos >= MAX_TICKETS_POR_USUARIO:
        return None, f"Você já tem {abertos} tickets abertos (limite: {MAX_TICKETS_POR_USUARIO}). Feche um antes de abrir outro."
    info = {"op": str(member.id), "src": source, "cat": str(category_label)[:40], "rs": str(reason)[:300],
            "ro": str(role_id or ""), "ts": str(int(time.time()))}
    if extra:
        info.update(extra)
    role = guild.get_role(int(role_id)) if str(role_id or "").isdigit() else None
    parent = guild.get_channel(int(category_id)) if str(category_id or "").isdigit() else None
    if not isinstance(parent, discord.CategoryChannel):
        parent = None
    ow = {
        guild.default_role: discord.PermissionOverwrite(view_channel=False),
        member: discord.PermissionOverwrite(view_channel=True, send_messages=True, attach_files=True, read_message_history=True),
        guild.me: discord.PermissionOverwrite(view_channel=True, send_messages=True, manage_channels=True, manage_messages=True,
                                              manage_permissions=True, embed_links=True, attach_files=True, read_message_history=True),
    }
    if role:
        ow[role] = discord.PermissionOverwrite(view_channel=True, send_messages=True, attach_files=True, read_message_history=True)
    try:
        ch = await guild.create_text_channel(channel_name(name_tpl, member, category_label), category=parent, overwrites=ow,
                                             topic=encode_topic(info), reason=f"Ticket de {member} ({member.id})")
    except discord.Forbidden:
        return None, "Não tenho permissão para criar o canal do ticket. Avise a equipe."
    except discord.HTTPException as e:
        return None, f"Não consegui criar o canal do ticket (erro {e.status})."

    body = {"guild_id": str(guild.id), "channel_id": str(ch.id), "opener_id": str(member.id), "opener_tag": str(member),
            "category": str(category_label), "reason": str(reason), "source": source}
    if info.get("prod"):
        body["product_id"] = info["prod"]
    res = await api.json("POST", "/api/tickets", body, retries=3)
    if isinstance(res, dict) and str(res.get("id", "")).isdigit():
        tid = int(res["id"])
    else:
        tid = int(time.time() * 10) % 10_000_000
        log.warning("Site fora do ar: ticket usando id local #%s", tid)
    try:
        await ch.send(**clean(render_ticket(guild, info, tid)), allowed_mentions=TICKET_MENTIONS)
        state.messages_sent += 1
        if source == "shop" and pay:
            await ch.send(embed=payment_embed(pay, info.get("vl", "")), allowed_mentions=NO_MENTIONS)
            state.messages_sent += 1
    except Exception as e:
        report_error("envio da mensagem do ticket", e)
    emit("ticket_opened", {"ticket_id": tid, "channel_id": str(ch.id), "opener": {"id": str(member.id), "tag": str(member)},
                           "category": category_label, "reason": reason, "source": source, "product_id": info.get("prod")})
    log.info("Ticket #%s aberto por %s em #%s", tid, member, ch.name)
    return ch, None


async def build_transcript(ch):
    lines = []
    async for m in ch.history(limit=1000, oldest_first=True):
        text = m.content or ""
        if not text and m.embeds:
            text = "[embed] " + " ".join(filter(None, (m.embeds[0].title, m.embeds[0].description)))[:300]
        if m.attachments:
            text += " [anexos: " + ", ".join(a.filename for a in m.attachments) + "]"
        if not text.strip():
            text = "[mensagem sem texto acessível]"
        lines.append(f"[{m.created_at.astimezone(TZ).strftime('%d/%m/%Y %H:%M')}] {m.author} ({m.author.id}): {text}")
    return "\n".join(lines)


async def handle_ticket_button(interaction, item):
    action, tid, bid = item.action, item.tid, item.bid
    user, guild, ch = interaction.user, interaction.guild, interaction.channel
    info = parse_topic(ch.topic) if isinstance(ch, discord.TextChannel) else None
    src = info["src"] if info else None
    tcfg = ticket_cfg(src) if src else {}
    err508 = tcfg.get("error_508") or DEFAULT_508
    bdef = find_button_def(src, action, bid)
    role_id = str((bdef or {}).get("role_id") or "")
    if role_id and not has_role(user, role_id):
        return await reply(interaction, err508)

    if action == "custom":
        state.commands_total += 1
        emit("command_used", {"command": f"botao:{bid or 'custom'}", "user_id": str(user.id), "user_tag": str(user), "ticket_id": tid or None})
        return await reply(interaction, f"Ação **{item.item.label or 'botão'}** confirmada.")
    if not info or not tid:
        return await reply(interaction, "Este botão só funciona dentro de um ticket.")
    if not mod_on("tickets"):
        return await reply(interaction, "Módulo de tickets desativado.")
    info["id"] = str(tid)

    # ---- atender ----
    if action == "atender":
        if info.get("cl") or ch.id in state.claimed:
            quem = info.get("cl") or state.claimed.get(ch.id)
            return await reply(interaction, f"Este ticket já foi atendido por <@{quem}>.")
        state.claimed[ch.id] = user.id
        info["cl"] = str(user.id)
        await interaction.response.defer()
        bg(ch.edit(topic=encode_topic(info)), "tópico do ticket")
        await interaction.edit_original_response(**render_ticket(guild, info, tid), allowed_mentions=NO_MENTIONS)
        enqueue("PATCH", f"/api/tickets/{tid}", {"status": "claimed", "claimed_by": {"id": str(user.id), "tag": str(user)}})
        emit("ticket_claimed", {"ticket_id": tid, "channel_id": str(ch.id), "claimed_by": {"id": str(user.id), "tag": str(user)}})
        return

    # ---- fechar ----
    if action == "fechar":
        await interaction.response.send_message(f"Ticket fechado por {user.mention}. Este canal será apagado em 5 segundos.", allowed_mentions=NO_MENTIONS)
        opener = guild.get_member(int(info["op"]))
        if opener:
            try:
                await ch.set_permissions(opener, send_messages=False)
            except discord.HTTPException:
                pass
        try:
            transcript = await build_transcript(ch)
        except Exception as e:
            transcript = f"(falha ao gerar transcrição: {e})"
        enqueue("PATCH", f"/api/tickets/{tid}", {"status": "closed"})
        emit("ticket_closed", {"ticket_id": tid, "channel_id": str(ch.id), "channel_name": ch.name,
                               "closed_by": {"id": str(user.id), "tag": str(user)}, "transcript": transcript[:60000]})
        log.info("Ticket #%s fechado por %s", tid, user)
        await asyncio.sleep(5)
        try:
            await ch.delete(reason=f"Ticket #{tid} fechado por {user}")
        except discord.HTTPException as e:
            log.warning("Não consegui apagar o canal do ticket: %s", e)
        return

    # ---- pago ----
    if action == "pago":
        need = role_id or str(tcfg.get("role_id") or "")
        if need:
            if not has_role(user, need):
                return await reply(interaction, err508)
        elif not user.guild_permissions.manage_guild:
            return await reply(interaction, err508)
        if not info.get("prod"):
            return await reply(interaction, "Este ticket não é de uma compra.")
        if ch.id in state.paid or info.get("pd"):
            return await reply(interaction, "O pagamento deste ticket já foi confirmado.")
        state.paid.add(ch.id)
        info["pd"] = "1"
        bg(ch.edit(topic=encode_topic(info)), "tópico do ticket")
        sale = {"ticket_id": tid, "product_id": info.get("prod"), "name": info.get("pn"), "price_type": info.get("pt"),
                "value": info.get("vr"), "currency": info.get("cur"), "payer_id": info["op"], "confirmed_by": str(user.id)}
        enqueue("POST", "/api/sales", sale)
        emit("sale_confirmed", {**sale, "confirmed_by_tag": str(user)})
        state.messages_sent += 1
        await interaction.response.send_message(f"Pagamento de **{info.get('pn')}** ({info.get('vl')}) confirmado por {user.mention}.",
                                                allowed_mentions=NO_MENTIONS)


# ---------- painel de atendimento: modal do motivo ----------
class ReasonModal(discord.ui.Modal, title="Abrir ticket"):
    motivo = discord.ui.TextInput(label="Motivo do ticket", style=discord.TextStyle.paragraph, max_length=500,
                                  placeholder="Descreva o motivo do seu contato…")

    def __init__(self, cat):
        super().__init__()
        self.cat = cat
        self.title = f"Abrir ticket - {cat.get('name') or cat.get('id')}"[:45]

    async def on_submit(self, interaction):
        await interaction.response.defer(ephemeral=True, thinking=True)
        cat = self.cat
        ch, err = await open_ticket(interaction.guild, interaction.user, source="attendance",
                                    category_label=str(cat.get("name") or cat.get("id")), reason=str(self.motivo.value),
                                    name_tpl=cat.get("channel_name") or "ticket-{quem-abriu}",
                                    category_id=cat.get("category_id"), role_id=cat.get("role_id"))
        await interaction.followup.send(err or f"Seu ticket foi criado: {ch.mention}", ephemeral=True)

    async def on_error(self, interaction, error):
        await handle_error(interaction, error, "modal de ticket")


async def handle_panel_select(interaction, panel, value):
    if not mod_on("tickets"):
        return await reply(interaction, "Módulo de tickets desativado.")
    if panel == "attendance":
        cats = ((state.cfg.get("attendance") or {}).get("select") or {}).get("categories") or []
        cat = next((c for c in cats if isinstance(c, dict) and str(c.get("id")) == value), None)
        if not cat:
            return await reply(interaction, "Essa categoria não existe mais. Tente de novo em instantes.")
        await interaction.response.send_modal(ReasonModal(cat))
        if interaction.message:
            bg(reset_panel(interaction.message, "attendance"), "reset do painel")
        return
    # ---- lojinha ----
    products = (state.cfg.get("shop") or {}).get("products") or []
    product = next((p for p in products if isinstance(p, dict) and str(p.get("id")) == value), None)
    if not product:
        return await reply(interaction, "Esse produto não está mais disponível.")
    if interaction.message and not interaction.message.flags.ephemeral:
        bg(reset_panel(interaction.message, "shop"), "reset do painel")
    await shop_step_price(interaction, product)


# ============================================================
# LOJINHA (fluxo efêmero: preço -> pagamento -> ticket)
# ============================================================
async def shop_step_price(interaction, product):
    prices = [x for x in (product.get("prices") or []) if isinstance(x, dict)] or [{"type": "uma_vez", "value": "0"}]
    if len(prices) == 1:
        return await shop_step_payment(interaction, product, prices[0])
    view = discord.ui.View(timeout=300)
    for p in prices[:5]:
        b = discord.ui.Button(label=f"{ptype_label(p.get('type'))} - {money(product.get('currency'), p.get('value'))}"[:80],
                              style=discord.ButtonStyle.secondary)

        def make(pr):
            async def cb(inter):
                await shop_step_payment(inter, product, pr)
            return cb
        b.callback = make(p)
        view.add_item(b)
    await step_reply(interaction, f"Escolha o tipo de preço de **{product.get('name')}**:", view)


async def shop_step_payment(interaction, product, price):
    pays = [x for x in ((state.cfg.get("shop") or {}).get("payments") or []) if isinstance(x, dict) and x.get("enabled", True)]
    if len(pays) <= 1:
        return await shop_finish(interaction, product, price, pays[0] if pays else None)
    view = discord.ui.View(timeout=300)
    for pay in pays[:5]:
        label = "PIX" if pay.get("type") == "pix" else "Robux"
        b = discord.ui.Button(label=label, style=discord.ButtonStyle.secondary)

        def make(pg):
            async def cb(inter):
                await shop_finish(inter, product, price, pg)
            return cb
        b.callback = make(pay)
        view.add_item(b)
    await step_reply(interaction, "Escolha a forma de pagamento:", view)


async def shop_finish(interaction, product, price, pay):
    await step_reply(interaction, "Criando seu ticket de compra…", None)
    shop = state.cfg.get("shop") or {}
    tcfg = shop.get("ticket") or {}
    valor = money(product.get("currency"), price.get("value"))
    pay_label = ("PIX" if pay.get("type") == "pix" else "Robux") if pay else "A combinar"
    extra = {"prod": str(product.get("id")), "pn": str(product.get("name"))[:60], "pt": str(price.get("type") or ""),
             "vr": str(price.get("value") or ""), "cur": str(product.get("currency") or "rs"), "vl": valor[:40], "pay": pay_label}
    ch, err = await open_ticket(interaction.guild, interaction.user, source="shop", category_label=str(product.get("category") or "Loja"),
                                reason=f"Compra: {product.get('name')}", name_tpl=tcfg.get("channel_name") or "compra-{quem-abriu}",
                                category_id=tcfg.get("category_id"), role_id=tcfg.get("role_id"), extra=extra, pay=pay)
    try:
        await interaction.edit_original_response(content=err or f"Seu ticket de compra foi criado: {ch.mention}", view=None)
    except discord.HTTPException:
        pass


# ============================================================
# CORD IA (texto, embed, quiz, formulário)
# ============================================================
class QuizView(discord.ui.View):
    def __init__(self, options, answer):
        super().__init__(timeout=3600)
        self.options, self.answer, self.done = options, answer, set()
        if len(options) <= 5:
            for i, opt in enumerate(options):
                b = discord.ui.Button(label=f"{chr(65 + i)}. {opt}"[:80], style=discord.ButtonStyle.secondary)

                def make(idx):
                    async def cb(inter):
                        await self.answered(inter, idx)
                    return cb
                b.callback = make(i)
                self.add_item(b)
        else:
            sel = discord.ui.Select(placeholder="Escolha sua resposta…",
                                    options=[discord.SelectOption(label=f"{chr(65 + i) if i < 26 else i + 1}. {o}"[:100], value=str(i)) for i, o in enumerate(options[:25])])

            async def scb(inter):
                await self.answered(inter, int(sel.values[0]))
            sel.callback = scb
            self.add_item(sel)

    async def answered(self, interaction, idx):
        if interaction.user.id in self.done:
            return await reply(interaction, "Você já respondeu esta pergunta.")
        self.done.add(interaction.user.id)
        if idx == self.answer:
            await reply(interaction, "Resposta correta! Parabéns.")
        else:
            certa = self.options[self.answer] if 0 <= self.answer < len(self.options) else "?"
            await reply(interaction, f"Resposta incorreta. A resposta certa era: **{certa}**.")


class FormFlow:
    def __init__(self, title, fields):
        self.title = str(title or "Formulário")
        self.fields = fields
        self.steps = chunks(fields, 5)
        self.answers: dict[int, dict[str, str]] = {}


class FormModal(discord.ui.Modal):
    def __init__(self, flow, step):
        super().__init__(title=f"{flow.title} ({step + 1}/{len(flow.steps)})"[:45])
        self.flow, self.step, self.inputs = flow, step, []
        for label in flow.steps[step]:
            ti = discord.ui.TextInput(label=label[:45], style=discord.TextStyle.paragraph, required=True, max_length=1000)
            self.inputs.append((label, ti))
            self.add_item(ti)

    async def on_submit(self, interaction):
        flow = self.flow
        store = flow.answers.setdefault(interaction.user.id, {})
        for label, ti in self.inputs:
            store[label] = ti.value
        if self.step + 1 < len(flow.steps):
            view = discord.ui.View(timeout=600)
            b = discord.ui.Button(label=f"Continuar (etapa {self.step + 2}/{len(flow.steps)})", style=discord.ButtonStyle.secondary)

            async def cb(inter):
                await inter.response.send_modal(FormModal(flow, self.step + 1))
            b.callback = cb
            view.add_item(b)
            return await interaction.response.send_message(f"Etapa {self.step + 1}/{len(flow.steps)} registrada.", view=view, ephemeral=True)
        emb = discord.Embed(title=f"Respostas: {flow.title}"[:256], description=f"Enviado por {interaction.user.mention}")
        for label, ans in list(flow.answers.pop(interaction.user.id, {}).items())[:25]:
            emb.add_field(name=label[:256], value=(ans or "-")[:1024], inline=False)
        await interaction.response.send_message("Formulário enviado. Obrigado!", ephemeral=True)
        try:
            await interaction.channel.send(embed=emb, allowed_mentions=NO_MENTIONS)
            state.messages_sent += 1
        except discord.HTTPException as e:
            log.warning("Falha ao enviar respostas do formulário: %s", e)

    async def on_error(self, interaction, error):
        await handle_error(interaction, error, "formulário")


class FormStartView(discord.ui.View):
    def __init__(self, flow):
        super().__init__(timeout=86400)
        self.flow = flow
        b = discord.ui.Button(label="Preencher formulário", style=discord.ButtonStyle.secondary)

        async def cb(inter):
            await inter.response.send_modal(FormModal(self.flow, 0))
        b.callback = cb
        self.add_item(b)


def ai_payloads(data):
    """Converte a resposta da Cord IA em uma lista de kwargs de envio."""
    if not isinstance(data, dict):
        return [{"content": "A Cord IA não retornou uma resposta válida."}]
    t, out = data.get("type"), []
    if t in ("text", "summary"):
        text = str(data.get("text") or "").strip() or "A Cord IA não retornou texto."
        out = [{"content": p} for p in split_text(text)]
    elif t == "embed":
        e = discord.Embed(title=str(data.get("title") or "")[:256] or None, description=str(data.get("description") or "")[:4096] or None)
        if data.get("footer"):
            e.set_footer(text=str(data["footer"])[:2048])
        if not (e.title or e.description):
            e.description = "\u200b"
        out = [{"embed": e}]
    elif t == "quiz":
        qs = [q for q in (data.get("questions") or []) if isinstance(q, dict) and q.get("q") and isinstance(q.get("options"), list) and q["options"]][:10]
        for i, q in enumerate(qs, 1):
            opts = [str(o) for o in q["options"]][:25]
            try:
                ans = int(q.get("answer", 0))
            except (TypeError, ValueError):
                ans = 0
            ans = ans if 0 <= ans < len(opts) else 0
            lista = "\n".join(f"**{chr(65 + k) if k < 26 else k + 1}.** {o}" for k, o in enumerate(opts))
            e = discord.Embed(title=f"{data.get('title') or 'Quiz'} - Pergunta {i}/{len(qs)}"[:256], description=f"{q['q']}\n\n{lista}"[:4096])
            out.append({"embed": e, "view": QuizView(opts, ans)})
        if not out:
            out = [{"content": "O quiz veio sem perguntas válidas."}]
    elif t == "form":
        fields = []
        for f in (data.get("fields") or [])[:25]:
            label = f.get("label") or f.get("name") or f.get("title") if isinstance(f, dict) else f
            if label:
                fields.append(str(label))
        if not fields:
            out = [{"content": "O formulário veio sem campos."}]
        else:
            flow = FormFlow(data.get("title"), fields)
            e = discord.Embed(title=flow.title[:256], description=f"{len(fields)} campo(s) em {len(flow.steps)} etapa(s). Clique no botão para preencher.")
            out = [{"embed": e, "view": FormStartView(flow)}]
    else:
        out = [{"content": f"Tipo de resposta da Cord IA não suportado: `{t}`."}]
    return out


async def send_payloads_channel(channel, payloads):
    for p in payloads:
        await channel.send(**p, allowed_mentions=NO_MENTIONS)
        state.messages_sent += 1


# ============================================================
# BOT E COMANDOS
# ============================================================
class DiamondBot(commands.Bot):
    def __init__(self):
        intents = discord.Intents.default()
        intents.guilds = True
        intents.members = True
        intents.message_content = INTENT_MESSAGE_CONTENT
        super().__init__(command_prefix=commands.when_mentioned, intents=intents, help_command=None)

    async def setup_hook(self):
        await api.start()
        self.add_dynamic_items(TicketButton, PanelSelect, MsgSelect)
        bg(outbox_worker(), "fila de envio")
        await refresh_config()
        try:
            synced = await self.tree.sync(guild=GUILD_OBJ)
            log.info("%d comando(s) sincronizado(s) no servidor %s", len(synced), GUILD_ID)
        except Exception as e:
            report_error("sync dos comandos", e)
        config_loop.start()
        jobs_loop.start()
        heartbeat_loop.start()

    async def close(self):
        await api.close()
        await super().close()

    async def on_error(self, event_method, *args, **kwargs):
        exc = sys.exc_info()[1]
        if exc:
            report_error(f"evento {event_method}", exc)
        else:
            log.error("Erro em %s\n%s", event_method, traceback.format_exc())

    async def on_app_command_completion(self, interaction, command):
        state.commands_total += 1
        try:
            args = {k: str(v)[:200] for k, v in vars(interaction.namespace).items() if not k.startswith("_")}
        except Exception:
            args = {}
        emit("command_used", {"command": command.qualified_name, "user_id": str(interaction.user.id),
                              "user_tag": str(interaction.user), "args": args})

    async def on_ready(self):
        log.info("Conectado como %s (%s). Site: %s", self.user, self.user.id, "conectado" if state.site_ok else "fora do ar (usando config em memória)")
        if not get_guild():
            log.error("O bot não está no servidor GUILD_ID=%s. Convide-o e reinicie.", GUILD_ID)
        await apply_presence()

    async def on_member_join(self, member):
        if member.guild.id != GUILD_ID:
            return
        emit("member_joined", {"id": str(member.id), "tag": str(member), "members": member.guild.member_count})
        w = state.cfg.get("welcome") or {}
        if not (mod_on("boasvindas") and w.get("enabled") and w.get("channel_id") and w.get("message")):
            return
        ch = await resolve_channel(w["channel_id"])
        if not ch:
            return log.warning("Canal de boas-vindas não encontrado.")
        try:
            await ch.send(**clean(render_welcome(member.guild, member, w["message"])), allowed_mentions=discord.AllowedMentions(users=True))
            state.messages_sent += 1
        except Exception as e:
            report_error("boas-vindas", e)

    async def on_member_remove(self, member):
        if member.guild.id == GUILD_ID:
            emit("member_left", {"id": str(member.id), "tag": str(member), "members": member.guild.member_count})


bot = DiamondBot()


def render_welcome(guild, member, msg):
    v = {"user": member.mention, "server": guild.name, "members": str(guild.member_count), "servidor": guild.name}
    return build_message(msg, v, buttons=message_buttons(msg, 0, v), selects=message_selects(msg))


@bot.tree.error
async def on_tree_error(interaction, error):
    if isinstance(error, app_commands.MissingPermissions):
        return await reply(interaction, "Você não tem permissão para usar este comando.")
    if isinstance(error, app_commands.CheckFailure):
        return await reply(interaction, "Você não pode usar este comando agora.")
    await handle_error(interaction, error, "comando")


# ---------- /status ----------
@bot.tree.command(name="status", description="Mostra o status do bot e a conexão com o site.", guild=GUILD_OBJ)
async def cmd_status(interaction: discord.Interaction):
    g = interaction.guild
    e = discord.Embed(title="Status do Diamond Sistema")
    e.add_field(name="Latência", value=f"{round(bot.latency * 1000)} ms")
    e.add_field(name="Uptime", value=fmt_uptime(time.time() - state.started))
    e.add_field(name="Membros", value=str(g.member_count))
    e.add_field(name="Site", value="Conectado" if state.site_ok else "Desconectado")
    e.add_field(name="Tickets abertos", value=str(count_open_tickets(g)))
    await interaction.response.send_message(embed=e, ephemeral=True)


# ---------- /ia ----------
@bot.tree.command(name="ia", description="Peça algo para a Cord IA (textos, embeds, quizzes e formulários).", guild=GUILD_OBJ)
@app_commands.describe(pedido="O que você quer que a Cord IA crie")
@app_commands.default_permissions(manage_messages=True)
@app_commands.guild_only()
async def cmd_ia(interaction: discord.Interaction, pedido: str):
    if not interaction.user.guild_permissions.manage_messages:
        return await reply(interaction, "Você precisa da permissão **Gerenciar mensagens** para usar a Cord IA.")
    await interaction.response.defer(thinking=True)
    res = await api.json("POST", "/api/cord-ia", {"prompt": pedido}, retries=2, timeout=60)
    data = res.get("data") if isinstance(res, dict) else None
    if not data:
        return await interaction.followup.send("Não consegui falar com a Cord IA agora. Tente novamente em instantes.", ephemeral=True)
    for p in ai_payloads(data):
        await interaction.followup.send(**p, allowed_mentions=NO_MENTIONS)
        state.messages_sent += 1


# ---------- /resumo-membros ----------
@bot.tree.command(name="resumo-membros", description="Resume os membros que entraram nas últimas 24 horas.", guild=GUILD_OBJ)
@app_commands.default_permissions(manage_messages=True)
@app_commands.guild_only()
async def cmd_resumo(interaction: discord.Interaction):
    if not interaction.user.guild_permissions.manage_messages:
        return await reply(interaction, "Você precisa da permissão **Gerenciar mensagens** para usar este comando.")
    cutoff = discord.utils.utcnow() - timedelta(hours=24)
    recent = [m for m in interaction.guild.members if m.joined_at and m.joined_at >= cutoff]
    if not recent:
        return await reply(interaction, "Ninguém entrou no servidor nas últimas 24 horas.")
    await interaction.response.defer(thinking=True)
    ctx = [{"id": str(m.id), "name": m.display_name, "tag": str(m), "bot": m.bot, "joined_at": m.joined_at.isoformat()} for m in recent[:100]]
    res = await api.json("POST", "/api/cord-ia", {"prompt": "Faça um resumo dos novos membros das últimas 24 horas.",
                                                  "context": {"recent_members": ctx}}, retries=2, timeout=60)
    data = res.get("data") if isinstance(res, dict) else None
    if not data:
        return await interaction.followup.send("Não consegui gerar o resumo agora. Tente novamente em instantes.", ephemeral=True)
    for p in ai_payloads(data):
        await interaction.followup.send(**p, allowed_mentions=NO_MENTIONS)
        state.messages_sent += 1


# ---------- moderação ----------
async def mod_guard(interaction, perm, target=None):
    if not mod_on("moderacao"):
        await reply(interaction, "Módulo de moderação desativado.")
        return False
    if not getattr(interaction.user.guild_permissions, perm, False):
        await reply(interaction, "Você não tem permissão para usar este comando.")
        return False
    if target is not None:
        g = interaction.guild
        if target.id == interaction.user.id:
            await reply(interaction, "Você não pode usar este comando em si mesmo.")
            return False
        if target.id == g.owner_id or target.id == bot.user.id:
            await reply(interaction, "Não é possível aplicar isso nesse membro.")
            return False
        if g.owner_id != interaction.user.id and target.top_role >= interaction.user.top_role:
            await reply(interaction, "Esse membro tem um cargo igual ou maior que o seu.")
            return False
        if target.top_role >= g.me.top_role:
            await reply(interaction, "O cargo desse membro é igual ou maior que o meu.")
            return False
    return True


def mod_reason(interaction, motivo):
    return f"{interaction.user} ({interaction.user.id}): {motivo}"[:512]


@bot.tree.command(name="ban", description="Bane um membro do servidor.", guild=GUILD_OBJ)
@app_commands.describe(membro="Membro a ser banido", motivo="Motivo do banimento")
@app_commands.default_permissions(ban_members=True)
@app_commands.guild_only()
async def cmd_ban(interaction: discord.Interaction, membro: discord.Member, motivo: str):
    if not await mod_guard(interaction, "ban_members", membro):
        return
    try:
        await interaction.guild.ban(membro, reason=mod_reason(interaction, motivo))
    except discord.HTTPException as e:
        return await reply(interaction, f"Não consegui banir esse membro (erro {e.status}).")
    await reply(interaction, f"{membro} foi banido. Motivo: {motivo}")


@bot.tree.command(name="kick", description="Expulsa um membro do servidor.", guild=GUILD_OBJ)
@app_commands.describe(membro="Membro a ser expulso", motivo="Motivo da expulsão")
@app_commands.default_permissions(kick_members=True)
@app_commands.guild_only()
async def cmd_kick(interaction: discord.Interaction, membro: discord.Member, motivo: str):
    if not await mod_guard(interaction, "kick_members", membro):
        return
    try:
        await interaction.guild.kick(membro, reason=mod_reason(interaction, motivo))
    except discord.HTTPException as e:
        return await reply(interaction, f"Não consegui expulsar esse membro (erro {e.status}).")
    await reply(interaction, f"{membro} foi expulso. Motivo: {motivo}")


@bot.tree.command(name="timeout", description="Silencia um membro por um tempo.", guild=GUILD_OBJ)
@app_commands.describe(membro="Membro a silenciar", minutos="Duração em minutos (até 40320)", motivo="Motivo do silenciamento")
@app_commands.default_permissions(moderate_members=True)
@app_commands.guild_only()
async def cmd_timeout(interaction: discord.Interaction, membro: discord.Member, minutos: app_commands.Range[int, 1, 40320], motivo: str):
    if not await mod_guard(interaction, "moderate_members", membro):
        return
    try:
        await membro.timeout(timedelta(minutes=minutos), reason=mod_reason(interaction, motivo))
    except discord.HTTPException as e:
        return await reply(interaction, f"Não consegui silenciar esse membro (erro {e.status}).")
    await reply(interaction, f"{membro} ficou em timeout por {minutos} minuto(s). Motivo: {motivo}")


@bot.tree.command(name="limpar", description="Apaga mensagens do canal atual.", guild=GUILD_OBJ)
@app_commands.describe(quantidade="Quantidade de mensagens (1 a 100)", motivo="Motivo da limpeza")
@app_commands.default_permissions(manage_messages=True)
@app_commands.guild_only()
async def cmd_limpar(interaction: discord.Interaction, quantidade: app_commands.Range[int, 1, 100], motivo: str):
    if not await mod_guard(interaction, "manage_messages"):
        return
    if not isinstance(interaction.channel, (discord.TextChannel, discord.Thread, discord.VoiceChannel)):
        return await reply(interaction, "Não posso limpar mensagens neste tipo de canal.")
    await interaction.response.defer(ephemeral=True)
    try:
        apagadas = await interaction.channel.purge(limit=quantidade, reason=mod_reason(interaction, motivo))
    except discord.Forbidden:
        return await interaction.followup.send("Não tenho permissão para apagar mensagens aqui.", ephemeral=True)
    except discord.HTTPException as e:
        return await interaction.followup.send(f"Não consegui apagar as mensagens (erro {e.status}).", ephemeral=True)
    await interaction.followup.send(f"{len(apagadas)} mensagem(ns) apagada(s). Motivo: {motivo}", ephemeral=True)


# ============================================================
# CONFIG, PRESENÇA, JOBS E HEARTBEAT
# ============================================================
async def refresh_config():
    data = await api.json("GET", "/api/bot/config", retries=2, timeout=15)
    if not isinstance(data, dict):
        log.warning("Não consegui buscar a configuração; mantendo a última em memória.")
        return False
    h = hashlib.sha256(json.dumps(data, sort_keys=True, default=str).encode()).hexdigest()
    if h != state.cfg_hash:
        state.cfg, state.cfg_hash = data, h
        mods = ", ".join(f"{k}={'on' if v else 'off'}" for k, v in (data.get("modules") or {}).items())
        log.info("Configuração carregada do site (%s)", mods or "sem módulos")
    await sync_custom_commands()
    if bot.is_ready():
        await apply_presence()
    return True


BUILTIN_CMDS = {"status", "ia", "resumo-membros", "ban", "kick", "timeout", "limpar"}
custom_cmds: set = set()
cmd_hash = ""


def make_custom_cmd(c):
    async def cb(interaction: discord.Interaction):
        g = interaction.guild
        v = {"server": g.name if g else "", "servidor": g.name if g else "", "user": interaction.user.mention, "members": str(g.member_count if g else 0)}
        eph = bool(c.get("ephemeral"))
        msg = c.get("message") if isinstance(c.get("message"), dict) else None
        if msg:
            return await interaction.response.send_message(**clean(build_message(msg, v, selects=message_selects(msg))), ephemeral=eph)
        await interaction.response.send_message(fill(c.get("reply"), v)[:2000] or "\u200b", ephemeral=eph, allowed_mentions=NO_MENTIONS)
    return cb


async def sync_custom_commands():
    """Registra os comandos de barra definidos em config.commands (criados pela Cord IA ou pelo painel)."""
    global cmd_hash, custom_cmds
    items = [c for c in (state.cfg.get("commands") or []) if isinstance(c, dict)]
    h = hashlib.sha256(json.dumps(items, sort_keys=True, default=str).encode()).hexdigest()
    if h == cmd_hash:
        return
    for n in custom_cmds:
        bot.tree.remove_command(n, guild=GUILD_OBJ)
    custom_cmds = set()
    for c in items[:50]:
        n = re.sub(r"[^a-z0-9_-]", "", unaccent(str(c.get("name") or "")).lower())[:32]
        if not n or n in BUILTIN_CMDS or n in custom_cmds:
            continue
        bot.tree.add_command(app_commands.Command(name=n, description=(str(c.get("description") or "Comando personalizado")[:100]), callback=make_custom_cmd(c)), guild=GUILD_OBJ)
        custom_cmds.add(n)
    cmd_hash = h
    try:
        await bot.tree.sync(guild=GUILD_OBJ)
        log.info("Comandos personalizados: %s", ", ".join(sorted(custom_cmds)) or "nenhum")
    except Exception as e:
        report_error("sync dos comandos personalizados", e)


async def apply_presence():
    p = (state.cfg.get("bot") or {}).get("presence") or {}
    kind, text = str(p.get("type") or "playing").lower(), str(p.get("text") or "")
    if (kind, text) == state.presence_key or not bot.is_ready():
        return
    types = {"watching": discord.ActivityType.watching, "listening": discord.ActivityType.listening, "competing": discord.ActivityType.competing}
    if not text:
        act = None
    elif kind in types:
        act = discord.Activity(type=types[kind], name=text[:128])
    else:
        act = discord.Game(name=text[:128])
    try:
        await bot.change_presence(activity=act)
        state.presence_key = (kind, text)
        log.info("Presença aplicada: %s %s", kind, text)
    except Exception as e:
        log.warning("Falha ao aplicar presença: %s", e)


class JobError(Exception):
    pass


async def process_job(job):
    guild = get_guild()
    if not guild:
        raise JobError("O bot não está no servidor configurado.")
    jtype, payload = job.get("type"), job.get("payload") or {}
    cid = job.get("channel_id")
    if jtype == "send_welcome_test" and not cid:
        cid = (state.cfg.get("welcome") or {}).get("channel_id")
    channel = await resolve_channel(cid)
    if not channel:
        raise JobError("Canal não encontrado ou sem acesso.")
    if jtype == "send_panel":
        which = payload.get("which")
        if which not in ("attendance", "shop"):
            raise JobError("Painel desconhecido.")
        if not mod_on("tickets"):
            raise JobError("Módulo de tickets desativado.")
        try:
            kw = build_panel(which, guild)
        except PanelError as e:
            raise JobError(str(e))
        await channel.send(**clean(kw), allowed_mentions=NO_MENTIONS)
    elif jtype == "send_welcome_test":
        msg = (state.cfg.get("welcome") or {}).get("message")
        if not isinstance(msg, dict):
            raise JobError("Nenhuma mensagem de boas-vindas configurada.")
        await channel.send(**clean(render_welcome(guild, guild.me, msg)), allowed_mentions=NO_MENTIONS)
    elif jtype == "send_message":
        msg = payload.get("message")
        if not isinstance(msg, dict):
            raise JobError("Mensagem inválida.")
        v = {"server": guild.name, "servidor": guild.name, "members": str(guild.member_count), "user": guild.me.mention}
        await channel.send(**clean(build_message(msg, v, buttons=message_buttons(msg, 0, v))), allowed_mentions=NO_MENTIONS)
    elif jtype == "ai_post":
        await send_payloads_channel(channel, ai_payloads(payload.get("data")))
        return
    else:
        raise JobError(f"Tipo de job desconhecido: {jtype}")
    state.messages_sent += 1


async def run_job(job):
    jid = str(job.get("id"))
    try:
        await process_job(job)
        ack = {"status": "done"}
        log.info("Job %s (%s) concluído", jid, job.get("type"))
    except JobError as e:
        ack = {"status": "error", "error": str(e)[:300]}
        log.warning("Job %s falhou: %s", jid, e)
    except Exception as e:
        report_error(f"job {job.get('type')}", e)
        ack = {"status": "error", "error": f"{type(e).__name__}: {e}"[:300]}
    state.done_jobs.append(jid)
    state.inflight.discard(jid)
    enqueue("POST", f"/api/bot/jobs/{jid}/ack", ack)


@tasks.loop(seconds=CONFIG_SECONDS)
async def config_loop():
    try:
        await refresh_config()
    except Exception as e:
        log.warning("Erro no ciclo de config: %s", e)


@tasks.loop(seconds=POLL_SECONDS)
async def jobs_loop():
    try:
        data = await api.json("GET", "/api/bot/jobs", retries=1, timeout=10)
        jobs = data if isinstance(data, list) else (data or {}).get("jobs") if isinstance(data, dict) else []
        for job in jobs or []:
            if not isinstance(job, dict) or job.get("id") is None:
                continue
            jid = str(job["id"])
            if jid in state.inflight or jid in state.done_jobs:
                continue
            state.inflight.add(jid)
            bg(run_job(job), f"job {jid}")
    except Exception as e:
        log.warning("Erro no ciclo de jobs: %s", e)


@tasks.loop(seconds=HEARTBEAT_SECONDS)
async def heartbeat_loop():
    try:
        g = get_guild()
        body = {
            "guild": {"id": str(GUILD_ID), "name": g.name if g else None, "members": g.member_count if g else 0},
            "bot": {"name": bot.user.name, "id": str(bot.user.id), "latency_ms": round(bot.latency * 1000), "uptime_s": int(time.time() - state.started)},
            "stats": {"tickets_open": count_open_tickets(g) if g else 0, "commands_total": state.commands_total,
                      "messages_sent": state.messages_sent, "events_total": state.events_total},
        }
        await api.call("POST", "/api/bot/heartbeat", body, retries=1, timeout=10)
    except Exception as e:
        log.warning("Erro no heartbeat: %s", e)


for _loop in (config_loop, jobs_loop, heartbeat_loop):
    @_loop.before_loop
    async def _wait_ready():
        await bot.wait_until_ready()


# ============================================================
# INÍCIO
# ============================================================
if __name__ == "__main__":
    if TOKEN.startswith("COLE_") or API_KEY.startswith("COLE_"):
        print("Configure TOKEN e API_KEY nas constantes no topo do main.py antes de iniciar o bot.")
        sys.exit(1)
    try:
        bot.run(TOKEN, log_handler=None)
    except discord.LoginFailure:
        print("Token inválido. Confira o TOKEN no topo do main.py.")
        sys.exit(1)
