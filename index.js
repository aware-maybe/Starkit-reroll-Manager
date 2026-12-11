/**
 * Starkit Reroll Manager
 *
 * Keeps the versions of a message that SillyTavern would otherwise throw away: rerolls,
 * regenerations, swipes and the text from before an edit. Each message gets a menu in its
 * left corner listing the saved versions; clicking one puts it back on the message. A star
 * button on the message pins a version, and in "Save only starred" mode it is the only way
 * a version is kept. Compose mode is an editor that lets you write a new version while
 * pasting in paragraphs or sentences from the saved ones.
 *
 * The saved versions live in the chat's own metadata (chat_metadata.starkit_rerolls), not in
 * the messages, so deleting a message leaves them in place. They are linked to the message's
 * number, so a new message in the same spot sees them again.
 */

const MODULE = 'starkit_rerolls';
const META_KEY = 'starkit_rerolls';
const LOG = '[Starkit Reroll Manager]';
const VERSION = '1.1.1';

const DEFAULT_SETTINGS = Object.freeze({
    enabled: true,
    mode: 'all',       // 'all' saves every version, 'starred' saves only the ones you star
    link: 'message',   // 'message' shows a message's own versions, 'chat' shows the whole chat's
    menuPlace: 'bottom-left',  // where the saved versions button sits on a message
    starPlace: 'top-right',    // where the star button sits on a message
});

const PLACES = [
    ['bottom-left', 'Bottom left, under the message'],
    ['bottom-right', 'Bottom right, under the message'],
    ['top-left', 'Top left, under the avatar'],
    ['top-right', 'Top right, with the message buttons'],
];

/** Versions kept in memory only (Save only starred mode), per chat. Gone on reload. */
const SESSION_LIMIT = 300;
const sessionByChat = new Map();

/** Text of a message when its edit box was opened, so the pre-edit version can be kept. */
const preEdit = new Map();

let generating = false;
let lastGenType = null;
let pendingReply = null;  // a reply that arrived while generating; kept once generation ends
let selfEdit = false;
let menu = null;      // { el, mes, scope, expanded: Set, armed: string|null }
let compose = null;   // { el, mes, ... }
let refreshQueued = false;

/* ------------------------------------------------------------------------------------------
 * Helpers
 * ---------------------------------------------------------------------------------------- */
const ctx = () => SillyTavern.getContext();

function escapeHtml(text) {
    return String(text ?? '')
        .replaceAll('&', '&amp;')
        .replaceAll('<', '&lt;')
        .replaceAll('>', '&gt;')
        .replaceAll('"', '&quot;')
        .replaceAll("'", '&#39;');
}

function toast(kind, message, title) {
    if (window.toastr?.[kind]) window.toastr[kind](message, title, { timeOut: 2500 });
    else console.log(LOG, title ?? '', message);
}

async function confirmBox(title, text) {
    const c = ctx();
    try {
        if (c.Popup?.show?.confirm) return Boolean(await c.Popup.show.confirm(title, text));
        if (c.callGenericPopup && c.POPUP_TYPE) {
            return Boolean(await c.callGenericPopup(`<h3>${escapeHtml(title)}</h3><p>${escapeHtml(text)}</p>`, c.POPUP_TYPE.CONFIRM));
        }
    } catch (error) {
        console.warn(LOG, 'popup failed, falling back to confirm()', error);
    }
    return window.confirm(`${title}\n\n${text}`);
}

const norm = text => String(text ?? '').replace(/\r\n?/g, '\n').trim();

/** A version worth keeping: not empty and not the "..." placeholder of a swipe in progress. */
function usable(text) {
    const t = norm(text);
    return Boolean(t) && t !== '...' && t !== '…';
}

