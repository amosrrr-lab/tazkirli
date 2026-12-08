import ICAL from 'ical.js';

const dateFormat = new Intl.DateTimeFormat('en-CA',{
  timeZone:'Asia/Jerusalem',year:'numeric',month:'2-digit',day:'2-digit'
});
const timeFormat = new Intl.DateTimeFormat('en-GB',{
  timeZone:'Asia/Jerusalem',hour:'2-digit',minute:'2-digit',hourCycle:'h23'
});
const pad = value => String(value).padStart(2,'0');

function dayKey(value) {
  const parts = Object.fromEntries(dateFormat.formatToParts(value).map(part => [part.type,part.value]));
  return parts.year + '-' + parts.month + '-' + parts.day;
}
function eventStart(time) {
  if (time.isDate || time.zone.tzid === 'floating') {
    return {
      date:time.year + '-' + pad(time.month) + '-' + pad(time.day),
      time:time.isDate ? null : pad(time.hour) + ':' + pad(time.minute)
    };
  }
  const date = time.toJSDate();
  return {date:dayKey(date),time:timeFormat.format(date)};
}
function cancelled(event) {
  return event.component.getFirstPropertyValue('status') === 'CANCELLED';
}
function descriptionText(value) {
  const entities = {amp:'&',lt:'<',gt:'>',quot:'"',apos:"'",nbsp:' '};
  return String(value ?? '')
    .replace(/<(?:script|style)\b[^>]*>[\s\S]*?<\/(?:script|style)>/gi,'')
    .replace(/<br\b[^>]*>|<\/(?:div|p|li)>/gi,'\n')
    .replace(/<\/?[a-z][^>]*>/gi,'')
    .replace(/&(#x[0-9a-f]+|#[0-9]+|amp|lt|gt|quot|apos|nbsp);/gi,(whole,entity) => {
      const key = entity.toLowerCase();
      if (key[0] !== '#') return entities[key];
      const code = key[1] === 'x' ? parseInt(key.slice(2),16) : Number(key.slice(1));
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    })
    .replace(/\r\n?/g,'\n').replace(/[ \t]+\n/g,'\n').replace(/\n{3,}/g,'\n\n')
    .trim().slice(0,4000);
}

export function importEvents(text, now = new Date()) {
  const root = new ICAL.Component(ICAL.parse(text));
  if (root.name !== 'vcalendar') throw Error('Invalid calendar');
  ICAL.TimezoneService.reset();
  try {
    for (const zone of root.getAllSubcomponents('vtimezone')) ICAL.TimezoneService.register(zone);
    const today = dayKey(now);
    const until = new Date(today + 'T00:00:00Z');
    until.setUTCDate(until.getUTCDate()+45);
    const end = until.toISOString().slice(0,10);
    const events = new Map();
    let occurrences = 0;
    const sets = new Map();
    for (const component of root.getAllSubcomponents('vevent')) {
      const uid = component.getFirstPropertyValue('uid');
      if (!uid) continue;
      if (!sets.has(uid)) sets.set(uid,{primary:null, exceptions:[]});
      const group = sets.get(uid);
      if (component.hasProperty('recurrence-id')) group.exceptions.push(component);
      else group.primary = component;
    }
    function collect(event, start, id) {
      if (!start || cancelled(event)) return;
      const time = eventStart(start);
      if (time.date < today || time.date >= end) return;
      const description = descriptionText(event.description);
      const firstLine = description.split('\n').find(line => line.trim())?.trim();
      const title = (event.summary?.trim() || firstLine || 'אירוע מיומן Google').replace(/\s+/g,' ').slice(0,200);
      events.set(id,{id,title,description:description && description !== title ? description : null,...time});
    }
    for (const [uid,group] of sets) {
      const exceptionEvents = group.exceptions.map(component => new ICAL.Event(component));
      const primary = group.primary && new ICAL.Event(group.primary,{exceptions:exceptionEvents});
      if (!primary || !primary.startDate || cancelled(primary)) continue;
      if (!primary.isRecurring()) {
        collect(primary,primary.startDate,uid);
        continue;
      }
      const iterator = primary.iterator();
      for (let next=iterator.next(); next; next=iterator.next()) {
        if (++occurrences > 80_000) throw Error('Calendar exceeds recurrence processing limit');
        if (eventStart(next).date > end) break;
        const instance = primary.getOccurrenceDetails(next);
        collect(instance.item,instance.startDate,uid + '|' + next.toString());
      }
      for (const exception of exceptionEvents) {
        if (exception.recurrenceId) collect(exception,exception.startDate,uid+'|'+exception.recurrenceId.toString());
      }
    }
    return [...events.values()].sort((a,b) =>
      (a.date+(a.time || '')).localeCompare(b.date+(b.time || ''))
    ).slice(0,400);
  } finally {
    ICAL.TimezoneService.reset();
  }
}
