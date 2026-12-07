'use strict';
const $ = selector => document.querySelector(selector);
const config = window.FRIDGE_CONFIG;
const controlMode = new URLSearchParams(window.location.search).get('mode') === 'control';
const storageKey = 'fridge-board-v1';
const authKey = 'fridge-board-auth-v1';
const layoutKey = 'fridge-board-layout-v1';
const layout = {style:'grid', shopping:true, birthdays:true, week:true, members:[], ...read(layoutKey)};
const boundary = new Intl.DateTimeFormat('en-CA', {timeZone:'Asia/Jerusalem', year:'numeric',month:'2-digit',day:'2-digit'});
const displayDate = new Intl.DateTimeFormat('he-IL', {timeZone:'UTC', weekday:'long',month:'long',day:'numeric'});
const shortDate = new Intl.DateTimeFormat('he-IL', {timeZone:'UTC', weekday:'long'});
const clock = new Intl.DateTimeFormat('he-IL', {timeZone:'Asia/Jerusalem',hour:'2-digit',minute:'2-digit',hourCycle:'h23'});
const weekdays = ['ראשון','שני','שלישי','רביעי','חמישי','שישי','שבת'];
const defaultPeople = ['הורים','ילד/ה 1','ילד/ה 2'];
let localRows = read(storageKey) || [];
let session = config.url && config.key ? read(authKey) : null;
let rows = session ? [] : localRows;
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
function eventTitle(entry) { return entry.annual ? 'יום הולדת · ' + entry.title : entry.title; }
function lane(event, today) {
  if (event.event_date < today) return 'archive';
  if (event.recipient !== 'כולם' && ((event.urgent && (!event.annual || event.event_date <= plusDays(today,6))) || event.event_date <= plusDays(today,1))) return 'person';
  return event.event_date <= plusDays(today,6) ? 'upcoming' : 'later';
}
function parseMessage(text, today) {
  const normalized = text.trim();
  const dateMatch = normalized.match(/\b(\d{1,2})[/.](\d{1,2})(?:[/.](\d{2}|\d{4}))?\b/);
  const timeMatch = normalized.match(/(?:^|\D)([01]?\d|2[0-3]):([0-5]\d)(?!\d)/);
  let date;
  if (dateMatch) {
    const [, day, month, rawYear] = dateMatch;
    const year = rawYear ? (rawYear.length === 2 ? '20' + rawYear : rawYear) : today.slice(0,4);
    const candidate = [year,month.padStart(2,'0'),day.padStart(2,'0')].join('-');
    const parsed = dateObject(candidate);
    if (!Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0,10) === candidate) date = candidate;
  } else if (normalized.includes('מחרתיים')) date = plusDays(today,2);
  else if (normalized.includes('מחר')) date = plusDays(today,1);
  else if (normalized.includes('היום')) date = today;
  else {
    const index = weekdays.findIndex(day => normalized.includes('יום ' + day) || day === 'שבת' && normalized.includes('בשבת'));
    const short = normalized.match(/יום\s+([א-ש])(?:['׳]|(?=\s|$))/);
    const weekday = index < 0 && short ? 'אבגדהוש'.indexOf(short[1]) : index;
    if (weekday >= 0) date = plusDays(today,(weekday-dateObject(today).getUTCDay()+7)%7);
  }
  const time = timeMatch ? timeMatch[1].padStart(2,'0') + ':' + timeMatch[2] : '';
  return {date,time,title:normalized.replace(/\s+/g,' ').slice(0,200)};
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
  $('#birthdays-panel').hidden = !layout.birthdays;
  $('#board-footer').hidden = !layout.week;
  $('#sidebar').hidden = !layout.shopping && !layout.birthdays;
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
function render() {
  const today = dayNow();
  renderingDay = today;
  const scheduled = rows.filter(x => x.kind === 'event')
    .map(entry => entry.annual ? {...entry, original_date:entry.event_date, event_date:nextBirthday(entry.event_date,today)} : entry)
    .sort((a,b) => (a.event_date+(a.event_time || '')).localeCompare(b.event_date+(b.event_time || '')));
  const peopleSection = $('#people');
  peopleSection.replaceChildren();
  const palette = members();
  if (!palette.length) peopleSection.append(node('p','אין כרטיסים כרגע. אפשר להוסיף דרך בני הבית.','empty'));
  for (const person of orderedMembers()) {
    const card = node('article','','person tone-' + palette.indexOf(person) % 4);
    card.append(node('h2',person));
    const own = scheduled.filter(x => x.recipient === person && lane(x,today) === 'person');
    if (!own.length) card.append(node('p','אין הודעות להיום או למחר', 'empty'));
    for (const entry of own) {
      const event = node('div','',entry.annual ? 'event birthday-event' : 'event');
      const when = entry.event_date === today ? 'היום' : entry.event_date === plusDays(today,1) ? 'מחר' : shortDate.format(dateObject(entry.event_date));
      event.append(node('strong',eventTitle(entry)),node('span', [entry.urgent ? 'חשוב' : '',when,entry.event_time?.slice(0,5)].filter(Boolean).join(' · ')));
      card.append(event);
    }
    peopleSection.append(card);
  }
  const strip = $('#upcoming');
  const upcoming = scheduled.filter(x => lane(x,today) === 'upcoming');
  strip.replaceChildren(...(upcoming.length ? upcoming.map(x => node('span',
    [displayDate.format(dateObject(x.event_date)), x.event_time?.slice(0,5), x.recipient, eventTitle(x)].filter(Boolean).join(' · '))) : [node('span','אין כרגע הודעות נוספות')]));
  const upcomingBirthdays = scheduled.filter(entry => entry.annual && lane(entry,today) === 'later').slice(0,4);
  $('#birthdays-list').replaceChildren(...(upcomingBirthdays.length ? upcomingBirthdays.map(entry => {
    const item = node('li');
    item.append(node('strong',entry.title),node('span',displayDate.format(dateObject(entry.event_date))));
    return item;
  }) : [node('li',scheduled.some(entry => entry.annual) ? 'ימי ההולדת הקרובים מופיעים בלוח.' : 'אפשר להוסיף יום הולדת ממסך השליטה.','empty')]));
  if (controlMode) {
    const future = scheduled.filter(entry => entry.event_date >= today);
    const entries = future.map(entry => {
      const item = node('li');
      const detail = node('div');
      detail.append(node('strong',eventTitle(entry)),node('span',[
        displayDate.format(dateObject(entry.event_date)),entry.event_time?.slice(0,5),entry.recipient,entry.urgent ? 'חשוב' : ''
      ].filter(Boolean).join(' · ')));
      const edit = node('button','עריכה','ghost dark');
      edit.type = 'button';
      edit.setAttribute('aria-label','עריכת ' + entry.title);
      edit.addEventListener('click',() => openEditor(entry));
      item.append(detail,edit);
      return item;
    });
    if (!entries.length) entries.push(node('li','אין הודעות קרובות. אפשר להוסיף הודעה למעלה.','empty'));
    $('#event-list').replaceChildren(...entries);
  }
  if ($('#participants-dialog').open) renderParticipants();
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
    li.append(label);
    return li;
  }));
  updateClock();
}
function updateClock() {
  $('#clock').textContent = clock.format(new Date());
  $('#date-label').textContent = displayDate.format(dateObject(dayNow()));
  if (renderingDay && renderingDay !== dayNow()) render();
}
async function request(path, method = 'GET', body, token, prefer) {
  const headers = {apikey:config.key};
  if (token) headers.Authorization = 'Bearer ' + token;
  if (body) headers['Content-Type'] = 'application/json';
  if (prefer) headers.Prefer = prefer;
  const response = await fetch(config.url + path,{method,headers,body:body ? JSON.stringify(body) : undefined,cache:'no-store'});
  if (!response.ok) {
    const error = await response.json().catch(() => ({}));
    throw new Error(error.msg || error.message || 'לא הצלחנו להתחבר ללוח המשפחתי');
  }
  return response.status === 204 ? null : response.json();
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
    const result = await request('/rest/v1/fridge_entries?select=*&order=created_at.asc','GET',null,token);
    if (session?.user?.id !== account || version !== mutationVersion) return;
    $('#sync-status').textContent = 'הלוח מסונכרן';
    if (JSON.stringify(rows) !== JSON.stringify(result)) {
      rows = result;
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
  if (!session) {
    setLocal([...rows,{...entry,id:globalThis.crypto?.randomUUID?.() || String(Date.now()+Math.random())}]);
    return;
  }
  const account = session.user?.id;
  const token = await accessToken();
  const [created] = await request('/rest/v1/fridge_entries','POST',entry,token,'return=representation');
  mutationVersion++;
  if (session?.user?.id === account) { rows = [...rows.filter(x => x.id !== created.id),created]; render(); }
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
async function submit(form, action) {
  const buttons = Array.from(form.querySelectorAll('button'));
  buttons.forEach(button => {button.disabled = true;});
  try { await action(); } catch (error) { message(error.message); }
  finally { buttons.forEach(button => {button.disabled = false;}); }
}
const eventForm = $('#event-form');
let editingId = null;
function updateEventLabels() {
  const birthday = eventForm.elements.annual.checked;
  $('#event-heading').textContent = birthday ? (editingId ? 'עריכת יום הולדת' : 'יום הולדת חדש') : (editingId ? 'עריכת הודעה' : 'הודעה חדשה');
  $('#entry-title-text').textContent = birthday ? 'למי יש יום הולדת?' : 'מה קורה?';
  $('#save-event').textContent = birthday ? 'שמירת יום הולדת' : 'שמירת הודעה';
}
function populateRecipients(selected) {
  const select = eventForm.elements.person;
  const names = members();
  select.replaceChildren(...[...names,'כולם'].map(value => {
    const option = node('option',value); option.value = value; return option;
  }));
  select.value = selected === 'כולם' || names.includes(selected) ? selected : names[0] ?? 'כולם';
}
function openEditor(entry = null, birthday = false) {
  eventForm.reset();
  editingId = entry?.id ?? null;
  populateRecipients(entry?.recipient);
  eventForm.elements.date.value = entry?.original_date ?? entry?.event_date ?? plusDays(dayNow(),1);
  eventForm.elements.annual.checked = entry ? Boolean(entry.annual) : birthday;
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
eventForm.elements.annual.addEventListener('change',updateEventLabels);
$('#suggest').addEventListener('click',() => {
  const parsed = parseMessage(eventForm.elements.pasted.value,dayNow());
  if (parsed.title) eventForm.elements.title.value = parsed.title;
  if (parsed.date) eventForm.elements.date.value = parsed.date;
  if (parsed.time) eventForm.elements.time.value = parsed.time;
  const matches = people().filter(person => parsed.title.includes(person));
  if (matches.length === 1) eventForm.elements.person.value = matches[0];
});
eventForm.addEventListener('submit', event => {
  event.preventDefault();
  submit(eventForm,async () => {
    const values = new FormData(eventForm);
    const title = values.get('title').trim();
    if (!title) throw new Error('יש להזין הודעה');
    const fields = {title,recipient:values.get('person'),event_date:values.get('date'),event_time:values.get('time') || null,urgent:values.has('urgent'),annual:values.has('annual')};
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
$('#shopping-form').addEventListener('submit',event => {
  event.preventDefault();
  const form = event.currentTarget;
  submit(form, async () => {
    const title = form.elements.product.value.trim();
    if (!title) return;
    await addEntry({kind:'shopping',title,completed:false});
    form.reset();
    form.elements.product.focus();
  });
});
function renderAccount() {
  const cloud = Boolean(config.url && config.key);
  $('#account-info').textContent = session ? 'מחובר ללוח המשפחתי. במכשיר השני מתחברים לאותו חשבון.' : cloud ? 'כדי לראות את אותו לוח בטלפון ובטאבלט, התחברו בשניהם עם אותו חשבון משפחתי.' : 'מצב הדגמה מקומי. אפשר לבדוק את הלוח במכשיר הזה.';
  $('#auth-fields').hidden = Boolean(session) || !cloud;
  for (const input of $('#auth-fields').querySelectorAll('input')) input.disabled = Boolean(session) || !cloud;
  $('#signout').hidden = !session;
}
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
    render();
    await sync();
  });
});
$('#signout').addEventListener('click',() => submit($('#account-form'), async () => {
  const token = await accessToken();
  await request('/auth/v1/logout?scope=local','POST',null,token);
  setSession(null);
  rows = localRows;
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
$('#participants-button').addEventListener('click',() => {
  editParticipant();
  renderParticipants();
  $('#participants-dialog').showModal();
});
$('#cancel-participant-edit').addEventListener('click',() => editParticipant());
participantForm.addEventListener('submit',event => {
  event.preventDefault();
  changeParticipant(editingParticipant ? 'rename' : 'add',editingParticipant,participantForm.elements.member.value);
});
document.querySelectorAll('dialog').forEach(dialog => {
  dialog.addEventListener('close', () => { dialog.querySelector('.dialog-message').hidden = true; });
});
document.querySelectorAll('dialog .close').forEach(button => button.addEventListener('click', () => button.closest('dialog').close()));
$('#layout-button').addEventListener('click',() => {
  $('#layout-style').value = layout.style;
  $('#show-shopping').checked = layout.shopping;
  $('#show-birthdays').checked = layout.birthdays;
  $('#show-week').checked = layout.week;
  renderMemberOrder();
  $('#layout-dialog').showModal();
});
$('#layout-style').addEventListener('change',event => {layout.style = event.target.value; saveLayout();});
for (const name of ['shopping','birthdays','week']) {
  $('#show-' + name).addEventListener('change',event => {layout[name] = event.target.checked; saveLayout();});
}
if (controlMode) {
  document.body.classList.add('control-mode');
  $('#view-title').textContent = 'שליטה בטלפון';
  $('#view-subtitle').textContent = 'הודעות ורשימת הקניות של הבית';
  $('#mode-link').href = '?mode=display';
  $('#mode-link').textContent = 'מסך המקרר';
  $('#add-event').hidden = false;
  $('#add-birthday').hidden = false;
  $('#layout-button').hidden = true;
  $('#birthdays-panel').hidden = true;
  $('#shopping-form').hidden = false;
  $('#management').hidden = false;
  $('#people').hidden = true;
  $('#board-footer').hidden = true;
}
applyLayout();
render();
sync();
setInterval(updateClock,15000);
setInterval(sync,8000);
document.addEventListener('visibilitychange',() => { if (!document.hidden) {updateClock(); sync();} });

const upcomingStrip = $('#upcoming');
setInterval(() => {
  if (window.matchMedia('(prefers-reduced-motion: reduce)').matches || upcomingStrip.matches(':hover')) return;
  const extraWidth = upcomingStrip.scrollWidth - upcomingStrip.clientWidth;
  if (extraWidth < 2) return;
  const next = Math.abs(upcomingStrip.scrollLeft) >= extraWidth - 2 ? 0 :
    Math.max(-extraWidth, upcomingStrip.scrollLeft - upcomingStrip.clientWidth * 0.8);
  upcomingStrip.scrollTo({left:next,behavior:'smooth'});
},5500);
