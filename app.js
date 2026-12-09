'use strict';
const $ = selector => document.querySelector(selector);
const config = window.FRIDGE_CONFIG;
const sharedMessage = document.getElementById('shared-message');
const controlMode = Boolean(sharedMessage) || new URLSearchParams(window.location.search).get('mode') === 'control';
const storageKey = 'fridge-board-v1';
const authKey = 'fridge-board-auth-v1';
const layoutKey = 'fridge-board-layout-v1';
const layout = {style:'grid', shopping:true, week:true, members:[], ...read(layoutKey)};
const boundary = new Intl.DateTimeFormat('en-CA', {timeZone:'Asia/Jerusalem', year:'numeric',month:'2-digit',day:'2-digit'});
const displayDate = new Intl.DateTimeFormat('he-IL', {timeZone:'UTC', weekday:'long',month:'long',day:'numeric'});
const shortDate = new Intl.DateTimeFormat('he-IL', {timeZone:'UTC', weekday:'long'});
const monthDayLabel = new Intl.DateTimeFormat('he-IL', {timeZone:'UTC', month:'long',day:'numeric'});
const clock = new Intl.DateTimeFormat('he-IL', {timeZone:'Asia/Jerusalem',hour:'2-digit',minute:'2-digit',hourCycle:'h23'});
const israelOffset = new Intl.DateTimeFormat('en-US',{timeZone:'Asia/Jerusalem',timeZoneName:'longOffset'});
const dayMilliseconds = 86400000;
const weekdays = ['ראשון','שני','שלישי','רביעי','חמישי','שישי','שבת'];
const months = ['ינואר','פברואר','מרץ','אפריל','מאי','יוני','יולי','אוגוסט','ספטמבר','אוקטובר','נובמבר','דצמבר'];
const defaultPeople = ['הורים','ילד/ה 1','ילד/ה 2'];
let localRows = read(storageKey) || [];
let session = config.url && config.key ? read(authKey) : null;
let rows = session ? [] : localRows;
let calendarRows = [];
const calendarSyncTime = new Intl.DateTimeFormat('he-IL',{
  timeZone:'Asia/Jerusalem',dateStyle:'short',timeStyle:'short'
});
let installPrompt;
let pendingWrites = 0;
let refreshing, renderingDay, noticeTimer, mutationVersion = 0;
function read(key) {
  try { return JSON.parse(localStorage.getItem(key)); } catch { return null; }
}
function store(key, value) { localStorage.setItem(key, JSON.stringify(value)); }
function dayNow(now = new Date()) {
  const parts = Object.fromEntries(boundary.formatToParts(now).map(x => [x.type,x.value]));
  return [parts.year,parts.month,parts.day].join('-');
}
function dateObject(day) { return new Date(day + 'T00:00:00Z'); }
function plusDays(day, count) {
  const date = dateObject(day);
  date.setUTCDate(date.getUTCDate() + count);
  return date.toISOString().slice(0,10);
}
function israelOffsetAt(timestamp) {
  const zone = israelOffset.formatToParts(timestamp).find(part => part.type === 'timeZoneName')?.value;
  const match = zone?.match(/^GMT([+-])(\d{2}):(\d{2})$/);
  if (!match) return 0;
  const [,sign,hours,minutes] = match;
  return (sign === '-' ? -1 : 1) * (Number(hours)*60 + Number(minutes))*60000;
}
function isExpiredLocalReminder(entry, cutoff) {
  if (entry.kind !== 'event' || entry.annual || !entry.event_date) return false;
  const wallTime = entry.event_time ?
    Date.parse(entry.event_date + 'T' + entry.event_time + 'Z') :
    dateObject(entry.event_date).getTime() + dayMilliseconds;
  if (!Number.isFinite(wallTime) || wallTime-dayMilliseconds > cutoff) return false;
  const before = wallTime - israelOffsetAt(wallTime-dayMilliseconds);
  const after = wallTime - israelOffsetAt(wallTime+dayMilliseconds);
  if (before === after) return before <= cutoff;
  // Match PostgreSQL's standard-time choice for repeated or skipped wall times.
  const matching = [before,after].filter(time => time + israelOffsetAt(time) === wallTime);
  return Math.max(...(matching.length ? matching : [before,after])) <= cutoff;
}
function pruneLocalReminders(now) {
  if (session) return false;
  const cutoff = now.getTime() - 2*dayMilliseconds;
  const next = localRows.filter(entry => !isExpiredLocalReminder(entry,cutoff));
  if (next.length === localRows.length) return false;
  try { store(storageKey,next); }
  catch { return false; }
  localRows = next;
  rows = next;
  return true;
}
function nextBirthday(baseDate, today) {
  let year = Number(today.slice(0,4));
  const monthDay = baseDate.slice(5);
  function inYear(candidateYear) {
    const leap = candidateYear % 4 === 0 && (candidateYear % 100 !== 0 || candidateYear % 400 === 0);
    return candidateYear + '-' + (monthDay === '02-29' && !leap ? '02-28' : monthDay);
  }
  if (inYear(year) < today) year++;
  return inYear(year);
}
function dateFromMessageMatch(match, today) {
  const {iso,day,month,year,dayOfMonth,monthName,monthYear,relative,weekday,shortDay,saturday} = match.groups;
  if (relative) return plusDays(today,['היום','מחר','מחרתיים'].indexOf(relative));
  if (weekday || shortDay || saturday) {
    const index = shortDay ? 'אבגדהוש'.indexOf(shortDay) : weekdays.indexOf(weekday ?? saturday);
    return plusDays(today,(index-dateObject(today).getUTCDay()+7)%7);
  }
  const yearText = year ?? monthYear ?? today.slice(0,4);
  const fullYear = yearText.length === 2 ? '20' + yearText : yearText;
  const monthText = month ?? String(months.indexOf(monthName) + 1);
  const candidate = iso ?? [fullYear,monthText.padStart(2,'0'),(day ?? dayOfMonth).padStart(2,'0')].join('-');
  const date = dateObject(candidate);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0,10) === candidate ? candidate : '';
}
function timeFromMessageMatch(match) {
  const {hour,minute,spoken,fraction,period} = match.groups;
  if (hour) return hour.padStart(2,'0') + ':' + minute;
  const spokenHours = ['','אחת','שתיים','שלוש','ארבע','חמש','שש','שבע','שמונה','תשע','עשר','אחת עשרה','שתים עשרה'];
  const label = spoken.replace(/^שתים$/, 'שתיים').replace(/^שתיים עשרה$/, 'שתים עשרה');
  let value = /^\d+$/.test(label) ? Number(label) : spokenHours.indexOf(label);
  // Without a part of day, an hour from one to twelve is ambiguous.
  if (value < 0 || !period && value >= 1 && value <= 12) return '';
  if (value >= 1 && value < 12 && period && period !== 'בבוקר') value += 12;
  if (value === 12 && (period === 'בלילה' || period === 'בבוקר')) value = 0;
  return String(value).padStart(2,'0') + (fraction === 'וחצי' ? ':30' : fraction === 'ורבע' ? ':15' : ':00');
}
const messageDates = new RegExp([
  /(?<![\d./])(?:בתאריך\s+|ביום\s+|ב[-־]\s*)?(?:(?<iso>\d{4}-\d{2}-\d{2})|(?<day>\d{1,2})[/.-](?<month>\d{1,2})(?:[/.-](?<year>\d{4}|\d{2}))?)(?!\d|[/.-]\d)/.source,
  /(?<!\d)(?:בתאריך\s+|ביום\s+|ב[-־]\s*)?(?<dayOfMonth>\d{1,2})\s+ב(?<monthName>ינואר|פברואר|מרץ|אפריל|מאי|יוני|יולי|אוגוסט|ספטמבר|אוקטובר|נובמבר|דצמבר)(?![א-ת])(?:\s+(?<monthYear>\d{4})(?!\d))?/.source,
  /(?<![א-ת])(?<relative>מחרתיים|מחר|היום)(?![א-ת])/.source,
  /(?<![א-ת])(?:ב?יום\s+(?:(?<weekday>ראשון|שני|שלישי|רביעי|חמישי|שישי|שבת)|(?<shortDay>[אבגדהוש])['׳]?)(?![א-ת])|ב(?<saturday>שבת)(?![א-ת]))/.source
].join('|'),'g');
const messageTimes = new RegExp([
  /(?<![\d:])(?:(?<![א-ת])(?:בשעה\s+|ב[-־]\s*))?(?<hour>[01]?\d|2[0-3]):(?<minute>[0-5]\d)(?![\d:])/.source,
  /(?<![א-ת])בשעה\s+(?<spoken>אחת עשרה|שת(?:י|יי)ם עשרה|1\d|2[0-3]|\d|אחת|שתיים|שתים|שלוש|ארבע|חמש|שש|שבע|שמונה|תשע|עשר)(?:\s+(?<fraction>וחצי|ורבע))?(?:\s+(?<period>בבוקר|בצהריים|אחר הצהריים|בערב|בלילה))?(?=\s|[.,!?]|$)/.source
].join('|'),'g');
function parseMessage(text, today, names) {
  const cleaned = text.replace(/[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g,'').trim();
  // WhatsApp can prefix copied messages with a timestamp and the sender's name.
  const normalized = cleaned.replace(/^\[[\d/.,:\s\u202f-]+\]\s*[^:\r\n]{1,60}:\s*/,'')
    .replace(/\s+/g,' ');
  const dates = [...normalized.matchAll(messageDates)];
  const times = [...normalized.matchAll(messageTimes)];
  const dateValues = new Set(dates.map(match => dateFromMessageMatch(match,today)));
  const timeValues = new Set(times.map(timeFromMessageMatch));
  const date = dateValues.size === 1 ? [...dateValues][0] : '';
  const time = timeValues.size === 1 ? [...timeValues][0] : '';
  const removed = [...(date ? dates : []),...(time ? times : [])];
  let recipient = 'כולם';
  const byLength = [...names].sort((a,b) => b.length-a.length);
  for (const name of byLength) {
    const label = name.replace(/[.*+?^$[\]{}()|\\]/g,'\\$&');
    const addressed = normalized.match(new RegExp(
      '^(?:(?:עבור|לכבוד)\\s+)?' + label +
      '(?:\\s*[,!;:־–—-]\\s*|\\s+(?=תזכורת|מחר|מחרתיים|היום|ביום|יש\\s|צריך\\s|נא\\s)|$)' +
      '|(?:^|(?<=\\s))(?:עבור\\s+|מיועד(?:ת)?\\s+ל[־-]?\\s*)' + label + '(?=\\s|[,.:;!?]|$)'
    ));
    if (!addressed) continue;
    recipient = name;
    removed.push(addressed);
    break;
  }
  let title = normalized;
  for (const match of removed.sort((a,b) => b.index-a.index)) {
    title = title.slice(0,match.index) + ' ' + title.slice(match.index+match[0].length);
  }
  title = title.replace(/\s+/g,' ').replace(/^[\s,.:;־–—-]+/,'')
    .replace(/^(?:תזכורת|הודעה)\s*[:־–—-]\s*/,'')
    .replace(/^(?:(?:צריך|צריכה|נא|יש)\s+)(?=ל[א-ת])/,'')
    .replace(/\s+עד(?=[\s,.!?]*$)/,'').replace(/[\s,.:;!?־–—-]+$/,'').trim();
  return {date,time,recipient,title:title.slice(0,200)};
}
function node(tag, value, className) {
  const el = document.createElement(tag);
  if (value) el.textContent = value;
  if (className) el.className = className;
  return el;
}
function message(value) {
  const openDialog = $('dialog[open]');
  const box = openDialog?.querySelector('.dialog-message') || $('#alert');
  box.textContent = value;
  box.hidden = !value;
  clearTimeout(noticeTimer);
  if (value) noticeTimer = setTimeout(() => {box.hidden = true;}, 8500);
}
function people() {
  const roster = rows.find(entry => entry.kind === 'roster');
  if (roster) return roster.participant_names;
  const custom = rows.filter(x => x.kind === 'person').map(x => x.title);
  return custom.length ? [...new Set(['הורים',...custom])] : defaultPeople;
}
function members() {
  if (rows.some(entry => entry.kind === 'roster')) return people();
  return [...new Set([...people(),...rows.filter(x => x.kind === 'event' && x.recipient !== 'כולם').map(x => x.recipient)])];
}
function orderedMembers() {
  const available = members();
  return [...new Set([...layout.members.filter(name => available.includes(name)), ...available])];
}
function applyLayout() {
  if (controlMode) return;
  $('#shopping-panel').hidden = !layout.shopping;
  $('#board-notices').hidden = !layout.week;
  $('#sidebar').hidden = !layout.shopping;
  document.body.classList.toggle('without-sidebar', $('#sidebar').hidden);
  $('#people').classList.toggle('stacked',layout.style === 'list');
}
function saveLayout() {
  try { store(layoutKey,layout); } catch { message('הדפדפן לא מאפשר לשמור את סידור המסך'); }
  applyLayout();
}
function renderMemberOrder(focusKey) {
  const order = orderedMembers();
  const controls = new Map();
  $('#member-order').replaceChildren(...order.map((name,index) => {
    const item = node('li');
    const actions = node('div','','order-actions');
    for (const [delta, label] of [[-1,'מוקדם יותר'],[1,'מאוחר יותר']]) {
      const button = node('button',label,'ghost dark');
      button.type = 'button';
      button.disabled = index + delta < 0 || index + delta >= order.length;
      button.setAttribute('aria-label','העברת ' + name + ' ' + label);
      controls.set(name + delta,button);
      button.addEventListener('click', () => {
        const next = order.slice();
        [next[index],next[index + delta]] = [next[index + delta],next[index]];
        layout.members = next;
        saveLayout();
        render();
        renderMemberOrder(name + delta);
      });
      actions.append(button);
    }
    item.append(node('span',name),actions);
    return item;
  }));
  const focus = controls.get(focusKey);
  if (focus && !focus.disabled) focus.focus();
  else if (focusKey) $('#layout-style').focus();
}
const cardDialog = $('#card-dialog');
let cardRecipient = null;
function renderCardDialog(scheduled, today) {
  $('#card-heading').textContent = cardRecipient === 'כולם' ? 'הכרטיס לכולם' : cardRecipient;
  $('#rename-card').hidden = cardRecipient === 'כולם' || !members().includes(cardRecipient);
  const entries = scheduled.filter(entry => entry.recipient === cardRecipient && entry.event_date >= today);
  $('#card-messages').replaceChildren(...(entries.length ? entries.map(entry => editableEntry(entry,[
    displayDate.format(dateObject(entry.event_date)),entry.event_time?.slice(0,5),
    entry.google ? 'יומן Google' : entry.urgent ? 'חשוב' : ''
  ])) : [node('li','אין הודעות קרובות בכרטיס הזה','empty')]));
}
function calendarEventKey(entry) {
  return JSON.stringify([entry.slot,entry.external_id]);
}
function openGoogleEvent(entry) {
  $('#google-event-heading').textContent = entry.title;
  $('#google-event-when').textContent = [
    displayDate.format(dateObject(entry.event_date)),entry.event_time?.slice(0,5)
  ].filter(Boolean).join(' · ');
  const description = $('#google-event-description');
  description.textContent = entry.description ?? '';
  description.hidden = !entry.description;
  $('#google-event-dialog').showModal();
}
function render() {
  const today = dayNow();
  renderingDay = today;
  const uniqueCalendar = new Map();
  for (const entry of calendarRows) {
    const key = JSON.stringify([entry.external_id,entry.event_date,entry.event_time]);
    if (!uniqueCalendar.has(key) || !uniqueCalendar.get(key).description && entry.description) {
      uniqueCalendar.set(key,entry);
    }
  }
  const events = [...rows.filter(entry => entry.kind === 'event'), ...uniqueCalendar.values()];
  const scheduled = events.filter(entry => !entry.annual)
    .sort((a,b) => (a.event_date+(a.event_time || '')).localeCompare(b.event_date+(b.event_time || '')));
  const birthdays = events.filter(entry => entry.annual)
    .map(entry => ({entry, date:nextBirthday(entry.event_date,today)}))
    .sort((a,b) => a.date.localeCompare(b.date) || a.entry.title.localeCompare(b.entry.title,'he'));
  const greetings = birthdays.filter(birthday => birthday.date === today);
  $('#birthday-today').hidden = controlMode || !greetings.length;
  $('#birthday-greetings').replaceChildren(...greetings.map(({entry}) => {
    const card = node('div','','birthday-greeting');
    const icon = node('span','🎉','birthday-icon');
    icon.setAttribute('aria-hidden','true');
    const text = node('div');
    text.append(node('h2','היום יום הולדת ל' + entry.title),node('p','מזל טוב, ' + entry.title + '!'));
    card.append(icon,text);
    return card;
  }));
  const peopleSection = $('#people');
  const focusedCard = peopleSection.contains(document.activeElement) ? document.activeElement.dataset.recipient : null;
  peopleSection.replaceChildren();
  const palette = members();
  const daily = scheduled.filter(entry => entry.event_date === today ||
    (entry.urgent && entry.recipient !== 'כולם' && entry.event_date > today));
  const cards = orderedMembers();
  if (daily.some(entry => entry.recipient === 'כולם')) cards.push('כולם');
  if (!cards.length) peopleSection.append(node('p','אין כרטיסים כרגע. אפשר להוסיף דרך בני הבית.','empty'));
  for (const person of cards) {
    const shared = person === 'כולם';
    const card = node('article','',shared ? 'person' : 'person tone-' + palette.indexOf(person) % 4);
    card.append(node('h2',shared ? 'לכולם' : person));
    const own = daily.filter(entry => entry.recipient === person);
    if (!own.length) card.append(node('p','אין הודעות להיום','empty'));
    for (const entry of own) {
      const event = node('div','','event');
      const when = entry.event_date === today ? 'היום' : entry.event_date === plusDays(today,1) ? 'מחר' : shortDate.format(dateObject(entry.event_date));
      event.append(node('strong',entry.title),node('span', [entry.urgent ? 'חשוב' : '',when,entry.event_time?.slice(0,5)].filter(Boolean).join(' · ')));
      if (entry.description) event.append(node('p',entry.description,'calendar-snippet'));
      card.append(event);
    }
    const editCard = node('button','','person-edit');
    editCard.type = 'button';
    editCard.dataset.recipient = person;
    editCard.setAttribute('aria-label','עריכת הכרטיס של ' + (shared ? 'כולם' : person));
    editCard.setAttribute('aria-haspopup','dialog');
    const editLabel = node('span','עריכה');
    editLabel.setAttribute('aria-hidden','true');
    editCard.append(editLabel);
    editCard.addEventListener('click',() => {
      cardRecipient = person;
      renderCardDialog(scheduled,today);
      cardDialog.showModal();
    });
    card.append(editCard);
    peopleSection.append(card);
    if (person === focusedCard) editCard.focus({preventScroll:true});
  }
  const weekEnd = plusDays(today,6);
  const upcoming = scheduled.filter(entry => entry.event_date > today && entry.event_date <= weekEnd);
  renderNotices(upcoming.map(entry => ({
    id:entry.google ? null : entry.id,
    calendar:entry.google ? calendarEventKey(entry) : null,
    label:[displayDate.format(dateObject(entry.event_date)),entry.event_time?.slice(0,5),entry.recipient,entry.title]
      .filter(Boolean).join(' · ')
  })));
  if (controlMode) {
    const future = scheduled.filter(entry => entry.event_date >= today);
    const eventItem = entry => editableEntry(entry,[
      displayDate.format(dateObject(entry.event_date)),entry.event_time?.slice(0,5),entry.recipient,entry.google ? 'יומן Google' : entry.urgent ? 'חשוב' : ''
    ]);
    const entries = future.map(eventItem);
    if (!entries.length) entries.push(node('li','אין הודעות קרובות. אפשר להוסיף הודעה למעלה.','empty'));
    $('#event-list').replaceChildren(...entries);
    const past = scheduled.filter(entry => !entry.google && entry.event_date < today).reverse();
    $('#past-events').hidden = !past.length;
    $('#past-event-list').replaceChildren(...past.map(eventItem));
    const birthdayEntries = birthdays.map(({entry,date}) => editableEntry(entry,[monthDayLabel.format(dateObject(date))]));
    if (!birthdayEntries.length) birthdayEntries.push(node('li','לא נשמרו ימי הולדת.','empty'));
    $('#birthdays-list').replaceChildren(...birthdayEntries);
  }
  if ($('#participants-dialog').open) renderParticipants();
  if (cardDialog.open) renderCardDialog(scheduled,today);
  const list = $('#shopping-list');
  list.replaceChildren(...rows.filter(x => x.kind === 'shopping').map(item => {
    const input = node('input');
    input.type = 'checkbox';
    input.checked = item.completed;
    input.addEventListener('change', async () => {
      input.disabled = true;
      try { await updateEntry(item.id,{completed:input.checked}); }
      catch (error) { render(); message(error.message); }
    });
    const label = node('label');
    label.append(input,node('span',item.title));
    const li = node('li');
    li.append(label,entryDeleteButton(item,li));
    return li;
  }));
  updateClock();
}
function updateClock() {
  const now = new Date();
  const today = dayNow(now);
  $('#clock').textContent = clock.format(now);
  $('#date-label').textContent = displayDate.format(dateObject(today));
  if (pruneLocalReminders(now) || renderingDay && renderingDay !== today) render();
}
let notices = [];
let noticeFrame;
function renderNotices(upcoming) {
  if (JSON.stringify(upcoming) === JSON.stringify(notices) && $('#upcoming').firstChild) return;
  notices = upcoming;
  refreshNoticeLoop();
}
function refreshNoticeLoop() {
  if (noticeFrame) return;
  noticeFrame = requestAnimationFrame(() => {
    noticeFrame = 0;
    const strip = $('#upcoming');
    const group = node('div','','notice-group');
    const items = notices.map(({id,calendar,label}) => {
      const item = node(id || calendar ? 'button' : 'span',label,'notice-item');
      if (id || calendar) {
        item.type = 'button';
        if (calendar) item.dataset.calendarEvent = calendar;
        else item.dataset.reminder = id;
        item.setAttribute('aria-label',(calendar ? 'פרטי אירוע · ' : 'עריכת הודעה · ') + label);
      }
      return item;
    });
    if (!items.length) items.push(node('span','אין כרגע הודעות נוספות','notice-item'));
    group.append(...items);
    const track = node('div','','notice-track');
    track.append(group);
    strip.replaceChildren(track);

    const viewport = strip.clientWidth;
    const groupWidth = group.getBoundingClientRect().width;
    if (!notices.length || !viewport || !groupWidth || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;

    const repeats = Math.ceil(viewport / groupWidth);
    for (let index = 1; index < repeats; index++) {
      for (const item of items) {
        const copy = item.cloneNode(true);
        copy.setAttribute('aria-hidden','true');
        if (copy instanceof HTMLButtonElement) copy.tabIndex = -1;
        group.append(copy);
      }
    }
    const duplicate = group.cloneNode(true);
    duplicate.setAttribute('aria-hidden','true');
    for (const button of duplicate.querySelectorAll('button')) button.tabIndex = -1;
    track.append(duplicate);
    const distance = group.getBoundingClientRect().width;
    track.style.setProperty('--notice-distance',distance + 'px');
    track.style.setProperty('--notice-duration',distance / 42 + 's');
    track.classList.add('running');
  });
}
$('#upcoming').addEventListener('click',event => {
  const button = event.target.closest('button');
  if (button?.dataset.calendarEvent) {
    const entry = calendarRows.find(item => calendarEventKey(item) === button.dataset.calendarEvent);
    if (entry) openGoogleEvent(entry);
    return;
  }
  const id = button?.dataset.reminder;
  if (!id) return;
  const entry = rows.find(item => item.id === id && item.kind === 'event' && !item.annual);
  if (entry) openEditor(entry);
});
async function request(path, method = 'GET', body, token, prefer) {
  const headers = {apikey:config.key};
  if (token) headers.Authorization = 'Bearer ' + token;
  if (body) headers['Content-Type'] = 'application/json';
  if (prefer) headers.Prefer = prefer;
  const writes = method !== 'GET';
  if (writes) pendingWrites++;
  try {
    const response = await fetch(config.url + path,{method,headers,body:body ? JSON.stringify(body) : undefined,cache:'no-store'});
    if (!response.ok) {
      const error = await response.json().catch(() => ({}));
      throw new Error(error.msg || error.message || 'לא הצלחנו להתחבר ללוח המשפחתי');
    }
    return response.status === 204 ? null : await response.json();
  } finally {
    if (writes) pendingWrites--;
  }
}
function setSession(next) {
  store(authKey,next);
  session = next;
}
async function accessToken() {
  if ((session.expires_at || 0) > Date.now()/1000 + 45) return session.access_token;
  if (!refreshing) {
    const current = session;
    refreshing = request('/auth/v1/token?grant_type=refresh_token','POST',{refresh_token:current.refresh_token}).then(next => {
      if (session === current) setSession(next);
      return next.access_token;
    }).finally(() => {refreshing = null;});
  }
  return refreshing;
}
async function sync() {
  if (!session) return;
  const account = session.user?.id;
  const version = mutationVersion;
  try {
    const token = await accessToken();
    const [result, imported] = await Promise.all([
      request('/rest/v1/fridge_entries?select=*&order=created_at.asc','GET',null,token),
      request('/rest/v1/fridge_calendar_events?select=slot,external_id,title,event_date,event_time,description&order=event_date.asc,external_id.asc,slot.asc','GET',null,token).catch(() => null)
    ]);
    if (session?.user?.id !== account || version !== mutationVersion) return;
    const nextCalendar = imported ? imported.map(entry => ({...entry,recipient:'כולם',google:true})) : calendarRows;
    $('#sync-status').textContent = 'הלוח מסונכרן';
    if (JSON.stringify(rows) !== JSON.stringify(result) || JSON.stringify(calendarRows) !== JSON.stringify(nextCalendar)) {
      rows = result;
      calendarRows = nextCalendar;
      render();
    }
  } catch {
    if (session?.user?.id === account) $('#sync-status').textContent = 'הסנכרון ממתין לחיבור';
  }
}
function setLocal(next) {
  store(storageKey,next);
  localRows = next;
  rows = next;
  render();
}
async function addEntry(entry) {
  await addEntries([entry]);
}
async function addEntries(entries) {
  if (!session) {
    const created = entries.map(entry => ({...entry,id:globalThis.crypto?.randomUUID?.() || String(Date.now()+Math.random())}));
    setLocal([...rows,...created]);
    return;
  }
  const account = session.user?.id;
  const token = await accessToken();
  const body = entries.length === 1 ? entries[0] : entries;
  const created = await request('/rest/v1/fridge_entries','POST',body,token,'return=representation');
  mutationVersion++;
  if (session?.user?.id === account) {
    const addedIds = new Set(created.map(entry => entry.id));
    rows = [...rows.filter(entry => !addedIds.has(entry.id)),...created];
    render();
  }
}
async function updateEntry(id, changes) {
  if (!session) { setLocal(rows.map(x => x.id === id ? {...x,...changes} : x)); return; }
  const account = session.user?.id;
  const token = await accessToken();
  const [updated] = await request('/rest/v1/fridge_entries?id=eq.'+encodeURIComponent(id),'PATCH',changes,token,'return=representation');
  if (!updated) throw new Error('הפריט הזה לא נמצא בלוח');
  mutationVersion++;
  if (session?.user?.id === account) { rows = rows.map(x => x.id === id ? updated : x); render(); }
}
async function deleteBoardEntry({id,kind}) {
  if (kind !== 'event' && kind !== 'shopping') throw new Error('לא ניתן למחוק את הפריט הזה');
  const remaining = entry => entry.id !== id || entry.kind !== kind;
  if (!session) { setLocal(rows.filter(remaining)); return; }
  const account = session.user?.id;
  const token = await accessToken();
  await request('/rest/v1/fridge_entries?id=eq.'+encodeURIComponent(id)+'&kind=eq.'+kind,'DELETE',null,token);
  mutationVersion++;
  if (session?.user?.id === account) {
    rows = rows.filter(remaining);
    render();
  }
}
async function submit(form, action) {
  const buttons = Array.from(form.querySelectorAll('button'));
  buttons.forEach(button => {button.disabled = true;});
  try { await action(); } catch (error) { message(error.message); }
  finally { buttons.forEach(button => {button.disabled = false;}); }
}
const eventForm = $('#event-form');
let editingId = null;
let editingBirthday = false;
let activeVoice;
function entryDeletionLabels(entry) {
  if (entry.kind === 'shopping') return ['פריט הקנייה','פריט הקנייה נמחק'];
  if (entry.annual) return ['יום ההולדת של','יום ההולדת נמחק'];
  return ['ההודעה','ההודעה נמחקה'];
}
function confirmEntryDeletion(entry, container, afterDelete) {
  const [noun,success] = entryDeletionLabels(entry);
  if (!window.confirm('למחוק את ' + noun + ' ״' + entry.title + '״?')) return;
  return submit(container,async () => {
    await deleteBoardEntry(entry);
    afterDelete?.();
    message(success);
  });
}
function entryDeleteButton(entry, container) {
  const remove = node('button','מחיקה','ghost delete-message');
  remove.type = 'button';
  remove.setAttribute('aria-label','מחיקת ' + entry.title);
  remove.addEventListener('click',() => confirmEntryDeletion(entry,container));
  return remove;
}
function editableEntry(entry, metadata) {
  const item = node('li');
  const detail = node('div');
  detail.append(node('strong',entry.title),node('span',metadata.filter(Boolean).join(' · ')));
  item.append(detail);
  if (entry.google) {
    const details = node('button','פרטים','ghost dark');
    details.type = 'button';
    details.setAttribute('aria-label','פרטי ' + entry.title);
    details.addEventListener('click',() => openGoogleEvent(entry));
    item.append(details);
  } else {
    const actions = node('div','','message-actions');
    const edit = node('button','עריכה','ghost dark');
    edit.type = 'button';
    edit.setAttribute('aria-label','עריכת ' + entry.title);
    edit.addEventListener('click',() => openEditor(entry));
    actions.append(edit,entryDeleteButton(entry,actions));
    item.append(actions);
  }
  return item;
}
function birthdayDate(rawDay, rawMonth) {
  const day = Number(rawDay);
  const month = Number(rawMonth);
  if (!Number.isInteger(day) || day < 1 || day > 31 ||
      !Number.isInteger(month) || month < 1 || month > 12) return null;
  const candidate = '2000-' + String(month).padStart(2,'0') + '-' + String(day).padStart(2,'0');
  const parsed = dateObject(candidate);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0,10) === candidate ? candidate : null;
}
function updateEventLabels() {
  $('#event-heading').textContent = editingBirthday ? (editingId ? 'עריכת יום הולדת' : 'יום הולדת חדש') : (editingId ? 'עריכת הודעה' : 'הודעה חדשה');
  $('#entry-title-text').textContent = editingBirthday ? 'למי יש יום הולדת?' : 'מה קורה?';
  eventForm.elements.title.placeholder = editingBirthday ? 'למשל יובל' : 'למשל אסיפת הורים';
  $('#save-event').textContent = editingBirthday ? 'שמירת יום הולדת' : 'שמירת הודעה';
  $('#delete-event').textContent = editingBirthday ? 'מחיקת יום הולדת' : 'מחיקת הודעה';
  $('#delete-event').hidden = !editingId;
  $('#message-fields').hidden = editingBirthday;
  $('#message-sources').hidden = editingBirthday;
  $('#birthday-fields').hidden = !editingBirthday;
  for (const field of $('#message-fields').querySelectorAll('input,textarea,select')) field.disabled = editingBirthday;
  for (const field of $('#birthday-fields').querySelectorAll('input,select')) field.disabled = !editingBirthday;
}
function populateRecipients(selected) {
  const select = eventForm.elements.person;
  const names = members();
  select.replaceChildren(...[...names,'כולם'].map(value => {
    const option = node('option',value); option.value = value; return option;
  }));
  select.value = selected === 'כולם' || names.includes(selected) ? selected : names[0] ?? 'כולם';
}
function showPasteField(show = false) {
  $('#paste-fields').hidden = !show;
  $('#paste-event').setAttribute('aria-expanded',String(show));
}
function openEditor(entry = null, birthday = false) {
  eventForm.reset();
  showPasteField();
  editingId = entry?.id ?? null;
  populateRecipients(entry?.recipient);
  const date = entry?.event_date ?? plusDays(dayNow(),1);
  editingBirthday = entry ? Boolean(entry.annual) : birthday;
  eventForm.elements.date.value = date;
  eventForm.elements.birthDay.value = Number(date.slice(8,10));
  eventForm.elements.birthMonth.value = String(Number(date.slice(5,7)));
  if (entry) {
    eventForm.elements.title.value = entry.title;
    eventForm.elements.time.value = entry.event_time?.slice(0,5) ?? '';
    eventForm.elements.urgent.checked = entry.urgent;
  }
  updateEventLabels();
  $('#event-dialog').showModal();
}
$('#add-event').addEventListener('click', () => openEditor());
$('#add-birthday').addEventListener('click', () => openEditor(null,true));
function fillMessageFromText(text) {
  const today = dayNow();
  const {title,date,time,recipient} = parseMessage(text,today,members());
  eventForm.elements.title.value = title;
  eventForm.elements.date.value = date;
  eventForm.elements.time.value = time;
  populateRecipients(recipient);
  if (recipient === 'כולם' && initialMessageSync) {
    const pasted = eventForm.elements.pasted.value;
    initialMessageSync.then(() => {
      const fields = eventForm.elements;
      if (!$('#event-dialog').open || fields.pasted.value !== pasted ||
          fields.title.value !== title || fields.person.value !== recipient) return;
      const updated = parseMessage(text,today,members());
      if (updated.recipient === 'כולם') return;
      populateRecipients(updated.recipient);
      fields.title.value = updated.title;
    });
  }
}
eventForm.elements.pasted.addEventListener('input',event => fillMessageFromText(event.currentTarget.value));
$('#paste-event').addEventListener('click',() => {
  stopVoice();
  showPasteField(true);
  eventForm.elements.pasted.focus();
});
$('#manual-event').addEventListener('click',() => {
  stopVoice();
  showPasteField();
  eventForm.elements.title.focus();
});
function stopVoice() {
  if (!activeVoice) return;
  const {recognition, button} = activeVoice;
  activeVoice = null;
  button.setAttribute('aria-pressed','false');
  button.querySelector('span').textContent = 'הכתבה';
  recognition.abort();
}
function dictate(button, fill) {
  const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SpeechRecognition) {
    message('הכתבה מובנית אינה זמינה בדפדפן הזה. אפשר להשתמש במיקרופון של מקלדת הטלפון.');
    return;
  }
  if (activeVoice?.button === button) { activeVoice.recognition.stop(); return; }
  stopVoice();
  const recognition = new SpeechRecognition();
  recognition.lang = 'he-IL';
  recognition.continuous = false;
  recognition.interimResults = false;
  activeVoice = {recognition,button};
  button.setAttribute('aria-pressed','true');
  button.querySelector('span').textContent = 'מקשיב…';
  function finish(text) {
    if (activeVoice?.recognition !== recognition) return false;
    activeVoice = null;
    button.setAttribute('aria-pressed','false');
    button.querySelector('span').textContent = 'הכתבה';
    if (text) message(text);
    return true;
  }
  recognition.onresult = event => {
    const transcript = Array.from(event.results).map(result => result[0].transcript).join(' ').trim();
    if (finish(transcript ? '' : 'לא זוהה דיבור. אפשר לנסות שוב.') && transcript) fill(transcript);
  };
  recognition.onerror = event => {
    const issues = {
      'not-allowed':'אפשרו גישה למיקרופון בדפדפן כדי להכתיב.',
      'service-not-allowed':'הדפדפן לא אפשר זיהוי דיבור. אפשר להשתמש במיקרופון של המקלדת.',
      'audio-capture':'לא נמצא מיקרופון זמין.',
      'no-speech':'לא זוהה דיבור. אפשר לנסות שוב.'
    };
    finish(issues[event.error] || 'לא הצלחנו לזהות את הדיבור. אפשר לנסות שוב או להקליד.');
  };
  recognition.onend = () => finish('לא זוהה דיבור. אפשר לנסות שוב.');
  try { recognition.start(); }
  catch { finish('ההכתבה לא התחילה. אפשר להשתמש במיקרופון של המקלדת.'); }
}
$('#voice-event').addEventListener('click',event => {
  showPasteField();
  dictate(event.currentTarget,fillMessageFromText);
});
$('#voice-shopping').addEventListener('click',event => dictate(event.currentTarget,transcript => {
  const input = $('#shopping-form').elements.product;
  input.value = transcript.slice(0,input.maxLength);
}));
const groceryNames = new Set([
  'סטייק','סטייקים','ירקות','פירות','שומר','בצל','קולורבי','גזר','עגבניות','מלפפונים','פלפל','חסה',
  'כרוב','כרובית','ברוקולי','קישוא','חציל','בטטה','תפוחי אדמה','בצל ירוק','עגבניות שרי','פלפל אדום',
  'תפוחים','בננות','תפוזים','לימון','ענבים','אבוקדו','פטריות','שום','פטרוזיליה','כוסברה',
  'סלרי','שורש סלרי','צנון','צנונית','סלק','כרישה','שמיר','נענע','קישואים','גמבה','דלורית','פומלה',
  'לחם','לחם מלא','פיתות','חלה','ביצים','חלב','חלב שיבולת שועל','יוגורט','גבינה','גבינה צהובה',
  'גבינה לבנה','קוטג׳','חמאה','עוף','חזה עוף','בשר','בשר טחון','דגים','סלמון','טונה','אורז',
  'אורז בסמטי','פסטה','קמח','סוכר','מלח','שמן','שמן זית','שמן קנולה','קפה','תה','מים','מים מינרליים',
  'מיץ','מיץ תפוזים','קורנפלקס','שוקולד','שוקולד מריר','שיבולת שועל','חומוס','טחינה','זיתים',
  'נס קפה','קפה שחור','קפה טורקי','דברי חלב','מוצרי חלב','מגבות נייר','נייר טואלט','סלט ירקות','סטייק סלמון'
]);
const grocerySpellings = new Map([
  ['סטיק','סטייק'],['קולרבי','קולורבי'],['כולורבי','קולורבי'],['כולרבי','קולורבי'],
  ['סלארי','סלרי'],['סלערי','סלרי'],['ברוקלי','ברוקולי'],['יוגרט','יוגורט']
]);
function splitShoppingProducts(text) {
  return text.split(/[,;،؛\n]+|\s+ו\s+/u).flatMap((segment,segmentIndex) => {
    const item = segment.trim().replace(/[.!?]+$/u,'').trim();
    if (!item) return [];
    const words = item.split(/\s+/u);
    const products = [];
    let recognized = 0;
    let unknownStart = null;
    for (let i = 0; i < words.length;) {
      let match;
      for (let size = Math.min(3,words.length - i); size > 0; size--) {
        const name = words.slice(i,i+size).join(' ').replace(/[\u0591-\u05bd\u05bf-\u05c7]/gu,'');
        const withoutAnd = (i > 0 || segmentIndex > 0) && name.startsWith('ו') ? name.slice(1) : name;
        const product = groceryNames.has(name) ? name : grocerySpellings.get(name) ?? grocerySpellings.get(withoutAnd) ?? withoutAnd;
        if (groceryNames.has(product)) {
          match = {name:product,size};
          break;
        }
      }
      if (!match) {
        unknownStart ??= i;
        i++;
        continue;
      }
      if (unknownStart !== null) {
        products.push(words.slice(unknownStart,i).join(' '));
        unknownStart = null;
      }
      products.push(match.name);
      recognized++;
      i += match.size;
    }
    if (unknownStart !== null) products.push(words.slice(unknownStart).join(' '));
    // One recognized word can also belong to a single unfamiliar product name.
    if (recognized < 2 && products.length > 1) return [item];
    return products;
  });
}
$('#event-dialog').addEventListener('close',() => {
  if (activeVoice?.button === $('#voice-event')) stopVoice();
  if (cardDialog.open && !cardDialog.contains(document.activeElement)) cardDialog.querySelector('.close').focus();
});
$('#delete-event').addEventListener('click',() => {
  const entry = rows.find(item => item.id === editingId && item.kind === 'event');
  if (!entry) {
    message('הפריט כבר אינו בלוח');
    return;
  }
  confirmEntryDeletion(entry,eventForm,() => {
    if (editingId === entry.id) $('#event-dialog').close();
  });
});
eventForm.addEventListener('submit', event => {
  event.preventDefault();
  stopVoice();
  submit(eventForm,async () => {
    const values = new FormData(eventForm);
    const title = values.get('title').trim();
    const date = editingBirthday ? birthdayDate(values.get('birthDay'),values.get('birthMonth')) : values.get('date');
    if (!title) throw new Error(editingBirthday ? 'יש להזין שם' : 'יש להזין הודעה');
    if (!date) throw new Error('התאריך לא תקין. בחרו יום וחודש מתאימים.');
    const fields = {
      title,recipient:editingBirthday ? 'כולם' : values.get('person'),event_date:date,
      event_time:editingBirthday ? null : values.get('time') || null,
      urgent:!editingBirthday && values.has('urgent'),annual:editingBirthday
    };
    if (fields.recipient !== 'כולם' && !members().includes(fields.recipient)) {
      populateRecipients('כולם');
      throw new Error('רשימת בני הבית השתנתה. בחרו מחדש למי לשייך את ההודעה.');
    }
    if (editingId) await updateEntry(editingId,fields);
    else await addEntry({kind:'event',...fields});
    $('#event-dialog').close();
    message(fields.annual ? 'יום ההולדת נשמר' : 'ההודעה נשמרה');
  });
});
$('#shopping-form').addEventListener('submit',async event => {
  event.preventDefault();
  const form = event.currentTarget;
  const input = form.elements.product;
  if (input.readOnly) return;
  stopVoice();
  input.readOnly = true;
  await submit(form, async () => {
    const titles = splitShoppingProducts(input.value);
    if (!titles.length) return;
    if (titles.some(title => title.length > 150)) throw new Error('יש להפריד בין המוצרים בפסיקים. אפשר להזין עד 150 תווים לכל מוצר.');
    await addEntries(titles.map(title => ({kind:'shopping',title,completed:false})));
    form.reset();
    input.focus();
  });
  input.readOnly = false;
});
function renderAccount() {
  const cloud = Boolean(config.url && config.key);
  $('#account-info').textContent = session ? 'מחובר ללוח המשפחתי. במכשיר השני מתחברים לאותו חשבון.' : cloud ? 'כדי לראות את אותו לוח בטלפון ובטאבלט, התחברו בשניהם עם אותו חשבון משפחתי.' : 'מצב הדגמה מקומי. אפשר לבדוק את הלוח במכשיר הזה.';
  $('#auth-fields').hidden = Boolean(session) || !cloud;
  for (const input of $('#auth-fields').querySelectorAll('input')) input.disabled = Boolean(session) || !cloud;
  $('#sms-button').hidden = !session;
  $('#signout').hidden = !session;
}
// Runs in Tasker on the phone. Only the extracted date and time leave the device.
function appointmentFromSms(text) {
  const clean = String(text || '').slice(0,4000)
    .replace(/[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g,'').replace(/\s+/g,' ');
  if (!/(?:משרד התחבורה|משרד הרישוי|go\s*visit)/i.test(clean) ||
      !/(?:תור|זימון)/.test(clean) ||
      !/(?:נקבע|נקבעה|נשמר|אישור|תזכורת|מועד|בתאריך)/.test(clean) ||
      /(?:בוטל[הו]?|נדחה|נדחתה|הוקדם|שונה|עודכן|מועד\s+חדש|קוד\s+אימות)/.test(clean)) return null;
  const dates = [...new Set((clean.match(/(?:^|[^\d])(?:\d{4}-\d{2}-\d{2}|\d{1,2}[./-]\d{1,2}[./-](?:\d{4}|\d{2}))(?!\d)/g) || [])
    .map(value => value.replace(/^\D+/,'')))];
  const times = [...new Set((clean.match(/(?:^|[^\d:])\d{1,2}:\d{2}(?![\d:])/g) || [])
    .map(value => value.replace(/^\D+/,'')))];
  if (dates.length !== 1 || times.length !== 1) return null;
  const numbers = dates[0].split(/[./-]/).map(Number);
  let [day,month,year] = /^\d{4}-/.test(dates[0]) ? numbers.reverse() : numbers;
  if (year < 100) year += 2000;
  const [hour,minute] = times[0].split(':').map(Number);
  if (year < 2020 || year > 2099 || hour > 23 || minute > 59) return null;
  const check = new Date(Date.UTC(year,month-1,day));
  if (check.getUTCMonth() !== month-1 || check.getUTCDate() !== day) return null;
  const pad = value => String(value).padStart(2,'0');
  return {action:'import',date:year+'-'+pad(month)+'-'+pad(day),time:pad(hour)+':'+pad(minute)};
}
const smsDialog = $('#sms-dialog');
let smsConnected = false;
async function smsTask(action) {
  if (!session) throw Error('יש להתחבר ללוח המשפחתי');
  return request('/functions/v1/sms-import','POST',{action},await accessToken());
}
function showSmsStatus(status) {
  smsConnected = Boolean(status.connected);
  $('#sms-actions').hidden = false;
  $('#sms-disconnect').hidden = !smsConnected;
  $('#sms-key').textContent = smsConnected ? 'החלפת מפתח לטלפון' : 'יצירת מפתח לטלפון';
  $('#sms-status').textContent = status.lastReceivedAt ?
    'SMS נקלט לאחרונה ב־' + new Date(status.lastReceivedAt).toLocaleString('he-IL',{timeZone:'Asia/Jerusalem'}) :
    smsConnected ? 'המפתח נוצר. ממתינים להודעת התור הראשונה מהטלפון.' :
    'הקליטה עדיין אינה מוגדרת. אפשר להתחיל עם אישורי תור ממשרד התחבורה.';
}
function clearSmsInstructions() {
  for (const id of ['sms-parser','sms-endpoint','sms-headers']) $('#'+id).value = '';
  $('#sms-instructions').open = false;
  $('#sms-instructions').hidden = true;
  $('#sms-secret-hint').hidden = true;
}
$('#sms-button').addEventListener('click',() => {
  $('#account-dialog').close();
  clearSmsInstructions();
  $('#sms-actions').hidden = true;
  $('#sms-signin').hidden = Boolean(session);
  $('#sms-status').textContent = session ? 'בודק את חיבור ה־SMS…' : 'יש להתחבר ללוח המשפחתי כדי לקשר טלפון.';
  smsDialog.showModal();
  if (session) submit(smsDialog,async () => showSmsStatus(await smsTask('status')));
});
$('#sms-signin').addEventListener('click',() => {
  smsDialog.close();
  $('#account-button').click();
});
$('#sms-key').addEventListener('click',() => {
  if (smsConnected && !window.confirm('להחליף את המפתח? הטלפון יצטרך את המפתח החדש.')) return;
  submit(smsDialog,async () => {
    const status = await smsTask('rotate');
    showSmsStatus(status);
    $('#sms-parser').value = appointmentFromSms.toString() + '\n\n' +
      'const appointment = appointmentFromSms(typeof appointment_sms === "string" ? appointment_sms : "");\n' +
      'setLocal("appointment_ready", appointment ? "1" : "0");\n' +
      'setLocal("appointment_json", appointment ? JSON.stringify(appointment) : "");';
    $('#sms-endpoint').value = config.url + '/functions/v1/sms-import';
    $('#sms-headers').value = 'Content-Type: application/json\napikey: ' + config.key +
      '\nAuthorization: Bearer ' + status.key;
    $('#sms-secret-hint').hidden = false;
    $('#sms-instructions').hidden = false;
    $('#sms-instructions').open = true;
  });
});
$('#sms-disconnect').addEventListener('click',() => submit(smsDialog,async () => {
  showSmsStatus(await smsTask('disconnect'));
  clearSmsInstructions();
}));
for (const button of smsDialog.querySelectorAll('[data-copy-sms]')) {
  button.addEventListener('click',async () => {
    const field = $('#'+button.dataset.copySms);
    try { await navigator.clipboard.writeText(field.value); message('הועתק'); }
    catch { field.select(); message('הטקסט סומן. בחרו העתקה בתפריט הטלפון.'); }
  });
}
smsDialog.addEventListener('close',clearSmsInstructions);
$('#account-button').addEventListener('click',() => { renderAccount(); $('#account-dialog').showModal(); });
$('#account-form').addEventListener('submit',event => {
  event.preventDefault();
  if (!event.submitter?.value) return;
  const form = event.currentTarget;
  const values = new FormData(form);
  submit(form,async () => {
    const signin = event.submitter.value === 'signin';
    const result = await request(signin ? '/auth/v1/token?grant_type=password' : '/auth/v1/signup','POST',{email:values.get('email'),password:values.get('password')});
    form.elements.password.value = '';
    $('#account-dialog').close();
    if (!result.access_token) { message('בדקו את המייל לאישור החשבון, ואז התחברו.'); return; }
    setSession(result);
    $('#sync-status').textContent = 'מתחבר ללוח המשפחתי';
    rows = [];
    calendarRows = [];
    render();
    await sync();
  });
});
$('#signout').addEventListener('click',() => submit($('#account-form'), async () => {
  const token = await accessToken();
  await request('/auth/v1/logout?scope=local','POST',null,token);
  setSession(null);
  rows = localRows;
  calendarRows = [];
  $('#sync-status').textContent = 'שמירה במכשיר הזה';
  $('#account-dialog').close();
  render();
}));
const participantForm = $('#participant-form');
let editingParticipant = null;
let participantBusy = false;
function editParticipant(name = null) {
  editingParticipant = name;
  participantForm.elements.member.value = name ?? '';
  $('#participant-label').textContent = name ? 'השם החדש' : 'שם משתתף חדש';
  $('#participant-save').textContent = name ? 'שמירת שם' : 'הוספת משתתף';
  $('#cancel-participant-edit').hidden = !name;
}
function renderParticipants() {
  const list = $('#participant-list');
  const names = members();
  const entries = names.map(name => {
    const row = node('li');
    const actions = node('div','','participant-actions');
    const buttons = [
      ['שינוי שם', () => {editParticipant(name); participantForm.elements.member.focus();}],
      ['מחיקה', () => {
        if (window.confirm('למחוק את הכרטיס של ' + name + '? ההודעות שלו יישארו בלוח תחת ״כולם״.')) {
          changeParticipant('remove',name);
        }
      }]
    ];
    if (name === 'הורים') buttons.unshift(['פיצול לאמא ואבא', () => {
      if (window.confirm('לפצל את כרטיס ההורים? הודעות שכבר שויכו ל״הורים״ יעברו ל״כולם״.')) {
        changeParticipant('split',name);
      }
    }]);
    for (const [label, execute] of buttons) {
      const button = node('button',label,'ghost dark');
      button.type = 'button';
      button.disabled = participantBusy;
      button.setAttribute('aria-label',label + ' · ' + name);
      button.addEventListener('click',execute);
      actions.append(button);
    }
    row.append(node('strong',name),actions);
    return row;
  });
  list.replaceChildren(...(entries.length ? entries : [node('li','אפשר להוסיף את המשתתף הראשון.','empty')]));
}
function changeLocalParticipants(action, name, nextName) {
  const current = members();
  let names = current.filter(item => item !== name);
  if (action === 'add') names = [...current,nextName];
  if (action === 'rename') names = current.map(item => item === name ? nextName : item);
  if (action === 'split') names = [...new Set([...names,'אמא','אבא'])];
  const next = rows.filter(entry => entry.kind !== 'roster').map(entry =>
    entry.kind === 'event' && action !== 'add' && entry.recipient === name
      ? {...entry,recipient:action === 'rename' ? nextName : 'כולם'} : entry);
  setLocal([...next,{kind:'roster',title:'בני הבית',participant_names:names}]);
}
async function changeParticipant(action, name, rawNextName) {
  if (participantBusy) return;
  const nextName = rawNextName?.trim() || null;
  if (action === 'add' || action === 'rename') {
    if (!nextName || nextName === 'כולם' || nextName.length > 40) {
      message('יש להזין שם באורך 1 עד 40 תווים. השם ״כולם״ שמור.');
      return;
    }
    if (members().includes(nextName) && nextName !== name) {
      message('כבר יש משתתף בשם הזה');
      return;
    }
  }
  participantBusy = true;
  $('#participant-save').disabled = true;
  $('#cancel-participant-edit').disabled = true;
  renderParticipants();
  try {
    const account = session?.user?.id;
    if (session) {
      const token = await accessToken();
      const capturedVersion = mutationVersion;
      const result = await request('/rest/v1/rpc/change_fridge_participant','POST',
        {p_action:action,p_name:name,p_new_name:nextName},token);
      const otherWrite = capturedVersion !== mutationVersion;
      mutationVersion++;
      if (session?.user?.id !== account) return;
      if (!otherWrite) rows = result;
    } else {
      changeLocalParticipants(action,name,nextName);
    }
    if (action === 'rename' && layout.members.includes(name)) layout.members = layout.members.map(item => item === name ? nextName : item);
    if (action === 'remove' || action === 'split') layout.members = layout.members.filter(item => item !== name);
    saveLayout();
    editParticipant();
    render();
    if (session) await sync();
    message(action === 'split' ? 'נוספו כרטיסים נפרדים לאמא ולאבא' : 'בני הבית עודכנו');
  } catch (error) {
    if (session) await sync();
    message(error.message);
  } finally {
    participantBusy = false;
    $('#participant-save').disabled = false;
    $('#cancel-participant-edit').disabled = false;
    renderParticipants();
  }
}
function openParticipants(name = null) {
  editParticipant(name);
  renderParticipants();
  $('#participants-dialog').showModal();
  if (name) participantForm.elements.member.focus();
}
$('#participants-button').addEventListener('click',() => openParticipants());
$('#rename-card').addEventListener('click',() => {
  const name = cardRecipient;
  if (!members().includes(name)) return;
  cardDialog.close();
  openParticipants(name);
});
$('#cancel-participant-edit').addEventListener('click',() => editParticipant());
participantForm.addEventListener('submit',event => {
  event.preventDefault();
  changeParticipant(editingParticipant ? 'rename' : 'add',editingParticipant,participantForm.elements.member.value);
});
function updateCalendarDialog(status) {
  const signedIn = Boolean(session);
  const calendars = status?.calendars ?? [];
  $('#calendar-signin').hidden = signedIn;
  $('#calendar-form').hidden = !signedIn || !status || calendars.length >= 2;
  $('#calendar-actions').hidden = !signedIn || !calendars.length;
  $('#calendar-sources').hidden = !signedIn || !calendars.length;
  $('#calendar-status').textContent = !signedIn ?
    'כדי לחבר יומן, התחברו לאותו חשבון משפחתי שמחובר ללוח.' :
    !status ? 'בודק את חיבור היומנים…' :
    calendars.length ? 'היומנים המחוברים מתעדכנים אוטומטית.' : 'אפשר לחבר עד שני יומני Google.';
  $('#calendar-sources').replaceChildren(...calendars.map(calendar => {
    const item = node('li');
    const details = node('div');
    details.append(node('strong',calendar.label));
    if (calendar.lastSync) details.append(node('span','עדכון אחרון: ' + calendarSyncTime.format(new Date(calendar.lastSync))));
    const disconnect = node('button','ניתוק','ghost dark');
    disconnect.type = 'button';
    disconnect.setAttribute('aria-label','ניתוק ' + calendar.label);
    disconnect.addEventListener('click',() => disconnectCalendar(calendar));
    item.append(details,disconnect);
    return item;
  }));
}
async function calendarTask(action, parameters = {}) {
  if (!session) throw new Error('יש להתחבר לחשבון המשפחתי');
  const account = session.user?.id;
  const token = await accessToken();
  const status = await request('/functions/v1/google-calendars','POST',{action,...parameters},token);
  return session?.user?.id === account ? status : null;
}
$('#calendar-button').addEventListener('click',async () => {
  updateCalendarDialog();
  $('#calendar-dialog').showModal();
  if (!session) return;
  try {
    const status = await calendarTask('status');
    if (status && $('#calendar-dialog').open) updateCalendarDialog(status);
  } catch (error) {
    $('#calendar-status').textContent = error.message;
  }
});
$('#calendar-signin').addEventListener('click',() => {
  $('#calendar-dialog').close();
  $('#account-button').click();
});
$('#calendar-form').addEventListener('submit',event => {
  event.preventDefault();
  const form = event.currentTarget;
  submit($('#calendar-dialog'),async () => {
    const status = await calendarTask('connect',{
      feedUrl:form.elements.feedUrl.value.trim(),label:form.elements.label.value.trim()
    });
    if (!status) return;
    form.reset();
    mutationVersion++;
    updateCalendarDialog(status);
    await sync();
  });
});
$('#calendar-refresh').addEventListener('click',() => submit($('#calendar-dialog'),async () => {
  const status = await calendarTask('refresh');
  if (!status) return;
  updateCalendarDialog(status);
  await sync();
  if (status.failed) message('אחד היומנים לא התעדכן. האירועים האחרונים שלו נשמרו.');
  else message(status.refreshed ? 'היומנים עודכנו' : 'היומנים נבדקו לאחרונה');
}));
function disconnectCalendar(calendar) {
  if (!window.confirm('לנתק את ״' + calendar.label + '״ ולהסיר מהלוח את האירועים שלו?')) return;
  return submit($('#calendar-dialog'),async () => {
    const status = await calendarTask('disconnect',{slot:calendar.slot});
    if (!status) return;
    mutationVersion++;
    calendarRows = calendarRows.filter(entry => entry.slot !== calendar.slot);
    render();
    updateCalendarDialog(status);
    await sync();
  });
}

window.addEventListener('beforeinstallprompt',event => {
  event.preventDefault();
  installPrompt = event;
});
window.addEventListener('appinstalled',() => {
  installPrompt = null;
  $('#install-button').hidden = true;
});
if (window.matchMedia('(display-mode: standalone)').matches || navigator.standalone) {
  $('#install-button').hidden = true;
}
$('#install-button').addEventListener('click',async () => {
  if (installPrompt) {
    const prompt = installPrompt;
    installPrompt = null;
    try { await prompt.prompt(); return; }
    catch { /* Fall back to the browser menu instructions. */ }
  }
  $('#install-dialog').showModal();
});
function watchForAppUpdates() {
  if (!window.isSecureContext || !['https:','http:'].includes(window.location.protocol)) return;

  const assets = ['index.html','app.js','config.js','style.css','sw.js','manifest.webmanifest','icon-192.png','icon-512.png'];
  let currentRelease;
  let checking = false;
  let updatePending = false;
  let reloading = false;
  let registration;
  const worker = navigator.serviceWorker;
  if (worker) {
    let hadController = Boolean(worker.controller);
    worker.addEventListener('controllerchange',() => {
      if (hadController) updatePending = true;
      hadController = Boolean(worker.controller);
      reloadWhenReady();
    });
    worker.register('./sw.js',{updateViaCache:'none'}).then(result => {
      registration = result;
    }).catch(() => {});
  }

  function reloadWhenReady() {
    if (reloading || !updatePending || document.hidden || navigator.onLine === false) return;
    // Preserve anything typed into a form and any save still in flight.
    if (pendingWrites || activeVoice || $('dialog[open]') || $('#shopping-form input').value.trim()) return;
    reloading = true;
    window.location.reload();
  }

  async function checkForRelease() {
    if (checking || reloading || document.hidden || navigator.onLine === false) return;
    if (updatePending) { reloadWhenReady(); return; }
    checking = true;
    registration?.update().catch(() => {});
    try {
      const releases = await Promise.all(assets.map(async asset => {
        const url = new URL(asset,window.location.href);
        const response = await fetch(url,{method:'HEAD',cache:'no-store',signal:AbortSignal.timeout(10000)});
        if (!response.ok) throw new Error('Release files are temporarily unavailable');
        const tag = response.headers.get('etag');
        const modified = response.headers.get('last-modified');
        const length = response.headers.get('content-length');
        if (tag) return tag;
        if (modified && length) return modified+'/'+length;
        throw new Error('This host does not provide a release identifier');
      }));
      const release = JSON.stringify(releases);
      updatePending = updatePending || Boolean(currentRelease && currentRelease !== release);
      currentRelease = release;
      reloadWhenReady();
    } catch { /* Keep the current screen during a connectivity or publishing interruption. */ }
    finally { checking = false; }
  }

  checkForRelease();
  window.addEventListener('online',checkForRelease);
  document.addEventListener('visibilitychange',checkForRelease);
  setInterval(checkForRelease,60_000);
  setInterval(reloadWhenReady,4_000);
}

document.querySelectorAll('dialog').forEach(dialog => {
  dialog.addEventListener('close', () => { dialog.querySelector('.dialog-message').hidden = true; });
});
document.querySelectorAll('dialog .close').forEach(button => button.addEventListener('click', () => button.closest('dialog').close()));
$('#layout-button').addEventListener('click',() => {
  $('#layout-style').value = layout.style;
  $('#show-shopping').checked = layout.shopping;
  $('#show-week').checked = layout.week;
  renderMemberOrder();
  $('#layout-dialog').showModal();
});
$('#layout-style').addEventListener('change',event => {layout.style = event.target.value; saveLayout();});
for (const name of ['shopping','week']) {
  $('#show-' + name).addEventListener('change',event => {layout[name] = event.target.checked; saveLayout();});
}
if (controlMode) {
  document.body.classList.add('control-mode');
  $('#view-title').textContent = 'שליטה בטלפון';
  $('#view-subtitle').textContent = 'הודעות ורשימת הקניות של הבית';
  $('#mode-link').href = '?mode=display';
  $('#mode-link').textContent = 'מסך המקרר';
  $('#quick-actions').hidden = false;
  $('#layout-button').hidden = true;
  $('#shopping-form').hidden = false;
  $('#management').hidden = false;
  $('#birthday-management').hidden = false;
  $('#people').hidden = true;
  $('#board-notices').hidden = true;
}
let initialMessageSync = session ? sync().finally(() => { initialMessageSync = null; }) : null;
if (sharedMessage) {
  const text = decodeURIComponent(sharedMessage.content);
  sharedMessage.remove();
  history.replaceState(null,'','./?mode=control');
  openEditor();
  showPasteField(true);
  eventForm.elements.pasted.value = text;
  fillMessageFromText(text);
}
applyLayout();
render();
watchForAppUpdates();
setInterval(updateClock,15000);
setInterval(sync,8000);
document.addEventListener('visibilitychange',() => { if (!document.hidden) {updateClock(); sync();} });

if (!controlMode) {
  const noticeStrip = $('#upcoming');
  if ('ResizeObserver' in window) new ResizeObserver(refreshNoticeLoop).observe(noticeStrip);
  else window.addEventListener('resize',refreshNoticeLoop);
  window.matchMedia('(prefers-reduced-motion: reduce)').addEventListener?.('change',refreshNoticeLoop);
}