function newId() {
    return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

function timeAgo(ms) {
    const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
    if (s < 60) return 'just now';
    const m = Math.round(s / 60);
    if (m < 60) return `${m} min ago`;
    const h = Math.round(m / 60);
    if (h < 24) return `${h} h ago`;
    const d = Math.round(h / 24);
    if (d < 14) return `${d} d ago`;
    return new Date(ms).toLocaleDateString();
}

const SOURCE_LABEL = {
    reply: 'Reply',
    regen: 'Regenerated',
    swipe: 'Swipe',
    edit: 'Edited',
    original: 'Before edit',
    compose: 'Composed',
    replaced: 'Was on message',
    manual: 'Starred',
};

/* ------------------------------------------------------------------------------------------
 * Settings
 * ---------------------------------------------------------------------------------------- */
function settings() {
    const all = ctx().extensionSettings;
    if (!all[MODULE] || typeof all[MODULE] !== 'object') all[MODULE] = structuredClone(DEFAULT_SETTINGS);
    for (const [key, value] of Object.entries(DEFAULT_SETTINGS)) {
        if (all[MODULE][key] === undefined) all[MODULE][key] = value;
    }
    return all[MODULE];
}

function saveSettings() {
    ctx().saveSettingsDebounced();
}

/* ------------------------------------------------------------------------------------------
 * Chat and messages
 * ---------------------------------------------------------------------------------------- */
function chatId() {
    const c = ctx();
    try {
        return c.getCurrentChatId?.() ?? c.chatId ?? null;
    } catch {
        return null;
    }
}

function chat() {
    return ctx().chat ?? [];
}

/** A message from the character (not the user, and not a system notice). */
function isAi(message) {
    if (!message || message.is_user) return false;
    if (message.is_system && message.extra?.type) return false;
    return true;
}

function messageVersions(message) {
    const list = Array.isArray(message?.swipes) && message.swipes.length ? [...message.swipes] : [];
    if (!list.some(t => norm(t) === norm(message?.mes))) list.push(message?.mes);
    return list.filter(usable);
}

/**
 * True while a reply is being written. SillyTavern shows its Stop button for as long as that
 * lasts, so it is checked too, in case a generation ended without telling us.
 */
function busy() {
    if (!generating) return false;
    const stop = document.getElementById('mes_stop');
    if (stop && stop.offsetParent === null && getComputedStyle(stop).display === 'none') {
        generating = false;
        return false;
    }
    return true;
}

/* ------------------------------------------------------------------------------------------
 * Storage: saved versions in chat metadata, temporary ones in memory
 * ---------------------------------------------------------------------------------------- */
function savedList(create = false) {
    const meta = ctx().chatMetadata;
    if (!meta || !chatId()) return [];
    const box = meta[META_KEY];
    if (box && typeof box === 'object' && Array.isArray(box.items)) return box.items;
    if (!create) return [];
    meta[META_KEY] = { version: 1, items: [] };
    return meta[META_KEY].items;
}

function sessionList() {
    const id = chatId();
    if (!id) return [];
    if (!sessionByChat.has(id)) sessionByChat.set(id, []);
    return sessionByChat.get(id);
}

let metaTimer = null;
function saveMeta() {
    clearTimeout(metaTimer);
    metaTimer = setTimeout(() => {
        const c = ctx();
        try {
            if (typeof c.saveMetadataDebounced === 'function') c.saveMetadataDebounced();
            else if (typeof c.saveMetadata === 'function') c.saveMetadata();
            else c.saveChatDebounced?.();
        } catch (error) {
            console.warn(LOG, 'could not save the chat metadata', error);
        }
    }, 300);
}

/** Every version for one message number: saved ones and, in starred mode, the temporary ones. */
function slotItems(mes) {
    const saved = savedList().filter(item => item.mes === mes);
    const temp = sessionList().filter(item => item.mes === mes && !saved.some(s => norm(s.text) === norm(item.text)));
    return [...saved.map(item => ({ item, temp: false })), ...temp.map(item => ({ item, temp: true }))];
}

function findItem(mes, text) {
    const t = norm(text);
    const saved = savedList().find(item => item.mes === mes && norm(item.text) === t);
    if (saved) return { item: saved, temp: false };
    const temp = sessionList().find(item => item.mes === mes && norm(item.text) === t);
    return temp ? { item: temp, temp: true } : null;
}

function locate(id) {
    const saved = savedList();
    let index = saved.findIndex(item => item.id === id);
    if (index >= 0) return { list: saved, index, item: saved[index], temp: false };
    const session = sessionList();
    index = session.findIndex(item => item.id === id);
    if (index >= 0) return { list: session, index, item: session[index], temp: true };
    return null;
}

/**
 * Keeps one version of message `mes`. In Save all mode it is saved to the chat; in Save only
 * starred mode it is held in memory so it can still be starred. Returns true if anything changed.
 */
function capture(mes, text, source, { starred = false, persist = false, save = true } = {}) {
    if (!settings().enabled || !chatId() || !usable(text) || !Number.isInteger(mes)) return false;
    const found = findItem(mes, text);
    const keep = persist || starred || settings().mode === 'all';
    if (found) {
        let changed = false;
        if (starred && !found.item.starred) {
            found.item.starred = true;
            changed = true;
        }
        if (found.temp && keep) {
            moveToSaved(found.item);
            changed = true;
        }
        if (changed && save) saveMeta();
        return changed;
    }
    const message = chat()[mes];
    const item = {
        id: newId(),
        mes,
        text: String(text).replace(/\r\n?/g, '\n'),
        starred,
        source,
        at: Date.now(),
        name: message?.name ?? '',
    };
    if (keep) {
        savedList(true).push(item);
        if (save) saveMeta();
    } else {
        const session = sessionList();
        session.push(item);
        if (session.length > SESSION_LIMIT) session.splice(0, session.length - SESSION_LIMIT);
    }
    return true;
}

function moveToSaved(item) {
    const session = sessionList();
    const index = session.indexOf(item);
    if (index >= 0) session.splice(index, 1);
    const saved = savedList(true);
    if (!saved.some(s => s.mes === item.mes && norm(s.text) === norm(item.text))) saved.push(item);
}

function moveToSession(item) {
    const saved = savedList();
    const index = saved.indexOf(item);
    if (index >= 0) saved.splice(index, 1);
    const session = sessionList();
    if (!session.some(s => s.mes === item.mes && norm(s.text) === norm(item.text))) session.push(item);
}

/** Keeps every version a message holds right now (its swipes and its current text). */
function captureMessage(mes, source, options = {}) {
    const message = chat()[mes];
    if (!isAi(message)) return false;
    let changed = false;
    for (const text of messageVersions(message)) {
        changed = capture(mes, text, norm(text) === norm(message.mes) ? source : 'swipe', { ...options, save: false }) || changed;
    }
    if (changed && options.save !== false) saveMeta();
    return changed;
}

function setStar(id, on) {
    const found = locate(id);
    if (!found) return;
    found.item.starred = Boolean(on);
    if (on && found.temp) moveToSaved(found.item);
    if (!on && !found.temp && settings().mode === 'starred') moveToSession(found.item);
    saveMeta();
    refreshSoon();
}

/** The star on a message: stars or unstars whatever text the message shows now. */
function toggleMessageStar(mes) {
    const message = chat()[mes];
    if (!isAi(message)) return;
    if (busy() && mes === chat().length - 1) {
        toast('info', 'Wait for the reply to finish, then star it.');
        return;
    }
    if (!usable(message.mes)) return;
    const found = findItem(mes, message.mes);
    if (found) {
        setStar(found.item.id, !found.item.starred);
    } else {
        capture(mes, message.mes, 'manual', { starred: true });
        refreshSoon();
    }
}

function deleteItem(id) {
    const found = locate(id);
    if (!found) return;
    found.list.splice(found.index, 1);
    if (!found.temp) saveMeta();
    refreshSoon();
}

/** In Save all mode, versions already sitting in a chat's swipes are saved when it opens. */
function backfill() {
    if (!settings().enabled || settings().mode !== 'all' || !chatId()) return;
    let changed = false;
    // Message 0 is usually the greeting, whose swipes are the card's alternate greetings.
    chat().forEach((message, mes) => {
        if (mes === 0 || !isAi(message)) return;
        if ((message.swipes?.length ?? 0) > 1) changed = captureMessage(mes, 'swipe', { save: false }) || changed;
    });
    if (changed) saveMeta();
}

/* ------------------------------------------------------------------------------------------
 * Putting a version on a message
 * ---------------------------------------------------------------------------------------- */
async function replaceMessage(mes, text, { source = 'manual' } = {}) {
    const c = ctx();
    const message = c.chat?.[mes];
    if (!message) {
        toast('warning', `Message #${mes} is not in this chat.`);
        return false;
    }
    if (busy() && mes === c.chat.length - 1) {
        toast('warning', 'Wait for the reply to finish first.');
        return false;
    }
    if (norm(message.mes) === norm(text)) {
        toast('info', 'That version is already on the message.');
        return false;
    }
    // The text that is on the message now is kept before it is replaced.
    capture(mes, message.mes, 'replaced', { save: false });
    if (source === 'compose') capture(mes, text, 'compose', { persist: true, starred: settings().mode === 'starred', save: false });
    saveMeta();

    message.mes = text;
    if (Array.isArray(message.swipes) && message.swipes.length) {
        const swipeId = Number.isInteger(message.swipe_id) ? message.swipe_id : 0;
        message.swipes[swipeId] = text;
    }
    if (message.extra && typeof message.extra === 'object' && 'display_text' in message.extra) {
        delete message.extra.display_text;
    }
    try {
        c.updateMessageBlock?.(mes, message);
    } catch (error) {
        console.warn(LOG, 'could not redraw the message', error);
    }
    selfEdit = true;
    try {
        await c.eventSource?.emit?.(c.event_types?.MESSAGE_EDITED, mes);
    } catch { /* other listeners failing is not ours to handle */ }
    selfEdit = false;
    try {
        await c.saveChat?.();
    } catch (error) {
        console.warn(LOG, 'could not save the chat', error);
        c.saveChatDebounced?.();
    }
    refreshSoon();
    return true;
}

/* ------------------------------------------------------------------------------------------
 * Buttons on the messages
 * ---------------------------------------------------------------------------------------- */
function refreshSoon() {
    if (refreshQueued) return;
    refreshQueued = true;
    requestAnimationFrame(() => {
        refreshQueued = false;
        refreshAll();
    });
}

function refreshAll() {
    document.querySelectorAll('#chat .mes[mesid]').forEach(decorate);
    if (menu) renderMenu();
    renderChatInfo();
}

function decorate(el) {
    const mes = Number(el.getAttribute('mesid'));
    const message = chat()[mes];
    const on = settings().enabled && Number.isInteger(mes) && isAi(message);
    let menuBtn = el.querySelector('.srm-menu-btn');
    let starBtn = el.querySelector('.srm-star');
    if (!on) {
        menuBtn?.remove();
        starBtn?.remove();
        el.querySelectorAll('.srm-bar').forEach(bar => bar.remove());
        return;
    }

    if (!menuBtn) {
        menuBtn = document.createElement('div');
        menuBtn.className = 'srm-menu-btn';
        menuBtn.setAttribute('role', 'button');
        menuBtn.tabIndex = 0;
        menuBtn.innerHTML = '<i class="fa-solid fa-layer-group" aria-hidden="true"></i><span class="srm-count"></span><span class="srm-pin" aria-hidden="true">★</span>';
    }
    if (!starBtn) {
        starBtn = document.createElement('div');
        starBtn.className = 'srm-star fa-regular fa-star';
        starBtn.setAttribute('role', 'button');
        starBtn.tabIndex = 0;
    }
    const s = settings();
    placeButton(el, menuBtn, s.menuPlace);
    placeButton(el, starBtn, s.starPlace);
    // Drop the bottom row when nothing is in it.
    el.querySelectorAll('.srm-bar').forEach(bar => {
        if (!bar.querySelector('.srm-menu-btn, .srm-star')) bar.remove();
    });

    const items = slotItems(mes);
    const count = items.length;
    const current = findItem(mes, message.mes);
    const starred = Boolean(current?.item.starred);

    menuBtn.classList.toggle('has-items', count > 0);
    menuBtn.classList.toggle('is-starred', starred);
    menuBtn.querySelector('.srm-count').textContent = count ? String(count) : '';
    menuBtn.title = count
        ? `${count} saved version${count === 1 ? '' : 's'} of message #${mes}`
        : `Saved versions of message #${mes}`;
    menuBtn.setAttribute('aria-label', menuBtn.title);

    if (starBtn) {
        starBtn.classList.toggle('fa-solid', starred);
        starBtn.classList.toggle('fa-regular', !starred);
        starBtn.classList.toggle('is-on', starred);
        starBtn.title = starred
            ? 'Starred: this version is kept. Click to unstar'
            : (settings().mode === 'starred' ? 'Star this version to keep it' : 'Star this version to pin it to the top');
        starBtn.setAttribute('aria-pressed', String(starred));
    }
}

/**
 * Puts one of our buttons in its corner of the message:
 *   bottom-left / bottom-right  a row under the message text
 *   top-left                    under the avatar (before the name when avatars are hidden)
 *   top-right                   among SillyTavern's own message buttons
 */
function placeButton(el, button, place) {
    if (!PLACES.some(([value]) => value === place)) place = 'bottom-left';
    const inButtons = place === 'top-right';
    let parent = null;
    let prepend = false;
    if (place === 'bottom-left' || place === 'bottom-right') {
        const block = el.querySelector('.mes_block');
        if (!block) return;
        let bar = block.querySelector(':scope > .srm-bar');
        if (!bar) {
            bar = document.createElement('div');
            bar.className = 'srm-bar';
            bar.innerHTML = '<div class="srm-bar-left"></div><div class="srm-bar-right"></div>';
            block.append(bar);
        } else if (bar !== block.lastElementChild) {
            // Keep the row last, below anything SillyTavern adds after the text.
            block.append(bar);
        }
        parent = bar.querySelector(place === 'bottom-left' ? '.srm-bar-left' : '.srm-bar-right');
    } else if (place === 'top-left') {
        const wrapper = el.querySelector('.mesAvatarWrapper');
        if (wrapper && wrapper.offsetParent !== null) {
            parent = wrapper;
        } else {
            parent = el.querySelector('.ch_name .flex-container') || el.querySelector('.ch_name') || el.querySelector('.mes_block');
            prepend = true;
        }
    } else {
        parent = el.querySelector('.mes_buttons');
        prepend = true;
    }
    if (!parent) return;
    const placed = button.dataset.place === place && button.parentElement === parent;
    if (!placed) {
        if (prepend) parent.prepend(button);
        else parent.append(button);
        button.dataset.place = place;
    }
    // The menu button keeps the menu and the star next to each other in the same corner.
    if (button.classList.contains('srm-star') && !inButtons) {
        const menuBtn = parent.querySelector('.srm-menu-btn');
        if (menuBtn && button.previousElementSibling !== menuBtn) menuBtn.after(button);
    }
    button.classList.toggle('mes_button', inButtons && button.classList.contains('srm-star'));
    button.classList.toggle('srm-free', !(inButtons && button.classList.contains('srm-star')));
    button.classList.toggle('srm-in-buttons', inButtons);
    button.classList.toggle('srm-inline', place === 'top-left' && parent !== el.querySelector('.mesAvatarWrapper'));
}

function onChatClick(event) {
    const menuBtn = event.target.closest('.srm-menu-btn');
    const starBtn = event.target.closest('.srm-star');
    const editBtn = event.target.closest('.mes_edit');
    const mesEl = event.target.closest('.mes[mesid]');
    if (!mesEl) return;
    const mes = Number(mesEl.getAttribute('mesid'));
    if (menuBtn) {
        event.preventDefault();
        event.stopPropagation();
        if (menu && menu.mes === mes && menu.anchor === menuBtn) closeMenu();
        else openMenu(mes, menuBtn);
    } else if (starBtn) {
        event.preventDefault();
        event.stopPropagation();
        toggleMessageStar(mes);
    } else if (editBtn) {
        const message = chat()[mes];
        if (isAi(message)) preEdit.set(mes, message.mes);
    }
}

function onChatKey(event) {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    if (!event.target.closest?.('.srm-menu-btn, .srm-star')) return;
    event.preventDefault();
    event.target.click();
}

/* ------------------------------------------------------------------------------------------
 * The menu of saved versions
 * ---------------------------------------------------------------------------------------- */
function openMenu(mes, anchor, scope = null) {
    closeMenu();
    const el = document.createElement('div');
    el.className = 'srm-menu';
    el.setAttribute('role', 'dialog');
    el.setAttribute('aria-label', `Saved versions of message #${mes}`);
    document.body.append(el);
    menu = { el, mes, anchor, scope, expanded: new Set(), armed: null };
    el.addEventListener('click', onMenuClick);
    renderMenu();
    placeMenu();
}

function closeMenu() {
    if (!menu) return;
    menu.el.remove();
    menu = null;
}

function placeMenu() {
    if (!menu) return;
    const el = menu.el;
    const narrow = window.innerWidth < 720;
    el.classList.toggle('srm-sheet', narrow);
    if (narrow) {
        el.style.left = el.style.top = el.style.maxHeight = '';
        return;
    }
    const rect = menu.anchor?.isConnected ? menu.anchor.getBoundingClientRect() : { left: 20, right: 20, top: 80, bottom: 80 };
    const width = el.offsetWidth;
    const room = 12;
    let left = Math.min(Math.max(room, rect.left), window.innerWidth - width - room);
    const below = window.innerHeight - rect.bottom - room;
    const above = rect.top - room;
    let top;
    let maxHeight;
    if (below >= 320 || below >= above) {
        top = rect.bottom + 6;
        maxHeight = below - 6;
    } else {
        maxHeight = Math.min(above - 6, 640);
        top = Math.max(room, rect.top - 6 - Math.min(el.scrollHeight, maxHeight));
    }
    el.style.left = `${left}px`;
    el.style.top = `${top}px`;
    el.style.maxHeight = `${Math.max(220, maxHeight)}px`;
}

function sortItems(entries) {
    return entries.sort((a, b) => (Number(b.item.starred) - Number(a.item.starred)) || (b.item.at - a.item.at));
}

function itemHtml({ item, temp }, currentText) {
    const expanded = menu.expanded.has(item.id);
    const inUse = norm(item.text) === norm(currentText);
    const armed = menu.armed === item.id;
    const classes = ['srm-item'];
    if (item.starred) classes.push('is-starred');
    if (inUse) classes.push('is-current');
    if (temp) classes.push('is-temp');
    if (expanded) classes.push('is-open');
    const tags = [];
    if (inUse) tags.push('<span class="srm-tag srm-tag-current">On message</span>');
    if (temp) tags.push('<span class="srm-tag srm-tag-temp">Not saved</span>');
    tags.push(`<span class="srm-tag">${escapeHtml(SOURCE_LABEL[item.source] ?? 'Saved')}</span>`);
    tags.push(`<span class="srm-when">${escapeHtml(timeAgo(item.at))} · ${norm(item.text).length} chars</span>`);
    return `
      <div class="${classes.join(' ')}" data-id="${item.id}">
        <div class="srm-text" role="button" tabindex="0" data-act="use" data-id="${item.id}" title="${inUse ? 'This version is on the message now' : 'Put this version on the message'}">${escapeHtml(item.text)}</div>
        <div class="srm-item-bar">
          <div class="srm-tags">${tags.join('')}</div>
          <div class="srm-item-actions">
            <button type="button" class="srm-ibtn srm-ibtn-star${item.starred ? ' is-on' : ''}" data-act="star" data-id="${item.id}" title="${item.starred ? 'Unstar' : 'Star'}" aria-pressed="${item.starred}"><i class="fa-${item.starred ? 'solid' : 'regular'} fa-star"></i></button>
            <button type="button" class="srm-ibtn" data-act="expand" data-id="${item.id}" title="${expanded ? 'Show less' : 'Show all'}"><i class="fa-solid fa-chevron-${expanded ? 'up' : 'down'}"></i></button>
            <button type="button" class="srm-ibtn srm-ibtn-del${armed ? ' is-armed' : ''}" data-act="delete" data-id="${item.id}" title="${armed ? 'Tap again to delete' : 'Delete'}">${armed ? 'Delete?' : '<i class="fa-solid fa-trash-can"></i>'}</button>
          </div>
        </div>
      </div>`;
}

function renderMenu() {
    if (!menu) return;
    const { mes } = menu;
    const message = chat()[mes];
    if (!message) {
        closeMenu();
        return;
    }
    const s = settings();
    const scope = menu.scope ?? s.link;
    const currentText = message.mes;
    const current = findItem(mes, currentText);
    const starred = Boolean(current?.item.starred);

    let body = '';
    let total = 0;
    let unstarred = 0;
    if (scope === 'chat') {
        const groups = new Map();
        const all = [
            ...savedList().map(item => ({ item, temp: false })),
            ...sessionList().filter(t => !savedList().some(s2 => s2.mes === t.mes && norm(s2.text) === norm(t.text))).map(item => ({ item, temp: true })),
        ];
        for (const entry of all) {
            if (!groups.has(entry.item.mes)) groups.set(entry.item.mes, []);
            groups.get(entry.item.mes).push(entry);
        }
        const order = [...groups.keys()].sort((a, b) => (a === mes ? -1 : b === mes ? 1 : b - a));
        for (const key of order) {
            const entries = sortItems(groups.get(key));
            total += entries.length;
            unstarred += entries.filter(e => !e.item.starred).length;
            const gone = !chat()[key];
            body += `<div class="srm-group">Message #${key}${key === mes ? ' · this one' : ''}${gone ? ' · no longer in the chat' : ''}</div>`;
            body += entries.map(e => itemHtml(e, key === mes ? currentText : chat()[key]?.mes)).join('');
        }
    } else {
        const entries = sortItems(slotItems(mes));
        total = entries.length;
        unstarred = entries.filter(e => !e.item.starred).length;
        body = entries.map(e => itemHtml(e, currentText)).join('');
    }

    if (!total) {
        body = `<div class="srm-empty">${s.mode === 'starred'
            ? 'Nothing kept yet. Tap the star on a message to keep the version it shows; rerolls you pass by also appear here until you reload.'
            : 'Nothing saved yet. Rerolls, regenerations and swipes of this message land here, and stay even if the message is deleted.'}</div>`;
    }
    const tempCount = scope === 'chat'
        ? sessionList().length
        : slotItems(mes).filter(e => e.temp).length;

    const scrollTop = menu.el.querySelector('.srm-list')?.scrollTop ?? 0;
    menu.el.innerHTML = `
      <div class="srm-menu-head">
        <div class="srm-menu-title">
          <b>Saved versions</b>
          <small>Message #${mes} · ${s.mode === 'starred' ? 'Saving starred only' : 'Saving all'}${scope === 'chat' ? ' · whole chat' : ''}</small>
        </div>
        <button type="button" class="srm-hbtn${starred ? ' is-on' : ''}" data-act="star-current" title="${starred ? 'Unstar the version on the message' : 'Star the version on the message'}"><i class="fa-${starred ? 'solid' : 'regular'} fa-star"></i></button>
        <button type="button" class="srm-hbtn" data-act="scope" title="${scope === 'chat' ? 'Show only this message\'s versions' : 'Show the whole chat\'s versions'}"><i class="fa-solid ${scope === 'chat' ? 'fa-message' : 'fa-comments'}"></i></button>
        <button type="button" class="srm-hbtn srm-hbtn-primary" data-act="compose" title="Compose a new version"><i class="fa-solid fa-pen-nib"></i><span>Compose</span></button>
        <button type="button" class="srm-hbtn" data-act="close" title="Close"><i class="fa-solid fa-xmark"></i></button>
      </div>
      <div class="srm-list">${body}</div>
      ${(unstarred || tempCount) ? `
      <div class="srm-menu-foot">
        ${tempCount ? '<small>"Not saved" versions are only kept until you reload. Star one to keep it.</small>' : '<span></span>'}
        ${unstarred ? `<button type="button" class="srm-hbtn srm-hbtn-text" data-act="clear">Clear unstarred (${unstarred})</button>` : ''}
      </div>` : ''}`;
    const list = menu.el.querySelector('.srm-list');
    if (list) list.scrollTop = scrollTop;
}

async function onMenuClick(event) {
    const target = event.target.closest('[data-act]');
    if (!target || !menu) return;
    const act = target.dataset.act;
    const id = target.dataset.id;
    const mes = menu.mes;
    if (act !== 'delete' && menu.armed) menu.armed = null;

    switch (act) {
        case 'close':
            closeMenu();
            return;
        case 'use': {
            const found = locate(id);
            if (!found) return;
            if (await replaceMessage(mes, found.item.text)) {
                toast('success', `Message #${mes} now shows that version.`);
            }
            return;
        }
        case 'star': {
            const found = locate(id);
            if (found) setStar(id, !found.item.starred);
            return;
        }
        case 'star-current':
            toggleMessageStar(mes);
            return;
        case 'expand': {
            const closing = menu.expanded.has(id);
            if (closing) menu.expanded.delete(id);
            else menu.expanded.add(id);
            renderMenu();
            // After closing a long version, bring it back into view instead of leaving you below it.
            if (closing) menu.el.querySelector(`.srm-item[data-id="${id}"]`)?.scrollIntoView({ block: 'nearest' });
            return;
        }
        case 'delete': {
            const found = locate(id);
            if (!found) return;
            // A starred version takes a second tap to delete.
            if (found.item.starred && menu.armed !== id) {
                menu.armed = id;
                renderMenu();
                return;
            }
            menu.armed = null;
            deleteItem(id);
            return;
        }
        case 'scope':
            menu.scope = (menu.scope ?? settings().link) === 'chat' ? 'message' : 'chat';
            renderMenu();
            placeMenu();
            return;
        case 'compose':
            closeMenu();
            openCompose(mes);
            return;
        case 'clear': {
            const scope = menu.scope ?? settings().link;
            const ok = await confirmBox('Clear unstarred versions?', scope === 'chat'
                ? 'Every unstarred version saved in this chat will be deleted. Starred ones stay.'
                : `Every unstarred version of message #${mes} will be deleted. Starred ones stay.`);
            if (!ok) return;
            clearUnstarred(scope === 'chat' ? null : mes);
            return;
        }
        default:
    }
}

function clearUnstarred(mes) {
    const keep = item => item.starred || (mes !== null && item.mes !== mes);
    const saved = savedList();
    const before = saved.length;
    for (let i = saved.length - 1; i >= 0; i--) if (!keep(saved[i])) saved.splice(i, 1);
    const session = sessionList();
    for (let i = session.length - 1; i >= 0; i--) if (!keep(session[i])) session.splice(i, 1);
    if (saved.length !== before) saveMeta();
    refreshSoon();
}

function onDocPointer(event) {
    if (!menu) return;
    if (menu.el.contains(event.target)) return;
    if (event.target.closest?.('.srm-menu-btn, .srm-browse')) return;
    closeMenu();
}

/* ------------------------------------------------------------------------------------------
 * Compose mode
 * ---------------------------------------------------------------------------------------- */
const draftKey = mes => `srm-draft:${chatId()}:${mes}`;

function readDraft(mes) {
    try {
        return sessionStorage.getItem(draftKey(mes));
    } catch {
        return null;
    }
}

function writeDraft(mes, text) {
    try {
        if (text === null) sessionStorage.removeItem(draftKey(mes));
        else sessionStorage.setItem(draftKey(mes), text);
    } catch { /* storage full or blocked: the draft just is not kept */ }
}

/** The versions compose mode can take pieces from. */
function composeSources(mes) {
    const message = chat()[mes];
    const out = [];
    const seen = new Set();
    const add = (label, text, extra = {}) => {
        const t = norm(text);
        if (!usable(t) || seen.has(t)) return false;
        seen.add(t);
        out.push({ label: typeof label === 'function' ? label() : label, text: String(text).replace(/\r\n?/g, '\n'), ...extra });
        return true;
    };
    if (message) add('On message', message.mes, { current: true });
    const scope = settings().link;
    const entries = scope === 'chat'
        ? [...savedList().map(item => ({ item })), ...sessionList().map(item => ({ item }))]
        : slotItems(mes);
    const sorted = sortItems(entries.map(e => ({ item: e.item })));
    let n = 0;
    for (const { item } of sorted) {
        const where = scope === 'chat' && item.mes !== mes ? ` · #${item.mes}` : '';
        add(() => `${item.starred ? '★ ' : ''}${SOURCE_LABEL[item.source] ?? 'Saved'} ${++n}${where}`, item.text, { starred: item.starred });
    }
    if (Array.isArray(message?.swipes)) {
        message.swipes.forEach((text, i) => add(`Swipe ${i + 1}/${message.swipes.length}`, text));
    }
    return out;
}

function splitChunks(text, mode) {
    const clean = String(text).replace(/\r\n?/g, '\n').trim();
    let paragraphs = clean.split(/\n\s*\n/).map(p => p.trim()).filter(Boolean);
    if (paragraphs.length === 1) paragraphs = clean.split(/\n/).map(p => p.trim()).filter(Boolean);
    if (mode !== 'sentences') return paragraphs;
    const out = [];
    for (const p of paragraphs) {
        const parts = p.match(/[^.!?…]+(?:[.!?…]+["'”’)\]*_~]*|$)\s*/g) ?? [p];
        for (const part of parts) if (part.trim()) out.push(part.trim());
    }
    return out;
}

function openCompose(mes) {
    closeCompose();
    const message = chat()[mes];
    if (!message) return;
    const draft = readDraft(mes);
    const sources = composeSources(mes);
    const el = document.createElement('div');
    el.className = 'srm-compose-backdrop';
    el.innerHTML = `
      <div class="srm-compose" role="dialog" aria-label="Compose a version of message #${mes}">
        <div class="srm-c-head">
          <div class="srm-menu-title">
            <b>Compose</b>
            <small>Message #${mes}${message.name ? ` · ${escapeHtml(message.name)}` : ''}</small>
          </div>
          <button type="button" class="srm-hbtn" data-act="close" title="Close (your draft is kept while this tab is open)"><i class="fa-solid fa-xmark"></i></button>
        </div>
        <div class="srm-c-body">
          <div class="srm-c-editor">
            <div class="srm-c-note" ${draft !== null ? '' : 'hidden'}>Your draft was restored. <button type="button" class="srm-link" data-act="reset">Start over from the message</button></div>
            <textarea class="srm-c-text" spellcheck="true" aria-label="Your version"></textarea>
            <div class="srm-c-tools">
              <button type="button" class="srm-hbtn srm-hbtn-text" data-act="undo" title="Undo the last change"><i class="fa-solid fa-rotate-left"></i><span>Undo</span></button>
              <button type="button" class="srm-hbtn srm-hbtn-text" data-act="reset" title="Replace the draft with the text on the message"><i class="fa-solid fa-arrows-rotate"></i><span>Start over</span></button>
              <span class="srm-c-count"></span>
            </div>
          </div>
          <div class="srm-c-sources">
            <div class="srm-c-label">Take pieces from</div>
            <div class="srm-c-chips" role="tablist"></div>
            <div class="srm-c-split">
              <div class="starkit-look-seg srm-seg" role="group" aria-label="Split into">
                <button type="button" class="starkit-look-btn" data-act="split" data-split="paragraphs">Paragraphs</button>
                <button type="button" class="starkit-look-btn" data-act="split" data-split="sentences">Sentences</button>
              </div>
              <button type="button" class="srm-hbtn srm-hbtn-text" data-act="insert-selection" title="Select text in the pieces below, then insert it at the cursor"><i class="fa-solid fa-i-cursor"></i><span>Insert selected</span></button>
              <button type="button" class="srm-hbtn srm-hbtn-text" data-act="insert-all" title="Insert this whole version at the cursor"><i class="fa-solid fa-angles-left"></i><span>Insert all</span></button>
            </div>
            <div class="srm-c-chunks"></div>
          </div>
        </div>
        <div class="srm-c-foot">
          <button type="button" class="srm-hbtn srm-hbtn-text" data-act="close">Close</button>
          <button type="button" class="srm-hbtn srm-hbtn-text" data-act="save" title="Add this version to the saved list without changing the message"><i class="fa-solid fa-floppy-disk"></i><span>Save to list</span></button>
          <button type="button" class="srm-hbtn srm-hbtn-primary" data-act="apply" title="Put this version on the message"><i class="fa-solid fa-check"></i><span>Use as message</span></button>
        </div>
      </div>`;
    document.body.append(el);

    const textarea = el.querySelector('.srm-c-text');
    textarea.value = draft ?? message.mes;
    compose = {
        el,
        mes,
        textarea,
        sources,
        source: sources.length > 1 ? 1 : 0,
        split: 'paragraphs',
        caret: { start: textarea.value.length, end: textarea.value.length },
        history: [],
        lastValue: textarea.value,
        burst: null,
        draftTimer: null,
    };

    const remember = () => {
        compose.caret = { start: textarea.selectionStart, end: textarea.selectionEnd };
    };
    for (const type of ['keyup', 'click', 'select', 'focus', 'blur']) textarea.addEventListener(type, remember);
    textarea.addEventListener('input', () => {
        // Typing is grouped into bursts so Undo steps back a burst at a time.
        if (!compose.burst) compose.history.push(compose.lastValue);
        clearTimeout(compose.burst);
        compose.burst = setTimeout(() => { if (compose) compose.burst = null; }, 900);
        compose.lastValue = textarea.value;
        remember();
        updateComposeCount();
        clearTimeout(compose.draftTimer);
        compose.draftTimer = setTimeout(() => compose && writeDraft(compose.mes, textarea.value), 400);
    });
    el.addEventListener('click', onComposeClick);
    // Pressing "Insert selected" must not clear the selection it is about to read.
    el.addEventListener('mousedown', event => {
        if (event.target.closest('[data-act="insert-selection"]')) event.preventDefault();
    });
    renderComposeSources();
    updateComposeCount();
    if (window.innerWidth >= 720) textarea.focus();
}

function closeCompose() {
    if (!compose) return;
    clearTimeout(compose.draftTimer);
    const { mes, textarea } = compose;
    const message = chat()[mes];
    if (message && norm(textarea.value) !== norm(message.mes)) writeDraft(mes, textarea.value);
    else writeDraft(mes, null);
    compose.el.remove();
    compose = null;
}

function updateComposeCount() {
    if (!compose) return;
    const count = compose.el.querySelector('.srm-c-count');
    count.textContent = `${norm(compose.textarea.value).length} chars`;
}

function renderComposeSources() {
    if (!compose) return;
    const { el, sources, source, split } = compose;
    el.querySelector('.srm-c-chips').innerHTML = sources.map((s, i) => `
      <button type="button" role="tab" class="srm-chip${i === source ? ' is-on' : ''}${s.starred ? ' is-starred' : ''}" data-act="source" data-i="${i}" aria-selected="${i === source}">${escapeHtml(s.label)}</button>`).join('')
        || '<span class="srm-empty">No other versions yet.</span>';
    el.querySelectorAll('[data-act="split"]').forEach(button => {
        const on = button.dataset.split === split;
        button.classList.toggle('is-on', on);
        button.setAttribute('aria-pressed', String(on));
    });
    const chosen = sources[source];
    const chunks = chosen ? splitChunks(chosen.text, split) : [];
    el.querySelector('.srm-c-chunks').innerHTML = chunks.map((chunk, i) => `
      <div class="srm-chunk">
        <button type="button" class="srm-chunk-add" data-act="chunk" data-i="${i}" title="Insert at the cursor" aria-label="Insert this piece at the cursor"><i class="fa-solid fa-plus"></i></button>
        <div class="srm-chunk-text">${escapeHtml(chunk)}</div>
      </div>`).join('') || '<div class="srm-empty">Pick a version above.</div>';
    compose.chunks = chunks;
}

/** Inserts text where the cursor was, with sensible spacing around it. */
function insertIntoCompose(text, kind) {
    if (!compose || !text) return;
    const { textarea } = compose;
    const value = textarea.value;
    const start = Math.min(compose.caret.start ?? value.length, value.length);
    const end = Math.min(Math.max(compose.caret.end ?? start, start), value.length);
    const before = value.slice(0, start);
    const after = value.slice(end);
    let pre = '';
    let post = '';
    if (kind === 'paragraph') {
        if (before && !before.endsWith('\n')) pre = '\n\n';
        else if (before.endsWith('\n') && !before.endsWith('\n\n')) pre = '\n';
        if (after && !after.startsWith('\n')) post = '\n\n';
    } else {
        if (before && !/\s$/.test(before)) pre = ' ';
        if (after && !/^\s/.test(after)) post = ' ';
    }
    const piece = pre + text + post;
    compose.history.push(value);
    clearTimeout(compose.burst);
    compose.burst = null;
    textarea.value = before + piece + after;
    const caret = before.length + piece.length;
    compose.caret = { start: caret, end: caret };
    compose.lastValue = textarea.value;
    try {
        textarea.setSelectionRange(caret, caret);
    } catch { /* not focused on some mobile browsers */ }
    updateComposeCount();
    writeDraft(compose.mes, textarea.value);
    // Show where the text went without opening the keyboard on phones.
    if (window.innerWidth >= 720) textarea.focus();
}

async function onComposeClick(event) {
    if (!compose) return;
    if (event.target === compose.el) {
        closeCompose();
        return;
    }
    const target = event.target.closest('[data-act]');
    if (!target) return;
    const { textarea, mes } = compose;
    switch (target.dataset.act) {
        case 'close':
            closeCompose();
            return;
        case 'source':
            compose.source = Number(target.dataset.i);
            renderComposeSources();
            return;
        case 'split':
            compose.split = target.dataset.split;
            renderComposeSources();
            return;
        case 'chunk': {
            const chunk = compose.chunks?.[Number(target.dataset.i)];
            insertIntoCompose(chunk, compose.split === 'sentences' ? 'sentence' : 'paragraph');
            return;
        }
        case 'insert-all': {
            const chosen = compose.sources[compose.source];
            if (chosen) insertIntoCompose(chosen.text.trim(), 'paragraph');
            return;
        }
        case 'insert-selection': {
            const selection = window.getSelection();
            const box = compose.el.querySelector('.srm-c-chunks');
            const text = selection && !selection.isCollapsed && box.contains(selection.anchorNode) ? selection.toString().trim() : '';
            if (!text) {
                toast('info', 'Select some text in the pieces first.');
                return;
            }
            insertIntoCompose(text, 'sentence');
            selection.removeAllRanges();
            return;
        }
        case 'undo': {
            if (!compose.history.length) {
                toast('info', 'Nothing to undo.');
                return;
            }
            textarea.value = compose.history.pop();
            compose.lastValue = textarea.value;
            compose.caret = { start: textarea.value.length, end: textarea.value.length };
            updateComposeCount();
            writeDraft(mes, textarea.value);
            return;
        }
        case 'reset': {
            const message = chat()[mes];
            if (!message) return;
            compose.history.push(textarea.value);
            textarea.value = message.mes;
            compose.lastValue = textarea.value;
            compose.caret = { start: textarea.value.length, end: textarea.value.length };
            compose.el.querySelector('.srm-c-note').hidden = true;
            writeDraft(mes, null);
            updateComposeCount();
            return;
        }
        case 'save': {
            if (!usable(textarea.value)) {
                toast('info', 'Write something first.');
                return;
            }
            capture(mes, textarea.value, 'compose', { persist: true, starred: settings().mode === 'starred' });
            toast('success', 'Saved to the list.');
            refreshSoon();
            return;
        }
        case 'apply': {
            const text = textarea.value;
            if (!usable(text)) {
                toast('info', 'Write something first.');
                return;
            }
            if (await replaceMessage(mes, text, { source: 'compose' })) {
                writeDraft(mes, null);
                compose.el.remove();
                compose = null;
                toast('success', `Message #${mes} now shows your version.`);
            }
            return;
        }
        default:
    }
}

/* ------------------------------------------------------------------------------------------
 * Settings panel
 * ---------------------------------------------------------------------------------------- */
const MODE_HELP = {
    all: 'Every reroll, regeneration and swipe is saved. Starred versions sit at the top of the list.',
    starred: 'Only versions you star are saved. Tap the star on a message to keep the version it shows. Versions you pass by are listed until you reload, so you can still star them.',
};
const LINK_HELP = {
    message: 'Each message\'s menu lists the versions saved for its message number, even after the message was deleted and replaced.',
    chat: 'Each message\'s menu lists every version saved in the chat, grouped by message number, and any of them can be put on that message.',
};

function segHtml(key, options) {
    const current = settings()[key];
    return `<div class="starkit-look-seg srm-seg" role="group">${options.map(([value, text]) => `
        <button type="button" class="starkit-look-btn${current === value ? ' is-on' : ''}" data-set="${key}" data-value="${value}" aria-pressed="${current === value}">${text}</button>`).join('')}</div>`;
}

function placeSelect(id, current) {
    return `<select id="${id}" class="text_pole">${PLACES.map(([value, text]) => `
        <option value="${value}"${current === value ? ' selected' : ''}>${text}</option>`).join('')}</select>`;
}

function renderSettings() {
    const box = document.querySelector('.srm-settings .srm-settings-body');
    if (!box) return;
    const s = settings();
    box.innerHTML = `
      <label class="checkbox_label" for="srm_enabled">
        <input type="checkbox" id="srm_enabled" ${s.enabled ? 'checked' : ''}>
        <span>Enabled</span>
      </label>
      <div class="srm-field">
        <label>What to save</label>
        ${segHtml('mode', [['all', 'Save all'], ['starred', 'Save only starred']])}
        <small>${MODE_HELP[s.mode] ?? ''}</small>
      </div>
      <div class="srm-field">
        <label>Saved versions belong to</label>
        ${segHtml('link', [['message', 'Message number'], ['chat', 'Whole chat']])}
        <small>${LINK_HELP[s.link] ?? ''}</small>
      </div>
      <div class="srm-field">
        <label for="srm_menu_place">Saved versions button</label>
        ${placeSelect('srm_menu_place', s.menuPlace)}
      </div>
      <div class="srm-field">
        <label for="srm_star_place">Star button</label>
        ${placeSelect('srm_star_place', s.starPlace)}
        <small>Both buttons can share a corner; the star then sits next to the versions button.</small>
      </div>
      <hr class="sysHR">
      <div class="srm-field">
        <label>This chat</label>
        <div class="srm-chatinfo"></div>
        <div class="srm-row">
          <div class="menu_button srm-browse" data-act="browse"><i class="fa-solid fa-layer-group"></i> Browse versions</div>
          <div class="menu_button" data-act="clear-chat"><i class="fa-solid fa-broom"></i> Clear unstarred</div>
        </div>
      </div>
      <div class="srm-help">
        <small>The <i class="fa-solid fa-layer-group"></i> button on each reply (bottom left unless you move it above) opens its saved versions: click one to put it on the message, or open Compose to write your own and paste in pieces of the others. The <i class="fa-regular fa-star"></i> button stars the version the message shows. Saved versions are stored in the chat file, so deleting messages does not delete them.</small>
      </div>`;
    renderChatInfo();
}

function renderChatInfo() {
    const info = document.querySelector('.srm-settings .srm-chatinfo');
    if (!info) return;
    if (!chatId()) {
        info.textContent = 'No chat open.';
        return;
    }
    const saved = savedList();
    const starred = saved.filter(item => item.starred).length;
    const temp = sessionList().length;
    const messages = new Set(saved.map(item => item.mes)).size;
    info.textContent = `${saved.length} saved (${starred} starred) across ${messages} message${messages === 1 ? '' : 's'}${temp ? ` · ${temp} not saved yet` : ''}.`;
}

async function onSettingsClick(event) {
    const seg = event.target.closest('[data-set]');
    if (seg) {
        const key = seg.dataset.set;
        const value = seg.dataset.value;
        const s = settings();
        if (s[key] === value) return;
        s[key] = value;
        saveSettings();
        if (key === 'mode' && value === 'all') {
            // Everything held in memory for this chat is saved now.
            const session = sessionList();
            if (session.length) {
                for (const item of [...session]) moveToSaved(item);
                saveMeta();
            }
            backfill();
        }
        renderSettings();
        refreshSoon();
        return;
    }
    const button = event.target.closest('[data-act]');
    if (!button) return;
    if (button.dataset.act === 'browse') {
        const list = chat();
        let mes = -1;
        for (let i = list.length - 1; i >= 0; i--) if (isAi(list[i])) { mes = i; break; }
        if (mes < 0) {
            toast('info', 'Open a chat with at least one reply first.');
            return;
        }
        event.stopPropagation();
        openMenu(mes, button, 'chat');
    } else if (button.dataset.act === 'clear-chat') {
        if (!chatId()) return;
        const ok = await confirmBox('Clear unstarred versions?', 'Every unstarred version saved in this chat will be deleted. Starred ones stay.');
        if (ok) clearUnstarred(null);
    }
}

function onSettingsChange(event) {
    const placeKey = { srm_menu_place: 'menuPlace', srm_star_place: 'starPlace' }[event.target.id];
    if (placeKey) {
        settings()[placeKey] = event.target.value;
        saveSettings();
        closeMenu();
        refreshSoon();
        return;
    }
    if (event.target.id !== 'srm_enabled') return;
    settings().enabled = event.target.checked;
    saveSettings();
    if (!event.target.checked) {
        closeMenu();
        closeCompose();
    }
    refreshSoon();
}

function addSettingsPanel() {
    const container = document.getElementById('extensions_settings2') || document.getElementById('extensions_settings');
    if (!container) throw new Error('Extensions settings container not found');
    container.insertAdjacentHTML('beforeend', `
      <div class="srm-settings">
        <div class="inline-drawer">
          <div class="inline-drawer-toggle inline-drawer-header">
            <b>Starkit Reroll Manager</b>
            <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
          </div>
          <div class="inline-drawer-content">
            <div class="srm-settings-body"></div>
          </div>
        </div>
      </div>`);
    const panel = container.querySelector('.srm-settings');
    panel.querySelector('.inline-drawer-content').append(buildStarkitLookControls());
    panel.addEventListener('click', onSettingsClick);
    panel.addEventListener('change', onSettingsChange);
    renderSettings();
}

/* ---------- Starkit look ----------
 * Three looks: Space Age (the default), Cosmic Arcade, and Classic, which follows your
 * SillyTavern theme. This extension has two choices of its own, which change only this extension:
 *   panelStyle  its settings panel
 *   style       everything outside it (the message buttons, the versions menu, compose mode)
 * They are saved in extensionSettings.starkit.ships.srm. The Starkit Hangar's choices are
 * saved at the top of extensionSettings.starkit and set every Starkit extension at once: they
 * clear each extension's own choice, and a choice left unset here follows the Hangar.
 * Cosmic Arcade is built on Space Age: both put the Space Age class on <body>, and Arcade adds
 * its own class, which recolours and reshapes the Space Age rules.
 * Every copy of the controls listens for "starkit:look" to stay in step. */
const STARKIT_ID = 'srm';
const STARKIT_LOOKS = [
    { key: 'panelStyle', cls: 'srm-space-age-panels', arcade: 'srm-arcade-panels', label: 'Settings panel', hint: 'These settings' },
    { key: 'style', cls: 'srm-space-age', arcade: 'srm-arcade', label: 'Outside the panel', hint: 'The versions menu, compose mode and message buttons' },
];
const STARKIT_THEMES = [
    { value: 'space-age', name: 'Space Age', note: "Retro '72 sunset stripes" },
    { value: 'arcade', name: 'Cosmic Arcade', note: 'Neon, pixel type and scanlines' },
    { value: 'classic', name: 'Classic', note: 'Follows your SillyTavern theme' },
];

function normalizeStarkitLook(value) {
    return value === 'classic' || value === 'arcade' ? value : 'space-age';
}

function getStarkitLook(key) {
    const all = SillyTavern.getContext().extensionSettings?.starkit ?? {};
    const own = all.ships?.[STARKIT_ID] ?? {};
    // Before there were two switches, "style" set both; the panels follow it until set on their own.
    const value = own[key] ?? (key === 'panelStyle' ? (all.panelStyle ?? all.style) : all.style);
    return normalizeStarkitLook(value);
}

function applyStarkitStyle() {
    try {
        for (const look of STARKIT_LOOKS) {
            const value = getStarkitLook(look.key);
            document.body.classList.toggle(look.cls, value !== 'classic');
            document.body.classList.toggle(look.arcade, value === 'arcade');
        }
    } catch { /* keep the current look */ }
}

// The Hangar, or this extension's own controls, changed a look.
document.addEventListener('starkit:look', applyStarkitStyle);

function setStarkitLook(key, value) {
    const c = SillyTavern.getContext();
    const isObject = v => v && typeof v === 'object';
    if (!isObject(c.extensionSettings.starkit)) c.extensionSettings.starkit = {};
    const all = c.extensionSettings.starkit;
    if (!isObject(all.ships)) all.ships = {};
    if (!isObject(all.ships[STARKIT_ID])) all.ships[STARKIT_ID] = {};
    all.ships[STARKIT_ID][key] = normalizeStarkitLook(value);
    c.saveSettingsDebounced();
    document.dispatchEvent(new CustomEvent('starkit:look'));
}

/** Three colour dots that preview a look. */
function starkitSwatch(value) {
    return `<span class="starkit-sw starkit-sw-${value}" aria-hidden="true"><i></i><i></i><i></i></span>`;
}

/** The two Look dropdowns, ready to drop into a settings drawer. */
function buildStarkitLookControls() {
    const box = document.createElement('div');
    box.className = 'starkit-look';
    let openKey = null;
    const paint = () => {
        box.innerHTML = '<div class="starkit-look-title">Look <small>this extension only</small></div>' + STARKIT_LOOKS.map(look => {
            const current = getStarkitLook(look.key);
            const theme = STARKIT_THEMES.find(t => t.value === current);
            const open = openKey === look.key;
            const options = STARKIT_THEMES.map(t => `
                <button type="button" role="option" class="starkit-dd-opt${t.value === current ? ' is-on' : ''}" data-key="${look.key}" data-value="${t.value}" aria-selected="${t.value === current}">
                    ${starkitSwatch(t.value)}<span class="starkit-dd-text"><b>${t.name}</b><small>${t.note}</small></span><i class="fa-solid fa-check starkit-dd-check" aria-hidden="true"></i>
                </button>`).join('');
            return `<div class="starkit-look-row">
                <div class="starkit-look-text"><span>${look.label}</span><small>${look.hint}</small></div>
                <div class="starkit-dd${open ? ' is-open' : ''}">
                    <button type="button" class="starkit-dd-btn" data-toggle="${look.key}" aria-haspopup="listbox" aria-expanded="${open}" aria-label="${look.label}: ${theme.name}">
                        ${starkitSwatch(current)}<span class="starkit-dd-name">${theme.name}</span><i class="fa-solid fa-chevron-down starkit-dd-chev" aria-hidden="true"></i>
                    </button>
                    <div class="starkit-dd-menu" role="listbox" aria-label="${look.label}"${open ? '' : ' hidden'}>${options}</div>
                </div>
            </div>`;
        }).join('');
    };
    box.addEventListener('click', event => {
        const toggle = event.target.closest('.starkit-dd-btn');
        if (toggle) {
            openKey = openKey === toggle.dataset.toggle ? null : toggle.dataset.toggle;
            paint();
            box.querySelector('.starkit-dd.is-open .starkit-dd-opt.is-on')?.focus();
            return;
        }
        const option = event.target.closest('.starkit-dd-opt');
        if (option) {
            openKey = null;
            setStarkitLook(option.dataset.key, option.dataset.value);
            box.querySelector(`.starkit-dd-btn[data-toggle="${option.dataset.key}"]`)?.focus();
        }
    });
    box.addEventListener('keydown', event => {
        if (event.key === 'Escape' && openKey) {
            const key = openKey;
            openKey = null;
            paint();
            box.querySelector(`.starkit-dd-btn[data-toggle="${key}"]`)?.focus();
            event.stopPropagation();
        }
    });
    // A tap anywhere else closes an open list.
    document.addEventListener('click', event => {
        // A tap on this box's own button redraws it, so its target is no longer on the page: skip those.
        if (openKey && event.target.isConnected && !box.contains(event.target)) { openKey = null; paint(); }
    });
    document.addEventListener('starkit:look', paint);
    paint();
    return box;
}

/* ------------------------------------------------------------------------------------------
 * SillyTavern events
 * ---------------------------------------------------------------------------------------- */
const GEN_TYPES = new Set(['normal', 'regenerate', 'swipe', 'continue']);

/** A finished reply is kept when it is a reroll, or when its message number already has versions. */
function keepReply(mes, kind, { onlyIfKnown = false } = {}) {
    const message = chat()[mes];
    if (!isAi(message)) return;
    const known = slotItems(mes).length > 0;
    const reroll = kind === 'regenerate' || kind === 'swipe' || (message.swipes?.length ?? 0) > 1;
    if (onlyIfKnown ? !known : !(reroll || known)) return;
    captureMessage(mes, kind === 'swipe' ? 'swipe' : kind === 'regenerate' ? 'regen' : 'reply');
}

function lastAiIndex() {
    const list = chat();
    const last = list.length - 1;
    return last >= 0 && isAi(list[last]) ? last : -1;
}

function bindEvents() {
    const { eventSource, event_types: E } = ctx();
    const on = (name, handler) => {
        if (!name) return;
        eventSource.on(name, (...args) => {
            try {
                handler(...args);
            } catch (error) {
                console.error(LOG, `failed handling ${name}`, error);
            }
        });
    };

    on(E.GENERATION_STARTED, (type, _options, dryRun) => {
        if (dryRun || !settings().enabled) return;
        lastGenType = type ?? 'normal';
        if (!GEN_TYPES.has(lastGenType)) return;
        generating = true;
        // Regenerating or swiping replaces what is there: keep it first.
        if (lastGenType === 'regenerate' || lastGenType === 'swipe') {
            const mes = lastAiIndex();
            if (mes >= 0) captureMessage(mes, lastGenType === 'swipe' ? 'swipe' : 'regen');
        }
        refreshSoon();
    });

    on(E.MESSAGE_RECEIVED, (mesId, type) => {
        const mes = Number(mesId);
        const kind = type ?? lastGenType ?? 'normal';
        if (!Number.isInteger(mes) || !GEN_TYPES.has(kind)) return;
        // While streaming, this can arrive before the text is complete: wait for the end.
        if (generating) pendingReply = { mes, kind };
        else keepReply(mes, kind);
        refreshSoon();
    });

    const finished = () => {
        if (!generating) return;
        generating = false;
        const pending = pendingReply;
        pendingReply = null;
        const mes = pending?.mes ?? lastAiIndex();
        if (mes >= 0) keepReply(mes, pending?.kind ?? lastGenType, { onlyIfKnown: !pending });
        refreshSoon();
    };
    on(E.GENERATION_ENDED, finished);
    on(E.GENERATION_STOPPED, finished);

    on(E.MESSAGE_SWIPED, mesId => {
        const mes = Number(mesId);
        if (Number.isInteger(mes)) captureMessage(mes, 'swipe');
        refreshSoon();
    });

    on(E.MESSAGE_EDITED, mesId => {
        const mes = Number(mesId);
        if (selfEdit || !Number.isInteger(mes)) return;
        const message = chat()[mes];
        const before = preEdit.get(mes);
        preEdit.delete(mes);
        if (!isAi(message)) return;
        if (before !== undefined && norm(before) !== norm(message.mes)) {
            capture(mes, before, 'original', { save: false });
            capture(mes, message.mes, 'edit', { save: false });
            saveMeta();
        } else if (slotItems(mes).length) {
            capture(mes, message.mes, 'edit');
        }
        refreshSoon();
    });

    on(E.CHAT_CHANGED, () => {
        closeMenu();
        closeCompose();
        generating = false;
        pendingReply = null;
        preEdit.clear();
        backfill();
        refreshSoon();
    });

    for (const name of [E.MESSAGE_DELETED, E.MESSAGE_SWIPE_DELETED, E.MESSAGE_UPDATED, E.MESSAGE_SENT,
        E.CHARACTER_MESSAGE_RENDERED, E.USER_MESSAGE_RENDERED, E.MORE_MESSAGES_LOADED]) {
        on(name, refreshSoon);
    }
}

function watchChat() {
    const chatEl = document.getElementById('chat');
    if (!chatEl) return;
    chatEl.addEventListener('click', onChatClick, true);
    chatEl.addEventListener('keydown', onChatKey);
    new MutationObserver(mutations => {
        // Only the message elements themselves, not the text inside them while it streams.
        if (mutations.some(m => [...m.addedNodes].some(n => n.nodeType === 1))) refreshSoon();
    }).observe(chatEl, { childList: true });
}

/* ------------------------------------------------------------------------------------------
 * Start
 * ---------------------------------------------------------------------------------------- */
function init() {
    try {
        applyStarkitStyle();
        settings();
        bindEvents();
        watchChat();
        document.addEventListener('pointerdown', onDocPointer, true);
        document.addEventListener('keydown', event => {
            if (event.key !== 'Escape') return;
            if (compose) closeCompose();
            else if (menu) closeMenu();
        });
        window.addEventListener('resize', () => placeMenu());
    } catch (error) {
        console.error(LOG, 'Failed to start', error);
        return;
    }
    try {
        addSettingsPanel();
    } catch (error) {
        console.error(LOG, 'Settings panel failed to load', error);
    }
    backfill();
    refreshSoon();
    console.log(LOG, `Loaded v${VERSION}`);
}

if (typeof window !== 'undefined' && window.SillyTavern?.getContext) {
    if (typeof window.jQuery === 'function') window.jQuery(() => init());
    else init();
}
