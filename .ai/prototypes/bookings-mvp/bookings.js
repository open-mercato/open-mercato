/* The bookings sample: one set of records, and every screen drawn from it.
   A change made on one screen is therefore on all the others. Nothing is kept
   between visits: reloading the page starts the sample again. */
(function () {
  'use strict';

  /* ── helpers ─────────────────────────────────────────────────────── */
  const $ = (selector, root) => (root || document).querySelector(selector);
  const $$ = (selector, root) => Array.from((root || document).querySelectorAll(selector));
  const esc = (text) => String(text == null ? '' : text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const clone = (value) => JSON.parse(JSON.stringify(value));
  const ic = (id) => '<svg><use href="#ic-' + id + '"/></svg>';
  const pad = (value) => (value < 10 ? '0' : '') + value;
  const plural = (count, one, many) => count + ' ' + (count === 1 ? one : many || one + 's');
  const same = (text) => String(text || '').trim().toLocaleLowerCase('pl');

  /* Days are counted from 1 Nov 2026, so 4 is Wed 4 Nov and 31 is Tue 1 Dec. */
  const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const MONTHS_LONG = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
  const NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const TODAY = 6;
  const WEEK = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
  const WEEK_LONG = { Mon: 'Monday', Tue: 'Tuesday', Wed: 'Wednesday', Thu: 'Thursday', Fri: 'Friday', Sat: 'Saturday', Sun: 'Sunday' };
  /* The working week of a person or an item: a day holds any number of slots, and none on a day off. */
  const week = (usual, other) => WEEK.reduce((all, name, index) => {
    const words = other && name in other ? other[name] : index < 5 ? usual : '';
    all[name] = words ? words.split(', ').map((slot) => slot.split('–')) : [];
    return all;
  }, {});
  const dateOf = (day) => new Date(2026, 10, day);
  const numberOf = (date) => Math.round((Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) - Date.UTC(2026, 10, 0)) / 864e5);
  const weekday = (day) => NAMES[dateOf(day).getDay()];
  const dShort = (day) => weekday(day) + ' ' + dateOf(day).getDate();
  const dPlain = (day) => dateOf(day).getDate() + ' ' + MONTHS[dateOf(day).getMonth()];
  const dLong = (day) => weekday(day) + ' ' + dPlain(day);
  const dFull = (day) => dLong(day) + ' ' + dateOf(day).getFullYear();
  const dSpan = (from, to) => from === to ? dLong(from)
    : (dateOf(from).getMonth() === dateOf(to).getMonth() ? dShort(from) : dLong(from)) + ' – ' + dLong(to);
  const dSpanPlain = (from, to) => from === to ? dPlain(from)
    : (dateOf(from).getMonth() === dateOf(to).getMonth() ? dateOf(from).getDate() : dPlain(from)) + '–' + dPlain(to);
  function readDay(text) {
    const parts = /(\d{1,2})\s+([A-Za-z]{3})[a-z]*(?:\s+(\d{4}))?/.exec(text || '');
    if (!parts) return null;
    const month = MONTHS.findIndex((name) => name.toLowerCase() === parts[2].toLowerCase());
    if (month === -1) return null;
    const date = new Date(Number(parts[3] || 2026), month, Number(parts[1]));
    return date.getDate() === Number(parts[1]) ? numberOf(date) : null;
  }
  const clock = (minutes) => pad(Math.floor(minutes / 60) % 24) + ':' + pad(minutes % 60);
  function readTime(text) {
    const parts = /^\s*(\d{1,2})[:.]?(\d{2})\s*$/.exec(text || '');
    if (!parts || Number(parts[1]) > 23 || Number(parts[2]) > 59) return null;
    return Number(parts[1]) * 60 + Number(parts[2]);
  }

  /* ── the sample ──────────────────────────────────────────────────── */
  const ICONS = [
    ['user', 'Person'], ['users', 'People'], ['briefcase', 'Briefcase'], ['stethoscope', 'Stethoscope'], ['heart-pulse', 'Heart pulse'], ['paw-print', 'Paw'], ['pill', 'Pill'],
    ['door-open', 'Door'], ['building', 'Building'], ['bed', 'Bed'], ['pin', 'Map pin'], ['wrench', 'Wrench'], ['cog', 'Cog'], ['monitor', 'Monitor'], ['camera', 'Camera'],
    ['truck', 'Truck'], ['car', 'Car'], ['forklift', 'Forklift'], ['bike', 'Bike'], ['hard-hat', 'Hard hat'], ['hammer', 'Hammer'], ['tree', 'Tree'],
    ['scissors', 'Scissors'], ['dumbbell', 'Dumbbell'], ['book-open', 'Book'], ['music', 'Music']
  ];
  const COLOURS = ['blue', 'amber', 'emerald', 'violet', 'rose', 'teal', 'cyan', 'indigo', 'pink', 'orange'];
  const ZONES = ['Europe/Warsaw', 'Europe/Berlin', 'Europe/London', 'UTC'];
  const REASONS = ['Cleaning', 'Out of service', 'Leave', 'Sick', 'Training', 'Break'];
  const CUSTOMERS = ['Beechwood Kennels', 'Greenfield Rescue Centre', 'Hill Farm', 'Meadow Stables', 'Oak Hill Sanctuary', 'Pine Valley Breeders'];

  const store = {
    mode: 'warn',
    sources: { Resources: true, Staff: true },
    access: true,
    nextId: 2240,
    categories: [
      ['Vets', 'stethoscope', 'blue'], ['Theatres', 'pin', 'amber'], ['Imaging', 'monitor', 'violet'], ['Nurses', 'heart-pulse', 'emerald', 'block'],
      ['Consulting rooms', 'door-open', 'teal'], ['Dog pens', 'paw-print', 'rose'], ['Cat pens', 'paw-print', 'rose'],
      ['Surgeons', 'user', 'blue'], ['Locum vets', 'user', 'blue'], ['Physiotherapists', 'user', 'emerald'], ['Groomers', 'scissors', 'emerald'],
      ['Dental suite', 'pin', 'amber'], ['Isolation rooms', 'door-open', 'teal'], ['Recovery ward', 'bed', 'teal'], ['Prep room', 'door-open', 'teal'],
      ['Treatment rooms', 'door-open', 'teal'], ['Endoscope', 'wrench', 'violet'], ['Dental machine', 'wrench', 'violet'],
      ['Laboratory bench', 'wrench', 'violet'], ['Anaesthetic machine', 'wrench', 'violet'], ['Exotics pens', 'paw-print', 'rose'], ['Outdoor runs', 'tree', 'rose']
    ].map((row, index) => ({ id: 'c' + (index + 1), name: row[0], icon: row[1], colour: row[2], mode: row[3] || 'default' })),
    subjects: [
      ['Dr Anna Nowak', 'Person', 'c1', week('08:00–17:00', { Fri: '08:00–15:00' })],
      ['Dr Piotr Zaręba', 'Person', 'c1', week('09:00–18:00')],
      ['Dr Hanna Mazur', 'Person', 'c1', week('08:00–17:00', { Wed: '', Thu: '08:00–12:00, 14:00–18:00' })],
      ['Theatre A', 'Thing', 'c2', week('08:00–14:00')],
      ['Dental theatre', 'Thing', 'c2', null, false],
      ['X-ray room', 'Thing', 'c3', week('09:00–13:00')],
      ['Ultrasound room', 'Thing', 'c3', week('09:00–15:00')],
      ['Kasia Lis', 'Person', 'c4', week('08:00–18:00')],
      ['Michał Sowa', 'Person', 'c4', week('08:00–16:00')],
      ['Consulting room 1', 'Thing', 'c5', week('08:00–18:00')],
      ['Dog pen 1', 'Thing', 'c6', null]
    ].map((row) => ({ name: row[0], kind: row[1], cat: row[2], week: row[3], inUse: row[4] !== false, zone: 'Europe/Warsaw', registry: row[1] === 'Person' ? 'Staff' : 'Resources' })),
    registry: [
      { name: 'Consulting room 2', type: 'Consulting room', registry: 'Resources', cat: 'c5', week: week('08:00–18:00') },
      { name: 'Dog pen 2', type: 'Kennel', registry: 'Resources', cat: 'c6', week: null },
      { name: 'Cat pen 1', type: 'Kennel', registry: 'Resources', cat: 'c7', week: null },
      { name: 'Mobile X-ray unit', type: 'Imaging equipment', registry: 'Resources', cat: 'c3', week: null, inactive: true },
      { name: 'Tomasz Wilk', type: 'Nurse', registry: 'Staff', cat: 'c4', week: week('09:00–18:00', { Mon: '09:00–12:00, 14:00–18:00', Wed: '' }) },
      { name: 'Dr Ewa Sikora', type: 'Vet', registry: 'Staff', cat: 'c1', week: null }
    ],
    targets: [
      ['Jan Kowalski', null], ['Marta Lewandowska', 'Greenfield Rescue Centre'], ['Ewa Dąbrowska', 'Hill Farm'], ['Paweł Nowicki', 'Hill Farm'],
      ['Robert Jankowski', 'Beechwood Kennels'], ['Iwona Rak', 'Beechwood Kennels'], ['Zofia Baran', 'Pine Valley Breeders'], ['Adam Cichy', 'Meadow Stables'],
      ['Marek Sikora', 'Hill Farm'], ['Dorota Urban', 'Beechwood Kennels'], ['Alicja Mróz', null], ['Karol Wrona', 'Hill Farm'],
      ['Grzegorz Pawlak', 'Oak Hill Sanctuary'], ['Natalia Zięba', 'Greenfield Rescue Centre'],
      ['Hill Farm', 'Hill Farm', 'Hill Farm'], ['Oak Hill Sanctuary', 'Oak Hill Sanctuary', 'Oak Hill Sanctuary'], ['Removed person', null, 'Removed person', true]
    ].map((row, index) => ({ id: 't' + (index + 1), name: row[0], customer: row[1], short: row[2] || row[0].split(' ').pop(), zone: 'Europe/Warsaw', removed: !!row[3] })),
    unavailable: [
      { id: 'u1', subject: 'Theatre A', from: 9, to: 9, allDay: true, reason: 'Cleaning' },
      { id: 'u2', subject: 'Dr Piotr Zaręba', from: 9, to: 9, start: 780, end: 810, reason: 'Break' },
      { id: 'u3', subject: 'Dr Piotr Zaręba', from: 10, to: 10, start: 780, end: 810, reason: 'Break' }
    ],
    bookings: [
      ['BK-1038', 't3', 'Neutering', 'Dr Piotr Zaręba', 5, 2, null, 'active', 5, 'Bring the muzzle, she is nervous.'],
      ['BK-1031', 't1', 'Hospital stay', 'Dr Anna Nowak', 4, 3, null, 'active'],
      ['BK-1044', 't2', 'Hospital stay', 'Dr Anna Nowak', 9, 2, null, 'planned'],
      ['BK-1052', 't3', 'Neutering', null, null, 1, null, 'planned', 5, '', 'c2', 'theatre and a vet'],
      ['BK-1055', 't2', 'Hospital stay', null, null, 2, null, 'planned', 12, '', 'c1', 'vet'],
      ['BK-1056', 't1', 'Nurse clinic', null, null, 30, 'min', 'planned', 25, '', 'c4', 'nurse'],
      ['BK-1047', 't2', 'Dental scale', 'Theatre A', 9, 2, null, 'planned', 9, 'Scale and polish under anaesthetic.'],
      ['BK-1029', 't15', 'Nurse clinic', 'Kasia Lis', 4, 1, null, 'completed'],
      ['BK-1041', 't1', 'Dental scale', 'Dental theatre', 5, 1, null, 'noshow'],
      ['BK-1049', 't2', 'X-ray', 'X-ray room', 9, 1, null, 'cancelled'],
      ['BK-1051', 't1', 'Dental scale', 'Dr Piotr Zaręba', 6, 1, null, 'active'],
      ['BK-1033', 't1', 'Nurse clinic', 'Kasia Lis', 5, 2, null, 'active'],
      ['BK-1053', 't1', 'Nurse clinic', 'Michał Sowa', 6, 1, null, 'active'],
      ['BK-1045', 't2', 'Nurse clinic', 'Michał Sowa', 9, 2, null, 'planned'],
      ['BK-1058', 't8', 'Boarding', 'Dog pen 1', 9, 4, null, 'planned'],
      ['BK-1060', 't8', 'Dog neutering', 'Dr Piotr Zaręba', 9, 90, 570],
      ['BK-1061', 't2', 'Consultation', 'Dr Piotr Zaręba', 9, 15, 690],
      ['BK-1062', 't17', 'Second opinion', 'Dr Piotr Zaręba', 9, 30, 900],
      ['BK-1063', 't8', 'Dog neutering', 'Theatre A', 9, 90, 570],
      ['BK-1064', 't3', 'X-ray', 'X-ray room', 9, 30, 600],
      ['BK-1065', 't5', 'X-ray', 'X-ray room', 9, 30, 660],
      ['BK-1066', 't4', 'Vaccination', 'Kasia Lis', 9, 15, 570],
      ['BK-1067', 't2', 'Consultation', 'Consulting room 1', 9, 15, 690],
      ['BK-1070', 't1', 'Consultation', 'Dr Piotr Zaręba', 10, 30, 540],
      ['BK-1071', 't4', 'Vaccination and check', 'Dr Piotr Zaręba', 10, 45, 570],
      ['BK-1072', 't3', 'Check-up', 'Dr Piotr Zaręba', 10, 30, 630],
      ['BK-1073', 't5', 'Dental check', 'Dr Piotr Zaręba', 10, 60, 660],
      ['BK-1074', 't2', 'Follow-up', 'Dr Piotr Zaręba', 10, 30, 720],
      ['BK-1075', 't15', 'Herd visit planning', 'Dr Piotr Zaręba', 10, 60, 810],
      ['BK-1076', 't8', 'Post-op check', 'Dr Piotr Zaręba', 10, 45, 900],
      ['BK-1077', 't1', 'Consultation', 'Dr Piotr Zaręba', 10, 45, 975],
      ['BK-1078', 't1', 'Consultation', 'Consulting room 1', 10, 30, 540],
      ['BK-1079', 't1', 'Consultation', 'Consulting room 1', 10, 45, 975],
      ['BK-1080', 't3', 'Check-up', 'Dr Anna Nowak', 11, 30, 600],
      ['BK-1081', 't16', 'Remote consult', 'Dr Anna Nowak', 12, 60, 600, 'planned', null, '', null, null, 'GMT'],
      ['BK-1082', 't1', 'Consultation and vaccination', 'Dr Anna Nowak', 13, 120, 570],
      ['BK-1083', 't4', 'Lump removal', 'Dr Anna Nowak', 13, 60, 720],
      ['BK-1084', 't5', 'Vaccination', 'Michał Sowa', 11, 15, 510],
      ['BK-1085', 't7', 'Bandage change', 'Michał Sowa', 11, 15, 555],
      ['BK-1086', 't8', 'Vaccination', 'Michał Sowa', 11, 15, 600],
      ['BK-1087', 't9', 'Blood sample', 'Michał Sowa', 11, 15, 645],
      ['BK-1088', 't10', 'Vaccination', 'Michał Sowa', 11, 15, 690],
      ['BK-1089', 't12', 'Stitches out', 'Michał Sowa', 11, 15, 765],
      ['BK-1090', 't13', 'Vaccination', 'Michał Sowa', 11, 15, 825],
      ['BK-1091', 't14', 'Weight check', 'Michał Sowa', 11, 15, 900]
    ].map((row) => ({
      id: row[0], target: row[1], work: row[2], subject: row[3], day: row[4], len: row[5], unit: row[6] ? 'min' : 'days',
      start: typeof row[6] === 'number' ? row[6] : null, status: row[7] || 'planned', needed: row[8] || row[4], note: row[9] || '',
      wants: row[10] || null, needs: row[11] || '', zone: row[12] || null
    }))
  };

  const snap = () => clone(store);
  const restore = (saved) => { Object.keys(saved).forEach((key) => { store[key] = clone(saved[key]); }); };

  /* ── reading the sample ──────────────────────────────────────────── */
  const booking = (id) => store.bookings.find((one) => one.id === id);
  const subject = (name) => store.subjects.find((one) => one.name === name);
  const target = (id) => store.targets.find((one) => one.id === id);
  const category = (id) => store.categories.find((one) => one.id === id);
  const catOf = (name) => { const found = subject(name); return found && category(found.cat); };
  const modeOf = (cat) => !cat || cat.mode === 'default' ? store.mode : cat.mode;
  const blocks = (name) => modeOf(catOf(name)) === 'block';
  const isOpen = (one) => one.status === 'planned' || one.status === 'active';
  const inCategory = (id) => store.subjects.filter((one) => !id || one.cat === id);
  const inOrder = (list) => store.categories.reduce((all, cat) => all.concat(list.filter((one) => one.cat === cat.id)), []);
  const swatch = (cat) => '<span class="swatch c-' + cat.colour + '"></span>';
  const catMark = (cat) => '<span class="cat-mark c-' + cat.colour + '">' + ic(cat.icon) + '</span>';
  const STATUS = { planned: ['Planned', 'info'], active: ['Active', 'success', 1], completed: ['Completed', 'success'], noshow: ['No-show', 'warning'], cancelled: ['Cancelled', 'neutral'] };
  const statusBadge = (one) => '<span class="badge badge-' + STATUS[one.status][1] + '">' + (STATUS[one.status][2] ? '<span class="dot"></span>' : '') + STATUS[one.status][0] + '</span>';

  function holidayOn(day) {
    let name = null;
    $$('#s1 .holiday-rows tr').forEach((row) => {
      const cell = (index) => { const input = $('input', row.cells[index]); return input ? input.value : row.cells[index].textContent; };
      const text = cell(1).trim();
      const iso = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
      const at = iso ? numberOf(new Date(Number(iso[1]), Number(iso[2]) - 1, Number(iso[3]))) : readDay(text);
      if (at === day) name = cell(0).trim();
    });
    return name;
  }
  const freeWeekdays = () => $$('#s1 [data-weekday].chip-active').map((chip) => chip.textContent.trim());
  let freeCache = {};
  function isFree(day) {
    if (!(day in freeCache)) freeCache[day] = freeWeekdays().includes(weekday(day)) || !!holidayOn(day);
    return freeCache[day];
  }
  function lastDay(from, length) {
    let left = Math.max(1, length);
    let day = from;
    for (let step = 0; step < 800; step += 1, day += 1) {
      if (!isFree(day)) left -= 1;
      if (left === 0) return day;
    }
    return from;
  }
  const nextWork = (day) => { let at = day; while (isFree(at) && at < day + 60) at += 1; return at; };
  const endOf = (one) => one.unit === 'days' ? lastDay(one.day, one.len) : one.day;
  const lengthOf = (one) => one.unit === 'days' ? plural(one.len, 'working day') : one.len + ' minutes';
  const whenOf = (one) => !one.subject ? 'Not placed yet' : one.unit === 'days' ? dSpan(one.day, endOf(one)) : dLong(one.day) + ', ' + clock(one.start) + '–' + clock(one.start + one.len);
  const labelOf = (one) => target(one.target).short + (one.work ? ', ' + one.work : ', ' + one.id);
  function daysLeft(day) {
    if (day < TODAY) return -1;
    let count = 0;
    for (let at = TODAY + 1; at <= day; at += 1) if (!isFree(at)) count += 1;
    return count;
  }

  /* Slots of that day in minutes: an empty list on a day off, null when no hours are set. */
  function hoursOf(name, day) {
    const found = subject(name);
    return found && found.week ? found.week[weekday(day)].map((slot) => slot.map(readTime)) : null;
  }
  const NO_HOURS = [[540, 1020]];
  const slotWords = (slots) => slots.map((slot) => slot.join('–')).join(', ');
  function weekLines(hours) {
    const lines = [];
    WEEK.forEach((name) => {
      const words = slotWords(hours[name]);
      const last = lines[lines.length - 1];
      if (last && last.words === words) last.days.push(name); else lines.push({ days: [name], words: words });
    });
    return lines.map((line) => ({ words: line.words, days: line.days.length === 1 ? WEEK_LONG[line.days[0]] : line.days.length === 2 ? line.days.join(', ') : line.days[0] + '–' + line.days[line.days.length - 1] }));
  }
  function weekShort(hours) {
    const works = WEEK.filter((name) => hours[name].length);
    if (!works.length) return 'No working days';
    const all = works.map((name) => slotWords(hours[name]));
    const first = WEEK.indexOf(works[0]);
    const unbroken = works.length > 2 && works.every((name, index) => WEEK.indexOf(name) === first + index);
    return (unbroken ? works[0] + '–' + works[works.length - 1] : works.join(', ')) + (all.every((words) => words === all[0]) ? ' ' + all[0] : ', hours vary');
  }
  const registryName = (id) => id === 'Staff' ? 'Employees' : id;
  const overlap = (startA, lenA, startB, lenB) => startA < startB + lenB && startB < startA + lenA;
  function collide(left, right) {
    if (left.unit === 'min' && right.unit === 'min') return left.day === right.day && overlap(left.start, left.len, right.start, right.len);
    return left.day <= endOf(right) && right.day <= endOf(left);
  }
  const clashes = (plan, ignore) => !plan.subject || plan.day == null ? [] : store.bookings.filter((one) =>
    one.id !== ignore && one.subject === plan.subject && one.status !== 'cancelled' && collide(plan, one));
  const away = (plan) => !plan.subject || plan.day == null ? [] : store.unavailable.filter((one) => {
    if (one.subject !== plan.subject || plan.day > one.to || endOf(plan) < one.from) return false;
    if (one.allDay) return true;
    return plan.unit === 'min' && overlap(plan.start, plan.len, one.start, one.end - one.start);
  });
  function outside(plan) {
    if (!plan.subject || plan.day == null) return null;
    if (plan.unit !== 'min') {
      for (let day = plan.day; day <= endOf(plan); day += 1) {
        const slots = isFree(day) ? null : hoursOf(plan.subject, day);
        if (slots && !slots.length) return plan.subject + ' does not work on ' + dLong(day);
      }
      return null;
    }
    const hours = hoursOf(plan.subject, plan.day);
    if (!hours || hours.some((slot) => plan.start >= slot[0] && plan.start + plan.len <= slot[1])) return null;
    return hours.length ? plan.subject + ' works ' + hours.map((slot) => clock(slot[0]) + '–' + clock(slot[1])).join(' and ') + ' on ' + dLong(plan.day) : plan.subject + ' does not work on ' + dLong(plan.day);
  }
  const outWords = (plan) => !outside(plan) ? '' : plan.unit !== 'min' || !hoursOf(plan.subject, plan.day).length ? 'day off' : 'outside hours';
  const clashText = (name, other) => name + (other.unit === 'days'
    ? ' is already booked ' + dSpan(other.day, endOf(other)) + ' by '
    : ' is already booked ' + clock(other.start) + '–' + clock(other.start + other.len) + ' on ' + dLong(other.day) + ' by ') + other.id + ', ' + target(other.target).name;
  const awayWhen = (one) => one.allDay ? dSpan(one.from, one.to) : dLong(one.from) + ', ' + clock(one.start) + '–' + clock(one.end);
  const awayText = (one) => one.subject + ' is unavailable ' + (one.allDay ? (one.from === one.to ? 'on ' : '') + dSpan(one.from, one.to) : clock(one.start) + '–' + clock(one.end) + ' on ' + dLong(one.from));
  function warningsOf(one) {
    if (!isOpen(one) || !one.subject) return { clash: [], away: [], out: null };
    return { clash: clashes(one, one.id).filter(isOpen), away: away(one), out: outside(one) };
  }
  const isMarked = (one) => { const found = warningsOf(one); return !!(found.clash.length || found.away.length); };
  function freePeriods(name, day, length, ignore) {
    const hours = hoursOf(name, day) || NO_HOURS;
    const taken = store.bookings.filter((one) => one.id !== ignore && one.subject === name && one.status !== 'cancelled' && one.day <= day && endOf(one) >= day).map((one) => one.unit === 'days' ? [0, 1440] : [one.start, one.start + one.len])
      .concat(store.unavailable.filter((one) => one.subject === name && one.from <= day && one.to >= day).map((one) => one.allDay ? [0, 1440] : [one.start, one.end])).sort((left, right) => left[0] - right[0]);
    const periods = [];
    hours.forEach((slot) => {
      let from = slot[0];
      taken.concat([[slot[1], slot[1]]]).forEach((busy) => {
        const to = Math.min(busy[0], slot[1]);
        if (to - from >= length) periods.push({ from: from, to: to });
        from = Math.max(from, busy[1]);
      });
    });
    return periods;
  }
  const planOf = (one, change) => Object.assign({ subject: one.subject, unit: one.unit, day: one.day, len: one.len, start: one.start }, change);
  function noticeOf(plan, ignore) {
    const hit = clashes(plan, ignore)[0];
    if (hit) return { kind: blocks(plan.subject) ? 'block' : 'warn', text: clashText(plan.subject, hit) };
    const gone = away(plan)[0];
    if (gone) return { kind: 'warn', text: awayText(gone) };
    const out = outside(plan);
    return out ? { kind: 'warn', text: 'Outside working hours: ' + out } : null;
  }
  function notifications() {
    const list = [];
    const seen = {};
    store.bookings.forEach((one) => {
      const hits = warningsOf(one).clash;
      if (!hits.length || seen[one.subject]) return;
      seen[one.subject] = true;
      const all = store.bookings.filter((other) => other.subject === one.subject && warningsOf(other).clash.length);
      list.push({ icon: 'warn', title: 'Conflict on ' + one.subject, text: plural(all.length, 'booking') + ' overlap, ' + dLong(one.day), id: one.id, act: 'card' });
    });
    waiting().forEach((one) => {
      if (one.needed == null || daysLeft(one.needed) > coverage()) return;
      list.push({ icon: 'clock', title: target(one.target).name + ' is not placed', text: 'Needed by ' + dPlain(one.needed) + ', ' + leftWords(one.needed), id: one.id, act: 'place' });
    });
    return list;
  }
  const coverage = () => { const box = $('#s1 [data-coverage]'); const days = Number(box && box.value); return box && box.value !== '' && days >= 0 ? days : 5; };
  const leftWords = (day) => { const left = daysLeft(day); return left < 0 ? 'overdue' : left === 0 ? 'today' : 'in ' + plural(left, 'day'); };
  const waiting = () => store.bookings.filter((one) => isOpen(one) && !one.subject).sort((left, right) => (left.needed == null ? 999 : left.needed) - (right.needed == null ? 999 : right.needed));

  /* ── what is being looked at ─────────────────────────────────────── */
  const ui = {
    start: 4, cat: '', onlyConflicts: false, hideAway: false, planner: true, show: '', marked: [], pair: null, subjectMark: null, free: null, notice: null,
    board: { mode: 'day', day: 9, subject: 'Dr Anna Nowak', failed: false, categoryEmpty: false },
    card: 'BK-1044', cardFrom: 's2', cardPlanner: true, viewer: 'timeline',
    bookings: null, subjects: null, targets: null, load: {}, sort: { s9: [0, 1], s12: null, s13: null }, added: null, settings: null
  };
  const noBookingFilters = () => ({ q: '', status: '', placed: '', target: '', subject: '', cat: '', conflict: false, overdue: false, window: true });
  ui.bookings = noBookingFilters();
  ui.subjects = { q: '', kind: '', cat: '', registry: '', use: '' };
  ui.targets = { q: '', link: '', open: '', zone: '' };
  let here = 's1';
  let draft = null;
  let demo = null;
  let byApp = false;
  const dialogs = {};
  const pops = {};
  const HOMES = { s4: 's2', s6: 's2', s7: 's2', s11: 's9' };

  /* ── messages ────────────────────────────────────────────────────── */
  let toastTimer = null;
  function say(text, options) {
    const settings = options || {};
    $$('.proto-toast').forEach((node) => node.remove());
    const toast = document.createElement('div');
    toast.className = 'toast proto-toast';
    toast.setAttribute('role', 'status');
    toast.innerHTML = ic(settings.warn ? 'warn' : 'check') + '<span>' + esc(text) + '</span>';
    if (settings.undo) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'btn btn-ghost btn-xs';
      button.innerHTML = ic('undo') + ' Undo';
      button.addEventListener('click', () => { toast.remove(); settings.undo(); });
      toast.appendChild(button);
    }
    document.body.appendChild(toast);
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toast.remove(), settings.undo ? 9000 : 5000);
  }
  function change(text, work, options) {
    const before = snap();
    work();
    draw();
    say(typeof text === 'function' ? text() : text, Object.assign({ undo: () => { restore(before); draw(); say('Undone.'); } }, options));
  }

  /* ── shared pieces ───────────────────────────────────────────────── */
  const act = (name, extra) => ' data-act="' + name + '"' + Object.keys(extra || {}).map((key) => ' data-' + key + '="' + esc(extra[key]) + '"').join('');
  const button = (label, look, name, extra, icon, more) => '<button type="button" class="btn btn-' + look + '"' + act(name, extra) + (more || '') + '>' + (icon ? ic(icon) + ' ' : '') + label + '</button>';
  const iconButton = (icon, label, name, extra) => '<button type="button" class="btn btn-outline btn-icon btn-sm" aria-label="' + label + '"' + act(name, extra) + '>' + ic(icon) + '</button>';
  const chip = (label, on, name) => '<button type="button" class="chip' + (on ? ' chip-active' : '') + '" aria-pressed="' + on + '"' + act(name) + '>' + (on ? ic('check') + ' ' : '') + label + '</button>';
  const segmented = (label, options, chosen, name, more) => '<div class="segmented" role="group" aria-label="' + label + '">' + options.map((option) =>
    '<button type="button" aria-selected="' + (option[0] === chosen) + '"' + act(name, Object.assign({ v: option[0] }, more)) + (option[2] ? ' disabled title="' + esc(option[2]) + '"' : '') + '>' + option[1] + '</button>').join('') + '</div>';
  const options = (list, chosen) => list.map((one) => { const pair = Array.isArray(one) ? one : [one, one]; return '<option value="' + esc(pair[0]) + '"' + (String(pair[0]) === String(chosen) ? ' selected' : '') + '>' + esc(pair[1]) + '</option>'; }).join('');
  const alertBox = (kind, title, body) => '<div class="alert alert-' + kind + '">' + ic(kind === 'info' ? 'info' : kind === 'success' ? 'check' : 'warn') + '<div>' + (title ? '<div class="alert-title">' + title + '</div>' : '') + (body || '') + '</div></div>';
  const categoryButton = () => {
    const cat = category(ui.cat);
    return '<button type="button" class="btn btn-outline btn-sm" aria-haspopup="true" aria-label="Category"' + act('pop', { pop: 'cat' }) + '>' + (cat ? catMark(cat) + ' ' + esc(cat.name) : 'All categories') + ' ' + ic('chevron-down') + '</button>';
  };

  /* ── Timeline ────────────────────────────────────────────────────── */
  function timelineRows() {
    let rows = inOrder(inCategory(ui.cat));
    if (ui.free) rows = rows.filter((one) => one.inUse && one.cat === ui.free.cat && !clashes({ subject: one.name, unit: 'days', day: ui.free.from, len: ui.free.len }).length && !outside({ subject: one.name, unit: 'days', day: ui.free.from, len: ui.free.len }));
    if (ui.onlyConflicts) rows = rows.filter((one) => store.bookings.some((other) => other.subject === one.name && isMarked(other)));
    return rows;
  }
  function timelineGrid(look) {
    const days = [0, 1, 2, 3, 4, 5, 6].map((step) => ui.start + step);
    const cell = (day, index, head) => {
      const free = isFree(day);
      const classes = 'tl-day' + (day === TODAY ? ' today' : '') + (free ? ' off' : '');
      const place = ' style="grid-column:' + (index + 2) + '/' + (index + 3) + '"';
      if (!head) return '<div class="' + classes + '"' + place + ' data-cell="' + day + '"></div>';
      const words = day === TODAY ? 'today' : holidayOn(day) ? 'holiday' : free ? 'free' : '';
      return '<div class="' + classes + '"' + place + ' role="button" tabindex="0"' + act('openday', { day: day }) + ' title="Open this day on the day board"><b>' + dShort(day) + '</b>' + words + '</div>';
    };
    const rows = timelineRows();
    let last = null;
    const body = rows.map((one) => {
      const cat = category(one.cat);
      const head = last === one.cat ? '' : '<div class="tl-group" data-group="' + esc(cat.name) + '">' + catMark(cat) + esc(cat.name) + '</div>';
      last = one.cat;
      return head + timelineRow(one, cat, days, cell, look);
    }).join('');
    const none = rows.length ? '' : (ui.cat ? '<div class="tl-group">' + catMark(category(ui.cat)) + esc(category(ui.cat).name) + '</div>' : '') +
      '<div class="empty" style="border:0">' + (ui.onlyConflicts ? '<div class="t-card-title">No conflicts here</div>' : ui.free ? '<div class="t-card-title">Nobody is free across those days</div>'
        : '<div class="t-card-title">No subjects in this category</div><p class="muted" style="margin:0">Add one under Subjects, or choose another category.</p>') + '</div>';
    return '<div class="tl"><div class="tl-grid" data-timeline="1"><div class="tl-row tl-head"><div class="tl-label">Subject</div>' + days.map((day, index) => cell(day, index, true)).join('') + '</div>' + body + none + '</div>' +
      '<div class="tl-legend">' + (look.edit
        ? '<span><span class="swatch" style="outline:2px dashed var(--accent-indigo)"></span>Changed in draft</span><span>' + ic('grip').replace('<svg>', '<svg width="12" height="12">') + ' Drag to move</span><span>Drag an edge to resize</span><span>Or focus a bar and press Enter</span>'
        : '<span><svg width="12" height="12" style="color:var(--status-error-icon)"><use href="#ic-warn"/></svg> Conflict</span>' + (look.planner ? '<span><span class="swatch" style="background:var(--status-warning-bg);border:1px dashed var(--status-warning-border)"></span>Unavailable</span>' : '') +
          '<span><span class="swatch" style="background:var(--muted)"></span>Free day</span><span>Greyed bar = completed or no-show, dashed outline = cancelled</span><span>Narrow bar = a booking in minutes</span><span>Four or more in a day = a summary</span>') +
      '<span class="grow"></span><span data-row-count="1">' + (rows.length ? 'Rows 1–' + rows.length + ' of ' + rows.length : 'No rows') + '</span></div></div>';
  }
  function timelineRow(one, cat, days, cell, look) {
    const first = days[0];
    const lastShown = days[6];
    const items = [];
    const mine = store.bookings.filter((other) => other.subject === one.name);
    const perDay = {};
    mine.forEach((other) => { if (other.unit === 'min' && other.status !== 'cancelled') (perDay[other.day] = perDay[other.day] || []).push(other); });
    mine.forEach((other) => {
      const to = endOf(other);
      if (to < first || other.day > lastShown) return;
      if (other.unit === 'min') {
        if ((perDay[other.day] || []).length >= 4 && other.status !== 'cancelled') return;
        const at = Math.min(1, Math.max(0, (other.start - 480) / 600));
        items.push({ from: other.day + at * 0.74, to: other.day + at * 0.74 + 0.7, at: at, one: other });
      } else items.push({ from: Math.max(other.day, first), to: Math.min(to, lastShown) + 1, one: other });
    });
    days.forEach((day) => { if ((perDay[day] || []).length >= 4) items.push({ from: day, to: day + 1, day: day, many: perDay[day] }); });
    items.sort((left, right) => left.from - right.from || right.to - left.to);
    const lanes = [];
    items.forEach((item) => {
      let lane = lanes.findIndex((busyTo) => busyTo <= item.from + 0.001);
      if (lane === -1) lane = lanes.length;
      lanes[lane] = item.to;
      item.lane = lane;
    });
    const deep = lanes.length > 1;
    const drawn = items.map((item) => {
      const top = deep ? 'align-self:start;margin-top:' + (0.375 + item.lane * 2.125) + 'rem;' : '';
      if (item.many) {
        const starts = item.many.map((other) => other.start);
        const ends = item.many.map((other) => other.start + other.len);
        return '<a class="tl-summary" href="#s18" draggable="false" style="' + top + 'grid-column:' + (item.day - first + 2) + '/' + (item.day - first + 3) + '"' + act('openday', { day: item.day }) + ' title="Open this day on the day board">' +
          item.many.length + ' bookings, ' + clock(Math.min.apply(null, starts)) + ' to ' + clock(Math.max.apply(null, ends)) + '</a>';
      }
      return timelineBar(item, cat, first, lastShown, top, look);
    }).join('');
    const gone = !look.planner || ui.hideAway ? '' : store.unavailable.filter((window) => window.allDay && window.subject === one.name && window.to >= first && window.from <= lastShown).map((window) =>
      '<div class="tl-unavail" style="grid-column:' + (Math.max(window.from, first) - first + 2) + '/' + (Math.min(window.to, lastShown) - first + 3) + '" title="Unavailable, ' + dSpan(window.from, window.to) + '">Unavailable</div>').join('');
    return '<div class="tl-row' + (look.edit ? ' editing' : '') + (ui.subjectMark === one.name ? ' is-marked' : '') + '" data-subject="' + esc(one.name) + '"' + (deep ? ' style="min-height:' + (0.625 + lanes.length * 2.125) + 'rem"' : '') + '><div class="tl-label">' + esc(one.name) +
      '<small>' + one.kind + ', ' + registryName(one.registry) + (one.inUse ? '' : ', not in use') + '</small></div>' + days.map((day, index) => cell(day, index)).join('') + gone + drawn + '</div>';
  }
  function whyText(one) {
    const found = warningsOf(one);
    return found.clash.map((other) => clashText(one.subject, other)).concat(found.away.map(awayText)).join('; ');
  }
  function timelineBar(item, cat, first, lastShown, top, look) {
    const one = item.one;
    const marked = isMarked(one);
    const span = item.at === undefined ? (Math.max(one.day, first) - first + 2) + '/' + (Math.min(endOf(one), lastShown) - first + 3) : (one.day - first + 2) + '/' + (one.day - first + 3);
    const was = draft && draft.bookings.find((other) => other.id === one.id);
    const changed = draft && look.edit && moved(was, one);
    const classes = ['tl-bar', 'c-' + cat.colour];
    if (item.at !== undefined) classes.push('stub');
    if (marked) classes.push('conflict');
    if (one.status === 'completed' || one.status === 'noshow') classes.push('done');
    if (one.status === 'cancelled') classes.push('ghost');
    if (changed) classes.push('draft');
    if (ui.marked.includes(one.id)) classes.push('is-found');
    if (ui.pair && ui.pair.includes(one.id)) classes.push('is-paired');
    const why = whyText(one);
    const title = one.id + ', ' + labelOf(one) + ', ' + whenOf(one) + (isOpen(one) ? '' : ', ' + STATUS[one.status][0].toLowerCase()) + (why ? '; conflict: ' + why : '');
    const mark = marked && item.at === undefined ? ic('warn') : one.status === 'completed' && item.at === undefined ? ic('check') : look.edit && item.at === undefined && isOpen(one) ? ic('grip') : '';
    const name = look.edit ? (isOpen(one) ? 'move' : 'locked') : item.at !== undefined && !look.readonly ? 'openvisit' : 'card';
    return '<a class="' + classes.join(' ') + '" href="#s5" draggable="false" data-bar="' + one.id + '" data-k="bar-' + one.id + '" style="' + top + 'grid-column:' + span + (item.at !== undefined ? ';--at:' + item.at.toFixed(3) : '') + '"' +
      act(name, { id: one.id }) + ' title="' + esc(title) + '">' + mark + (item.at !== undefined ? clock(one.start) : esc(labelOf(one))) + '</a>';
  }
  function moved(before, after) {
    return !before || ['subject', 'day', 'start', 'len'].some((key) => before[key] !== after[key]);
  }
  const changesNow = () => !draft ? [] : store.bookings.filter((one) => moved(draft.bookings.find((other) => other.id === one.id), one));

  /* ── Unplaced column ─────────────────────────────────────────────── */
  function unplacedColumn(look) {
    const list = waiting();
    return '<div class="unplaced"><div class="unplaced-head"><span class="t-card-title">Unplaced</span><span class="badge badge-neutral" data-unplaced-count="1">' + list.length + '</span></div>' +
      (list.length ? list.map((one) => {
        const left = one.needed == null ? null : daysLeft(one.needed);
        const tone = left === null ? '' : left < 0 ? 'error' : left <= coverage() ? 'warning' : 'neutral';
        return '<article class="unplaced-item' + (look.edit ? ' can-drag' : look.hold ? ' can-drag by-hold' : '') + '" data-unplaced="' + one.id + '"><span class="row between"><b>' + esc(target(one.target).short) + '</b>' + (tone ? '<span class="badge badge-' + tone + '">' + leftWords(one.needed) + '</span>' : '') + '</span>' +
          '<span class="t-hint">' + esc([one.work || one.id, one.needs, one.unit === 'days' ? plural(one.len, 'day') : lengthOf(one), one.needed == null ? '' : 'needed by ' + dPlain(one.needed)].filter(Boolean).join(', ')) + '</span>' +
          button('Place…', 'outline btn-xs place-btn', 'place', { id: one.id, k: 'place-' + one.id }) + '</article>';
      }).join('') : '<div class="unplaced-item" style="cursor:default"><span class="t-hint">Everything has its place.</span></div>') + '</div>';
  }

  /* ── The page around the Timeline and the day board ──────────────── */
  const viewSwitch = (chosen) => segmented('View', [['timeline', 'Timeline'], ['day', 'Day'], ['week', 'Week']], chosen, 'view');
  function planButtons(withEdit) {
    return '<div class="page-actions">' + (ui.planner ? button('Unavailability', 'outline', 'unavail', { k: 'unavail' }, 'wrench') : '') +
      (withEdit ? button('Edit', 'outline', 'edit', { k: 'edit' }, 'pencil') : '') + button('New booking', 'primary', 'new', { k: 'new' }, 'plus') + '</div>';
  }
  function timelinePage(screenId) {
    const look = { edit: screenId === 's3' && !!draft, readonly: screenId === 's15', planner: ui.planner };
    const span = dSpan(ui.start, ui.start + 6) + ' ' + dateOf(ui.start + 6).getFullYear();
    const count = changesNow().length;
    let head;
    if (look.edit) {
      head = '<div class="page-head"><div><h1 class="t-page-title">Timeline <span class="badge badge-info" data-count-changes="1">Editing, ' + plural(count, 'change') + '</span></h1><p>' + (count ? 'Unsaved changes.' : 'Drag a booking to move it. Nothing is saved until you click Save changes.') + '</p></div><div class="page-actions">' +
        button('Discard', 'outline', 'discard') + '<button type="button" class="btn btn-primary"' + act('savedraft') + (count ? '' : ' disabled') + '>' + ic('save') + ' Save changes</button></div></div>';
    } else if (look.readonly) {
      head = '<div class="page-head"><div><h1 class="t-page-title">Timeline <span class="badge badge-neutral">' + ic('eye') + ' View only</span></h1><p>' + span + ', Europe/Warsaw</p></div></div>';
    } else head = '<div class="page-head"><div><h1 class="t-page-title">Timeline</h1><p>' + span + ', Europe/Warsaw</p></div>' + planButtons(true) + '</div>';

    if (screenId === 's2' && ui.show === 'nosettings') return head + '<div class="alert alert-warning">' + ic('warn') + '<div><div class="alert-title">Bookings needs its settings first</div>The timeline cannot draw a day without the organization\'s time zone. <a href="#s1" data-goto="s1">Open settings</a></div></div>';
    if (screenId === 's2' && ui.show === 'empty') return head + '<div class="empty"><div class="empty-icon">' + ic('truck') + '</div><div class="t-card-title">No subjects yet</div><p class="muted" style="margin:0">Add the people, rooms and equipment that can be booked. They come from Employees and Resources.</p><div class="row">' + button('Add subject', 'primary', 'addsubject', {}, 'plus') + '</div></div>';
    if (screenId === 's2' && ui.show === 'loading') return head + '<div class="load-msg"><span class="spin"></span>Loading the timeline…</div>';
    if (screenId === 's2' && ui.show === 'error') return head + '<div class="err-msg">' + ic('warn') + '<div class="stack-2"><span>Could not load the timeline.</span><span class="muted">Your connection or the server did not answer. Nothing was changed.</span><div>' + button('Try again', 'outline btn-sm', 'retry') + '</div></div></div>';

    const toolbar = '<div class="tl-toolbar plan-toolbar"><div class="row">' + iconButton('chevron-left', 'Previous', 'step', { by: -7 }) + button('Today', 'outline btn-sm', 'today') + iconButton('chevron-right', 'Next', 'step', { by: 7 }) + '</div>' +
      button(dPlain(ui.start) + ' – ' + dPlain(ui.start + 6), 'outline btn-sm', 'pop', { pop: 'calendar', k: 'calendar' }, 'calendar', ' aria-haspopup="true"') + categoryButton() + chip('Only conflicts', ui.onlyConflicts, 'onlyconflicts') + (ui.planner ? chip('Hide unavailable', ui.hideAway, 'hideaway') : '') +
      '<span class="grow"></span>' + viewSwitch('timeline') + '</div>';
    const side = screenId === 's5' ? cardPanel(false) : screenId === 's15' ? (ui.viewerCard ? cardPanel(true) : '') : ui.free ? '' : unplacedColumn(look);
    return head + aboveThePlan(screenId, look) + toolbar + '<div class="' + (side ? (screenId === 's5' || screenId === 's15' ? 'split-card' : 'split split-side') : '') + '">' + timelineGrid(look) + side + '</div>';
  }
  function aboveThePlan(screenId, look) {
    let html = '';
    if (ui.free && screenId === 's2') {
      const free = timelineRows();
      const cat = category(ui.free.cat);
      html += '<div class="alert alert-info">' + ic('info') + '<div><div class="alert-title">' + esc(cat.name) + ' free ' + dSpan(ui.free.from, lastDay(ui.free.from, ui.free.len)) + '</div><div class="row wrap" style="margin-top:0.5rem">' +
        free.slice(0, 3).map((one, index) => button('Use ' + esc(one.name), (index ? 'outline' : 'primary') + ' btn-sm', 'usefree', { name: one.name })).join('') + button('Back to the form', 'outline btn-sm', 'usefree', { name: '' }) + '</div></div></div>';
    }
    if (!ui.planner) html += alertBox('info', '', 'Unavailability is not drawn, because you cannot see the availability schedules. A booking that clashes with it still carries the warning mark.');
    if (ui.pair) {
      const pair = ui.pair.map(booking);
      html += alertBox('error', 'Both sides of one clash', esc(pair[0].id + ' and ' + pair[1].id + ' both hold ' + pair[0].subject + '. One of them has to move, be unplaced or be cancelled. Open either bar to decide.') + '<div class="row" style="margin-top:0.5rem">' + button('Stop highlighting them', 'outline btn-sm', 'unpair') + '</div>');
    }
    if (ui.notice && (screenId === 's2' || screenId === 's3')) html += alertBox('warning', esc(ui.notice.title), ui.notice.lines.map(esc).join('<br>'));
    if (look.edit) {
      if (ui.stale) html += alertBox('warning', 'BK-1038 moved while you were working', 'Ola moved it to Fri 6 Nov two minutes ago. Your draft has it somewhere else, so saving as it stands would be refused.<div class="row" style="margin-top:0.5rem">' + button('Keep mine', 'outline btn-sm', 'stale', { v: 'mine' }) + button('Take the new dates', 'outline btn-sm', 'stale', { v: 'theirs' }) + '</div>');
      const list = changesNow();
      if (list.length) html += alertBox('info', plural(list.length, 'change') + ' in this draft', list.map((one) => esc(one.id + ', ' + target(one.target).short + ': ' + one.subject + ', ' + whenOf(one))).join('<br>'));
    }
    return html;
  }

  /* ── Day board and week view ─────────────────────────────────────── */
  const mondayOf = (day) => day - ((dateOf(day).getDay() + 6) % 7);
  const dayOff = (one, day) => { const slots = hoursOf(one.name, day); return !!slots && !slots.length; };
  function boardColumns(mode) {
    if (mode === 'week') return [0, 1, 2, 3, 4].map((step) => mondayOf(ui.board.day) + step).map((day) => ({ one: subject(ui.board.subject), day: day, head: dShort(day), small: [holidayOn(day) ? 'holiday' : '', dayOff(subject(ui.board.subject), day) ? 'day off' : ''].filter(Boolean).join(', ') }));
    return inOrder(inCategory(ui.cat)).slice(0, 20).map((one) => ({ one: one, day: ui.board.day, head: one.name, small: category(one.cat).name + (!one.week ? ', no hours set' : dayOff(one, ui.board.day) ? ', day off' : '') + (one.inUse ? '' : ', not in use') }));
  }
  function boardPage(screenId, mode, readonly) {
    const inCard = screenId === 's5';
    const week = mode === 'week';
    const monday = mondayOf(ui.board.day);
    const title = week ? esc(ui.board.subject) : dFull(ui.board.day);
    const under = week ? 'Week ' + dSpanPlain(monday, monday + 4) + ' ' + dateOf(monday).getFullYear() + ', Europe/Warsaw' : 'Europe/Warsaw' + (ui.cat ? ', ' + esc(category(ui.cat).name) : '') + (holidayOn(ui.board.day) ? ', ' + esc(holidayOn(ui.board.day)) : '');
    const head = '<div class="page-head"><div><h1 class="t-page-title" data-board-title="1">' + title + (readonly ? ' <span class="badge badge-neutral">' + ic('eye') + ' View only</span>' : '') + '</h1><p>' + under + '</p></div>' + (readonly ? '' : planButtons(false)) + '</div>';
    const picker = inOrder(inCategory(ui.cat));
    const toolbar = '<div class="tl-toolbar plan-toolbar"><div class="row">' + iconButton('chevron-left', 'Previous', 'step', { by: week ? -7 : -1 }) + button('Today', 'outline btn-sm', 'today') + iconButton('chevron-right', 'Next', 'step', { by: week ? 7 : 1 }) + '</div>' +
      button(week ? dPlain(monday) + ' – ' + dPlain(monday + 4) : dFull(ui.board.day), 'outline btn-sm', 'pop', { pop: 'calendar', k: 'calendar' }, 'calendar', ' aria-haspopup="true"') + categoryButton() +
      (week ? '<select class="select" style="width:auto" data-pick-subject="1" aria-label="Subject">' + options((picker.length ? picker : store.subjects).map((one) => one.name), ui.board.subject) + '</select>' : '') + '<span class="grow"></span>' + viewSwitch(mode) + '</div>';
    if (screenId === 's18' && ui.board.failed) return head + toolbar + '<div class="err-msg">' + ic('warn') + '<div class="stack-2"><span>Could not load the bookings for this day.</span><span class="muted">Your connection or the server did not answer. Nothing was changed.</span><div>' + button('Try again', 'outline btn-sm', 'retry') + '</div></div></div>';
    const columns = boardColumns(mode);
    const total = inCategory(ui.cat).length;
    let board;
    if (!columns.length) {
      board = '<div class="empty" style="min-height:16rem"><div class="empty-icon">' + ic('calendar') + '</div><div class="t-card-title">No subjects in ' + esc(category(ui.cat).name) + '</div><p class="muted" style="margin:0">Nothing of this category can be booked yet. Add a subject to it, or choose another category.</p><div class="row">' + button('Add subject', 'outline', 'addsubject') + button('Show all categories', 'ghost', 'setcat', { v: '' }) + '</div></div>';
    } else {
      const none = week && !columns.some((column) => store.bookings.some((one) => one.subject === column.one.name && one.status !== 'cancelled' && one.day <= column.day && endOf(one) >= column.day));
      board = (none ? alertBox('info', '', 'No bookings for ' + esc(ui.board.subject) + ' this week.' + (readonly ? '' : ' Click a free time to add one.')) : '') + '<div class="cal cal-scroll" data-scroll="board">' + boardGrid(columns, { readonly: readonly, week: week }) + '</div>';
    }
    const legend = '<div class="tl-legend"><span><span class="swatch" style="background:var(--muted)"></span>Outside working hours</span>' + (ui.planner ? '<span><span class="swatch" style="background:repeating-linear-gradient(135deg, var(--muted) 0 0.375rem, transparent 0.375rem 0.75rem);border:1px dashed var(--border)"></span>Unavailable</span>' : '') +
      '<span><svg width="12" height="12" style="color:var(--status-error-icon)"><use href="#ic-warn"/></svg> Conflict</span><span>A strip at the top of a column is a booking in days</span>' + (readonly ? '' : '<span>Drag a booking in minutes to move it</span>') + '<span class="grow"></span><span data-board-count="1">' + (week ? dSpan(monday, monday + 4) : columns.length ? 'Columns 1–' + columns.length + ' of ' + total : 'Columns 0 of 0') + '</span></div>';
    const side = inCard ? cardPanel(false) : readonly ? (ui.viewerCard ? cardPanel(true) : '') : unplacedColumn({ hold: true });
    return head + toolbar + '<div class="' + (side ? (inCard || readonly ? 'split-card' : 'split split-side') : '') + '"><div style="min-width:0">' + board + legend + '</div>' + side + '</div>';
  }
  function boardGrid(columns, look) {
    const shown = columns.map((column) => store.bookings.filter((one) => one.unit === 'min' && one.subject === column.one.name && one.day === column.day && one.status !== 'cancelled'));
    const breaks = columns.map((column) => !ui.planner ? [] : store.unavailable.filter((one) => one.subject === column.one.name && one.from <= column.day && one.to >= column.day));
    let from = 480;
    let to = 1080;
    shown.forEach((list) => list.forEach((one) => { from = Math.min(from, one.start); to = Math.max(to, one.start + one.len); }));
    breaks.forEach((list) => list.forEach((one) => { if (!one.allDay) { from = Math.min(from, one.start); to = Math.max(to, one.end); } }));
    columns.forEach((column) => (hoursOf(column.one.name, column.day) || []).forEach((slot) => { from = Math.min(from, slot[0]); to = Math.max(to, slot[1]); }));
    from = Math.floor(from / 60) * 60;
    to = Math.min(1440, Math.ceil(to / 60) * 60);
    const rows = (to - from) / 15;
    const at = (minutes) => 3 + Math.round((Math.min(minutes, to) - from) / 15);
    const place = (index, start, end) => 'grid-column:' + (index + 2) + ';grid-row:' + at(start) + '/' + Math.max(at(end), at(start) + 1);
    const parts = ['<div class="cal-day" data-board="1" data-from="' + from + '" data-to="' + to + '" style="grid-template-columns:4.5rem repeat(' + columns.length + ', minmax(7.5rem, 1fr));grid-template-rows:auto auto repeat(' + rows + ', 1.25rem)">',
      '<div class="cal-dayhead" style="grid-column:1">' + (look.week ? 'Week' : dShort(columns[0].day)) + '</div>'];
    columns.forEach((column, index) => parts.push('<div class="cal-dayhead" style="grid-column:' + (index + 2) + '">' + esc(column.head) + (column.small ? '<small>' + esc(column.small) + '</small>' : '') + '</div>'));
    parts.push('<div class="cal-allday cal-allday-label" style="grid-column:1">All day</div>');
    const extra = (one) => (isMarked(one) ? ' conflict' : '') + (isOpen(one) ? '' : ' done') + (ui.marked.includes(one.id) ? ' is-found' : '');
    columns.forEach((column, index) => {
      const strips = store.bookings.filter((one) => one.unit === 'days' && one.subject === column.one.name && one.status !== 'cancelled' && one.day <= column.day && endOf(one) >= column.day);
      parts.push('<div class="cal-allday" style="grid-column:' + (index + 2) + '" data-allday="' + index + '">' + strips.map((one) => {
        const why = whyText(one);
        return '<a class="cal-strip c-' + category(column.one.cat).colour + extra(one) + '" draggable="false" href="#s5" data-strip="' + one.id + '"' + act('card', { id: one.id }) + ' title="' + esc(one.id + ', ' + labelOf(one) + ', ' + whenOf(one) + (why ? '; conflict: ' + why : '')) + '">' + esc(labelOf(one) + ', ' + plural(one.len, 'day')) + '</a>';
      }).join('') + '</div>');
    });
    columns.forEach((column, index) => {
      const clickable = !look.readonly && column.one.inUse;
      parts.push('<div class="cal-col" style="grid-column:' + (index + 2) + ';grid-row:3/' + (3 + rows) + '" data-col="' + index + '" data-subject="' + esc(column.one.name) + '" data-day="' + column.day + '"' + (clickable ? act('slot') + ' title="Click a free time to book ' + esc(column.one.name) + ' on ' + dLong(column.day) + '"' : '') + '></div>');
    });
    for (let hour = from; hour < to; hour += 60) parts.push('<div class="cal-hourlabel" style="grid-row:' + at(hour) + '/' + at(hour + 60) + '">' + clock(hour) + '</div>');
    columns.forEach((column, index) => {
      const hours = hoursOf(column.one.name, column.day);
      if (hours) {
        let shut = from;
        hours.concat([[to, to]]).forEach((slot) => {
          if (slot[0] > shut) parts.push('<div class="cal-off" style="' + place(index, shut, slot[0]) + '"></div>');
          shut = slot[1];
        });
      }
      breaks[index].forEach((one) => {
        const words = one.allDay ? 'Unavailable all day' : 'Unavailable ' + clock(one.start) + '–' + clock(one.end);
        parts.push('<div class="cal-break" style="' + place(index, one.allDay ? from : one.start, one.allDay ? to : one.end) + '" title="' + words + '">' + words + '</div>');
      });
      const list = shown[index].slice().sort((left, right) => left.start - right.start || right.len - left.len);
      let group = [];
      let groupEnd = -1;
      const layout = new Map();
      const close = () => { const wide = Math.max.apply(null, group.map((entry) => entry.lane + 1).concat(1)); group.forEach((entry) => layout.set(entry.one.id, [entry.lane, wide])); group = []; };
      list.forEach((one) => {
        if (one.start >= groupEnd) { close(); groupEnd = -1; }
        let lane = 0;
        while (group.some((entry) => entry.lane === lane && entry.one.start + Math.max(entry.one.len, 15) > one.start)) lane += 1;
        group.push({ one: one, lane: lane });
        groupEnd = Math.max(groupEnd, one.start + Math.max(one.len, 15));
      });
      close();
      list.forEach((one) => {
        const why = whyText(one);
        const spot = layout.get(one.id);
        const time = one.zone ? clock(one.start) + ' here, ' + clock(one.start - 60) + ' ' + one.zone : clock(one.start);
        parts.push('<a class="cal-slot c-' + category(column.one.cat).colour + (one.len <= 30 ? ' is-short' : '') + extra(one) + (!look.readonly && isOpen(one) ? ' can-drag by-hold' : '') + '" draggable="false" href="#s5" data-visit="' + one.id + '" data-k="visit-' + one.id + '"' + act('card', { id: one.id }) +
          ' style="' + place(index, one.start, one.start + one.len) + (spot[1] > 1 ? ';width:calc(' + (100 / spot[1]).toFixed(3) + '% - 0.375rem);margin-left:calc(' + (spot[0] * 100 / spot[1]).toFixed(3) + '% + 0.1875rem)' : '') + '" title="' + esc(clock(one.start) + '–' + clock(one.start + one.len) + ' ' + labelOf(one) + ', ' + lengthOf(one) + (isOpen(one) ? '' : ', ' + STATUS[one.status][0].toLowerCase()) + (why ? '; conflict: ' + why : '')) + '"><b>' + time + '</b>' + esc(labelOf(one)) + '</a>');
      });
    });
    return parts.join('') + '</div>';
  }

  /* ── Booking card ────────────────────────────────────────────────── */
  function cardPanel(readonly) {
    const one = booking(readonly ? ui.viewerCard : ui.card);
    if (!one) return '';
    const who = target(one.target);
    const found = warningsOf(one);
    const line = (name, value) => '<tr><td class="muted">' + name + '</td><td>' + value + '</td></tr>';
    let notes = '';
    found.clash.forEach((other) => {
      notes += alertBox('error', 'Double booking', esc(one.subject) + ' is also booked by <b>' + esc(target(other.target).name + ', ' + other.id) + '</b>, ' + whenOf(other) + '.' + (readonly ? '' : '<div class="row" style="margin-top:0.5rem">' + button('Show both on the timeline', 'outline btn-sm', 'pair', { a: one.id, b: other.id }, 'timeline') + '</div>'));
    });
    found.away.forEach((window) => {
      notes += alertBox('warning', 'Unavailable', ui.planner && ui.cardPlanner ? esc(awayText(window)) + '. This does not stop the booking; move it if ' + esc(one.subject) + ' cannot be used then.' : esc(one.subject) + ' is unavailable at this time. Ask someone who can see the availability schedules for the dates.');
    });
    if (found.out) notes += alertBox('warning', 'Outside working hours', esc(found.out) + '.');
    if (one.status === 'noshow') notes += alertBox('warning', 'Nobody turned up', 'The dates stay on the record and the slot was not freed. Reopen puts it back to planned, and the placement is checked again.');
    if (one.status === 'cancelled') notes += alertBox('info', '', 'Cancelled is final. A restart is a new booking. The user who cancelled can still undo it from the confirmation message or the audit log.');
    const small = (label, name, look, icon) => button(label, look + ' btn-sm', name, { id: one.id }, icon);
    let foot = '';
    if (!readonly && isOpen(one)) foot = '<span class="row wrap">' + small('Edit', 'editbooking', 'outline', 'pencil') + (one.subject ? small('Unplace', 'unplace', 'outline') : small('Place…', 'place', 'primary')) + small('Cancel', 'cancelbooking', 'destructive-outline') + '</span>' + (one.subject ? '<span class="row wrap">' + small('No-show', 'noshow', 'outline') + small('Complete', 'complete', 'primary') + '</span>' : '');
    if (!readonly && (one.status === 'completed' || one.status === 'noshow')) foot = small('Reopen', 'reopen', 'outline', 'undo');
    return '<aside class="side-card" aria-label="Booking ' + one.id + '"><div class="drawer-head"><div class="grow"><div class="t-overline">' + one.id + '</div><div class="t-section">' + esc(who.name) + '</div></div>' + statusBadge(one) +
      '<button type="button" class="btn btn-ghost btn-icon btn-sm" aria-label="Close"' + act('closecard') + '>' + ic('x') + '</button></div><div class="drawer-body stack-4">' + notes + '<table class="table"><tbody>' +
      line('Target', esc(who.name)) + (one.work ? line('Booked for', esc(one.work)) : '') + line('Subject', one.subject ? esc(one.subject) : '<span class="muted">Not placed yet</span>') + line(one.unit === 'days' ? 'Window' : 'When', '<span class="num">' + whenOf(one) + '</span>') + line('Duration', lengthOf(one)) +
      (one.needed == null || one.unit === 'min' && one.subject ? '' : line('Needed by', '<span class="num">' + dPlain(one.needed) + '</span>')) +
      line('Note', who.removed ? '<span class="muted">Emptied when the personal data was erased</span>' : one.note ? esc(one.note) : '<span class="muted">None</span>') + '</tbody></table>' +
      (who.removed ? '<p class="t-hint" style="margin:0">This person’s data was erased on request. The booking keeps its dates and subject so the plan stays true; the name and the note are gone.</p>' : '') + '</div>' + (foot ? '<div class="drawer-foot row wrap">' + foot + '</div>' : '') + '</aside>';
  }

  /* ── Lists ───────────────────────────────────────────────────────── */
  function listPage(settings) {
    const id = settings.id;
    const shown = ui.load[id];
    const wide = settings.heads.length + 1;
    const state = (inner, look) => '<tr class="dt-state' + (look || '') + '"><td colspan="' + wide + '"><div' + (inner.wrap ? ' class="dt-empty"' : '') + '>' + (inner.wrap || inner) + '</div></td></tr>';
    const order = ui.sort[id];
    let rows = settings.rows.slice();
    if (order) rows.sort((left, right) => String(left.keys[order[0]]).localeCompare(String(right.keys[order[0]]), 'pl', { numeric: true }) * order[1]);
    let body = rows.map((row) => row.html).join('');
    if (shown === 'loading') body = state('<span class="spin"></span>Loading data…');
    else if (shown === 'error') body = state('Could not load ' + settings.noun + '. ' + button('Try again', 'outline btn-sm', 'retry'), ' error');
    else if (shown === 'empty') body = state({ wrap: settings.empty });
    else if (!rows.length) body = state('No ' + settings.noun + ' match these filters. ' + button('Clear filters', 'outline btn-sm', 'clearfilters'));
    const heads = settings.heads.map((label, index) => {
      const on = order && order[0] === index;
      return '<th aria-sort="' + (on ? (order[1] === 1 ? 'ascending' : 'descending') : 'none') + '"><button type="button" class="th-sort"' + act('sort', { i: index }) + '>' + label + (on ? '<svg class="sort-chev" aria-hidden="true" style="transform:' + (order[1] === 1 ? 'none' : 'rotate(180deg)') + '"><use href="#ic-chevron-down"/></svg>' : '') + '</button></th>';
    }).join('');
    const search = settings.filters ? '<div class="dt-toolbar"><div class="dt-toolbar-row"><div class="input-group dt-search"><span class="addon">' + ic('search') + '</span><input class="input" data-list-search="' + id + '" data-k="search-' + id + '" aria-label="' + settings.search + '" placeholder="' + settings.search + '" value="' + esc(settings.filters.q) + '" /></div>' +
      button('Filters' + (settings.active ? ' <span class="filter-count">' + settings.active + '</span>' : ''), 'outline btn-sm', 'pop', { pop: 'filters', k: 'filters' }, 'filter', ' aria-haspopup="true"') + (settings.chips || '') + '</div></div>' : '';
    return (settings.above || '') + '<div class="dt"><div class="dt-head"><div class="dt-head-row"><div class="row between grow"><h2 class="t-table-title" style="margin:0">' + settings.title + '</h2><div class="row wrap">' + settings.actions + '</div></div></div>' + search + '</div><div class="dt-scroll"><table class="table"><thead><tr>' + heads + '<th class="right"></th></tr></thead><tbody>' + body + '</tbody></table></div>' +
      (shown ? '' : '<div class="dt-foot"><span class="t-hint num">' + (rows.length ? 'Showing 1 to ' + rows.length + ' of ' + rows.length + ' results' : 'No results') + '</span></div>') + '</div>';
  }
  const dots = (kind, id) => '<td class="right"><button type="button" class="btn btn-ghost btn-icon btn-sm" aria-label="Actions" aria-haspopup="true"' + act('pop', { pop: kind, id: id, k: 'dots-' + id }) + '>' + ic('more') + '</button></td>';
  function bookingsFound() {
    const want = ui.bookings;
    const needle = same(want.q);
    return store.bookings.filter((one) => {
      const found = warningsOf(one);
      if (want.status && one.status !== want.status) return false;
      if (want.placed && (want.placed === 'placed') !== !!one.subject) return false;
      if (want.target && one.target !== want.target) return false;
      if (want.subject && one.subject !== want.subject) return false;
      if (want.cat && (!one.subject || subject(one.subject).cat !== want.cat)) return false;
      if (want.conflict && !found.clash.length) return false;
      if (want.overdue && !(isOpen(one) && !one.subject && one.needed != null && one.needed < TODAY)) return false;
      if (want.window && one.subject && (endOf(one) < 4 || one.day > 30)) return false;
      return !needle || same([one.id, target(one.target).name, one.subject, one.work, one.note].join(' ')).includes(needle);
    });
  }
  function bookingsPage() {
    const want = ui.bookings;
    const rows = bookingsFound().map((one) => {
      const found = warningsOf(one);
      const window = !one.subject ? '' : one.unit === 'days' ? dSpanPlain(one.day, endOf(one)) : dPlain(one.day) + ', ' + clock(one.start);
      const badges = [];
      if (found.clash.length) badges.push('<span class="badge badge-error"><span class="dot"></span>Conflict</span>');
      if (found.away.length) badges.push('<span class="badge badge-warning"><span class="dot"></span>Unavailable</span>');
      if (found.out) badges.push('<span class="badge badge-warning">Outside hours</span>');
      if (isOpen(one) && !one.subject && one.needed != null && one.needed < TODAY) badges.push('<span class="badge badge-warning">Overdue</span>');
      const dash = '<td class="muted">—</td>';
      const length = one.unit === 'days' ? one.len + ' d' : one.len + ' min';
      return { keys: [one.id, target(one.target).name, one.subject || '', one.subject ? pad(one.day) + (one.start || 0) : 'zz', one.unit + pad(one.len), one.status, one.subject ? 'Placed' : 'Unplaced', badges.join(), one.needed == null ? 'zz' : one.needed],
        html: '<tr class="clickable' + (ui.marked.includes(one.id) ? ' is-found' : '') + '" data-row="' + one.id + '"' + act('card', { id: one.id }) + '><td class="t-mono" style="white-space:nowrap">' + one.id + '</td><td>' + esc(target(one.target).name) + '</td>' + (one.subject ? '<td>' + esc(one.subject) + '</td><td class="num">' + window + '</td>' : dash + dash) + '<td>' + length + '</td><td>' + statusBadge(one) + '</td><td>' +
          (one.subject ? '<span class="badge badge-success">Placed</span>' : '<span class="badge badge-warning">Unplaced</span>') + '</td>' + (badges.length ? '<td>' + badges.join(' ') + '</td>' : dash) + (one.needed == null ? dash : '<td class="num">' + dPlain(one.needed) + '</td>') + dots('booking', one.id) + '</tr>' };
    });
    const tags = [];
    const tag = (key, text) => tags.push('<button type="button" class="chip chip-active" aria-label="Remove filter ' + esc(text) + '"' + act('dropfilter', { v: key }) + '>' + esc(text) + ' ' + ic('x') + '</button>');
    if (want.window) tag('window', 'Window: 4 Nov – 30 Nov');
    if (want.status) tag('status', STATUS[want.status][0]);
    if (want.placed) tag('placed', want.placed === 'placed' ? 'Placed' : 'Unplaced');
    if (want.target) tag('target', target(want.target).name);
    if (want.subject) tag('subject', want.subject);
    if (want.cat) tag('cat', category(want.cat).name);
    if (want.conflict) tag('conflict', 'With a conflict');
    if (want.overdue) tag('overdue', 'Overdue');
    const add = button('New booking', 'primary', 'new', { k: 'new' }, 'plus');
    return listPage({ id: 's8', title: 'All bookings', noun: 'bookings', actions: add, filters: want, active: tags.length, chips: tags.join(''), search: 'Search by ID, target, subject or note', heads: ['ID', 'Target', 'Subject', 'Window', 'Duration', 'Status', 'Placement', 'Warnings', 'Needed by'], rows: rows,
      empty: '<div class="empty-icon">' + ic('list') + '</div><div class="t-card-title">No bookings yet</div><p class="muted">Bookings appear here once you create a booking on the timeline.</p>' + add });
  }
  function subjectsPage() {
    const want = ui.subjects;
    const rows = store.subjects.filter((one) => (!want.kind || one.kind === want.kind) && (!want.cat || one.cat === want.cat) && (!want.registry || one.registry === want.registry) && (!want.use || (want.use === 'yes') === one.inUse) &&
      (!want.q || same(one.name + ' ' + category(one.cat).name).includes(same(want.q)))).map((one) => {
      const cat = category(one.cat);
      const hours = one.week ? weekShort(one.week) : '';
      return { keys: [one.name, one.kind, cat.name, registryName(one.registry), one.zone, hours, one.inUse ? 'a' : 'b'],
        html: '<tr data-row="' + esc(one.name) + '"><td' + (one.inUse ? '' : ' class="muted"') + '>' + esc(one.name) + '</td><td>' + one.kind + '</td><td>' + catMark(cat) + esc(cat.name) + '</td><td>' + registryName(one.registry) + '</td><td>' + one.zone + '</td><td>' + (hours ? '<span title="' + weekLines(one.week).map((line) => line.days + ' ' + (line.words || 'day off')).join('; ') + '">' + hours + '</span>' : '<span class="muted">No hours set</span>') + '</td><td>' +
          (one.inUse ? '<span class="badge badge-success">In use</span>' : '<span class="badge badge-neutral" title="Taken out of use: its bookings stay, and it is not offered for new ones">Not in use</span>') + '</td>' + dots('subject', one.name) + '</tr>' };
    });
    const adders = button('Add subject', 'primary', 'addsubject', { k: 'addsubject' }, 'plus');
    return listPage({ id: 's9', title: 'Subjects', noun: 'subjects', filters: want, active: ['kind', 'cat', 'registry', 'use'].filter((key) => want[key]).length, search: 'Search subjects', heads: ['Name', 'Kind', 'Category', 'Registry', 'Zone', 'Working hours', 'State'], rows: rows,
      actions: button('New booking', 'outline', 'new', { k: 'new' }, 'plus') + adders,
      above: ui.added ? alertBox('success', esc(ui.added) + ' added', '<div class="row" style="margin-top:0.5rem">' + button('Make the first booking', 'primary btn-sm', 'new') + '</div>') : '',
      empty: '<div class="empty-icon">' + ic('truck') + '</div><div class="t-card-title">No subjects yet</div><p class="muted">Add the people, rooms and equipment that can be booked. They come from Employees and Resources.</p><div class="row">' + adders + '</div>' });
  }
  const MODES = () => ({ default: 'Default (' + (store.mode === 'warn' ? 'Warn' : 'Block') + ')', warn: 'Warn', block: 'Block' });
  function categoriesPage() {
    const rows = store.categories.map((one) => {
      const count = inCategory(one.id).length;
      const tool = (icon, label, name) => '<button type="button" class="btn btn-ghost btn-icon btn-sm" aria-label="' + label + ' ' + esc(one.name) + '" title="' + label + '"' + act(name, { id: one.id, k: name + one.id }) + '>' + ic(icon) + '</button>';
      return { keys: [one.name, one.colour, count, one.mode], html: '<tr data-row="' + esc(one.name) + '"><td>' + catMark(one) + esc(one.name) + '</td><td>' + swatch(one) + ' ' + one.colour[0].toUpperCase() + one.colour.slice(1) + '</td><td class="num">' + count + '</td><td>' +
        (one.mode === 'block' ? '<span class="badge badge-error">Block</span>' : MODES()[one.mode]) + '</td><td class="right"><span class="row" style="justify-content:flex-end;flex-wrap:nowrap">' + tool('pencil', 'Edit', 'editcat') + tool('trash', 'Delete', 'deletecat') + '</span></td></tr>' };
    });
    const add = button('New category', 'primary', 'newcat', { k: 'newcat' }, 'plus');
    return listPage({ id: 's12', title: 'Categories', noun: 'categories', actions: add, heads: ['Name', 'Colour', 'Subjects', 'Conflict mode'], rows: rows,
      empty: '<div class="empty-icon">' + ic('tag') + '</div><div class="t-card-title">No categories yet</div><p class="muted">Create a category to group the subjects on your timeline.</p>' + add });
  }
  const bookingsFor = (id) => store.bookings.filter((one) => one.target === id);
  function targetsPage() {
    const want = ui.targets;
    const rows = store.targets.filter((one) => {
      const open = bookingsFor(one.id).filter(isOpen).length;
      return (!want.link || (want.link === 'yes') === !!one.customer) && (!want.open || (want.open === 'yes') === open > 0) && (!want.zone || one.zone === want.zone) && (!want.q || same(one.name + ' ' + (one.customer || '')).includes(same(want.q)));
    }).map((one) => {
      const open = bookingsFor(one.id).filter(isOpen).length;
      return { keys: [one.name, one.customer || '', one.zone, open], html: '<tr data-row="' + esc(one.name) + '"><td>' + (one.removed ? '<span class="muted">Removed person</span><div class="t-hint">Personal data erased on request</div>' : esc(one.name)) + '</td>' +
        (one.customer ? '<td>' + esc(one.customer) + ' <span class="badge badge-success">Linked</span></td>' : '<td class="muted">Not linked</td>') + '<td>' + one.zone + '</td><td class="num">' + open + '</td>' + dots('target', one.id) + '</tr>' };
    });
    const add = button('New target', 'primary', 'newtarget', { k: 'newtarget' }, 'plus');
    return listPage({ id: 's13', title: 'Targets', noun: 'targets', actions: add, filters: want, active: ['link', 'open', 'zone'].filter((key) => want[key]).length, search: 'Search targets', heads: ['Name', 'Customer', 'Zone', 'Open bookings'], rows: rows,
      empty: '<div class="empty-icon">' + ic('pin') + '</div><div class="t-card-title">No targets yet</div><p class="muted">A target is who a booking is for: a customer, a patient, a team or a job.</p>' + add });
  }

  /* ── Settings: policy and sources ────────────────────────────────── */
  let holidayKeys = 0;
  function settingsNow() {
    if (!ui.settings) ui.settings = { mode: store.mode, rows: store.categories.filter((one) => one.mode !== 'default').map((one) => ({ cat: one.id, mode: one.mode })), sources: clone(store.sources) };
    return ui.settings;
  }
  function drawSettings() {
    const now = settingsNow();
    const key = stateOf('s1');
    const locked = key === 'first' || key === 'invalid';
    const free = (own) => store.categories.filter((one) => one.id === own || !now.rows.some((row) => row.cat === one.id)).map((one) => [one.id, one.name]);
    const saver = (label, name) => '<button type="button" class="btn btn-primary btn-sm"' + act(name) + (locked ? ' disabled' : '') + '>' + label + '</button>';
    put($('[data-app="policy"]'), '<div class="field"><label>Default mode</label>' + segmented('Default mode', [['warn', 'Warn'], ['block', 'Block']], now.mode, 'policymode') + '</div>' +
      '<table class="table"><thead><tr><th>Category exception</th><th>Mode</th><th class="right"></th></tr></thead><tbody class="exception-rows">' + (now.rows.length ? now.rows.map((row, index) => '<tr><td><span class="row" style="flex-wrap:nowrap">' + catMark(category(row.cat)) + '<select class="select" aria-label="Category" data-exception="' + index + '" data-part="cat">' + options(free(row.cat), row.cat) + '</select></span></td><td><select class="select" aria-label="Mode" data-exception="' + index + '" data-part="mode">' + options([['warn', 'Warn'], ['block', 'Block']], row.mode) + '</select></td><td class="right"><button type="button" class="btn btn-ghost btn-icon btn-sm" aria-label="Remove the exception for ' + esc(category(row.cat).name) + '"' + act('dropexception', { i: index, k: 'exception-' + row.cat }) + '>' + ic('trash') + '</button></td></tr>').join('') : '<tr><td colspan="3" class="muted">No exceptions. Every category follows the default mode.</td></tr>') + '</tbody></table>' +
      '<div class="row">' + button('Add exception', 'outline btn-sm', 'addexception', {}, 'plus') + '<span class="grow"></span>' + saver('Save policy', 'savepolicy') + '</div>');
    const row = (id, name, on, off) => '<tr><td>' + name + '<div class="t-hint">' + (now.sources[id] ? on : off) + '</div></td><td class="right"><span class="switch" role="switch" aria-checked="' + now.sources[id] + '" aria-label="' + name + ' in use" tabindex="0"' + act('source', { v: id, k: 'source-' + id }) + '></span></td></tr>';
    put($('[data-app="sources"]'), '<table class="table"><thead><tr><th>Where subjects come from</th><th class="right">In use</th></tr></thead><tbody>' + row('Resources', 'Resources', 'Rooms and equipment', 'Not offered when subjects are added. The rooms and equipment already added stay, with their bookings.') + row('Staff', 'Staff members', 'People', 'Not offered when subjects are added. The people already added stay, with their bookings.') + '</tbody></table>' +
      '<p class="t-hint" style="margin:0">Leave, cleaning and breaks from the availability schedules are always checked.</p><div class="row"><span class="grow"></span>' + saver('Save sources', 'savesources') + '</div>');
  }

  /* ── Pop-ups: menus, filters, calendar, notifications ────────────── */
  function popHtml(pop) {
    const item = (label, icon, name, extra, danger) => '<button type="button" class="menu-item' + (danger ? ' danger' : '') + '" role="menuitem"' + act(name, extra) + '>' + (icon ? ic(icon) : '<svg aria-hidden="true"></svg>') + ' ' + label + '</button>';
    if (pop.kind === 'booking') {
      const one = booking(pop.id);
      const it = { id: one.id };
      const live = isOpen(one);
      return [item('Open card', 'eye', 'card', it), live ? item('Edit', 'pencil', 'editbooking', it) : '', one.subject ? item('Show on timeline', 'timeline', 'showbooking', it) : '', live && !one.subject ? item('Place…', 'pin', 'place', it) : '',
        live && one.subject ? item('Unplace', 'undo', 'unplace', it) + item('Complete', 'check', 'complete', it) + item('Mark no-show', 'warn', 'noshow', it) : '', one.status === 'completed' || one.status === 'noshow' ? item('Reopen', 'undo', 'reopen', it) : '',
        item('Copy ID', 'copy', 'copyid', it), live ? item('Cancel', 'x', 'cancelbooking', it, true) : ''].join('');
    }
    if (pop.kind === 'subject') {
      const it = { id: pop.id };
      return item('Edit', 'pencil', 'editsubject', it) + (subject(pop.id).inUse ? item('Take out of use', 'x', 'outofuse', it) : item('Put back in use', 'check', 'backinuse', it)) + item('Show on timeline', 'timeline', 'showsubject', it);
    }
    if (pop.kind === 'target') {
      const it = { id: pop.id };
      const one = target(pop.id);
      return (one.removed ? '' : item('Edit', 'pencil', 'edittarget', it)) + item('Show its bookings', 'list', 'targetbookings', it) + (one.removed ? '' : item('New booking', 'plus', 'new', { target: one.id }) + item(one.customer ? 'Change the customer' : 'Link a customer', 'link', 'linktarget', it)) + item('Delete', 'trash', 'deletetarget', it, true);
    }
    if (pop.kind === 'bell') {
      const list = notifications();
      return '<div class="row between" style="padding:0.5rem 0.75rem"><span class="t-card-title">Notifications</span><span class="badge badge-neutral">' + list.length + '</span></div>' + (list.length ? list.map((one) => '<button type="button" class="menu-item" data-notification="1"' + act(one.act, { id: one.id }) + '>' + ic(one.icon) + '<span><b>' + esc(one.title) + '</b><br><span class="t-hint">' + esc(one.text) + '</span></span></button>').join('') : '<p class="t-hint" style="padding:0 0.75rem 0.5rem;margin:0">Nothing needs you now.</p>');
    }
    if (pop.kind === 'cat') {
      const line = (id, inner) => '<button type="button" class="menu-item" role="menuitemradio" aria-checked="' + (ui.cat === id) + '"' + act('setcat', { v: id }) + '>' + inner + '<span class="grow"></span>' + (ui.cat === id ? ic('check') : '') + '</button>';
      return '<div class="pop-scroll" data-scroll="cats">' + line('', 'All categories') + store.categories.map((one) => line(one.id, catMark(one) + '<span>' + esc(one.name) + '</span> <span class="t-hint">' + inCategory(one.id).length + '</span>')).join('') + '</div>';
    }
    if (pop.kind === 'calendar') {
      const shown = new Date(2026, pop.month, 1);
      const first = numberOf(shown);
      const lead = (shown.getDay() + 6) % 7;
      const count = new Date(2026, pop.month + 1, 0).getDate();
      const board = onBoard();
      const from = !board ? ui.start : ui.board.mode === 'week' ? mondayOf(ui.board.day) : ui.board.day;
      const to = !board ? ui.start + 6 : ui.board.mode === 'week' ? from + 4 : from;
      let cells = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].map((name) => '<span class="dow">' + name + '</span>').join('');
      for (let blank = 0; blank < lead; blank += 1) cells += '<span></span>';
      for (let step = 0; step < count; step += 1) { const day = first + step; cells += '<button type="button" class="' + (day >= from && day <= to ? 'on' : '') + '"' + act('jump', { day: day }) + ' aria-label="' + dFull(day) + '">' + (step + 1) + '</button>'; }
      return '<div class="row between" style="margin-bottom:0.5rem">' + iconButton('chevron-left', 'Previous month', 'month', { by: -1 }) + '<b style="font-size:0.8125rem">' + MONTHS_LONG[shown.getMonth()] + ' ' + shown.getFullYear() + '</b>' + iconButton('chevron-right', 'Next month', 'month', { by: 1 }) + '</div><div class="monthcal">' + cells + '</div>';
    }
    if (pop.kind === 'filters') return filtersHtml(pop.host);
    return '';
  }
  function filtersHtml(host) {
    const pick = (label, key, list, want) => '<div class="field"><label>' + label + '</label><select class="select" data-filter-key="' + key + '" aria-label="' + label + '">' + options(list, want[key]) + '</select></div>';
    const part = (label, key, list, want) => '<div class="field"><label>' + label + '</label>' + segmented(label, list, want[key], 'setfilter', { key: key }) + '</div>';
    const toggle = (label, key, want) => '<div class="row between"><span>' + label + '</span><span class="switch" role="switch" tabindex="0" aria-label="' + label + '" aria-checked="' + want[key] + '"' + act('flipfilter', { key: key }) + '></span></div>';
    const foot = '<div class="row">' + button('Clear all', 'ghost btn-sm', 'clearfilters') + '<span class="grow"></span>' + button('Done', 'primary btn-sm', 'closepop') + '</div>';
    const cats = [['', 'Any category']].concat(store.categories.map((one) => [one.id, one.name]));
    if (host === 's8') {
      const want = ui.bookings;
      return '<div class="stack-3 pop-body">' + pick('Status', 'status', [['', 'Any status']].concat(Object.keys(STATUS).map((key) => [key, STATUS[key][0]])), want) + part('Placement', 'placed', [['', 'All'], ['placed', 'Placed'], ['unplaced', 'Unplaced']], want) +
        '<div class="form-grid form-grid-2">' + pick('Target', 'target', [['', 'Any target']].concat(store.targets.map((one) => [one.id, one.name])), want) + pick('Subject', 'subject', [['', 'Any subject']].concat(store.subjects.map((one) => one.name)), want) + pick('Category', 'cat', cats, want) +
        '<div class="field"><label>Window</label><select class="select" data-filter-key="window" aria-label="Window">' + options([['1', '4 Nov – 30 Nov'], ['', 'Any dates']], want.window ? '1' : '') + '</select></div></div>' + toggle('Only with a conflict', 'conflict', want) + toggle('Only overdue', 'overdue', want) + foot + '</div>';
    }
    if (host === 's13') return '<div class="stack-3 pop-body">' + part('Customer', 'link', [['', 'Any'], ['yes', 'Linked'], ['no', 'Not linked']], ui.targets) + part('Open bookings', 'open', [['', 'Any'], ['yes', 'Has some'], ['no', 'None']], ui.targets) + pick('Time zone', 'zone', [['', 'Any zone']].concat(ZONES), ui.targets) + foot + '</div>';
    return '<div class="stack-3 pop-body">' + part('Kind', 'kind', [['', 'Any'], ['Person', 'Person'], ['Thing', 'Thing']], ui.subjects) + pick('Category', 'cat', cats, ui.subjects) + pick('Registry', 'registry', [['', 'Any registry'], ['Staff', 'Employees'], ['Resources', 'Resources']], ui.subjects) + part('State', 'use', [['', 'All'], ['yes', 'In use'], ['no', 'Not in use']], ui.subjects) + foot + '</div>';
  }
  const filtersOf = (host) => host === 's8' ? ui.bookings : host === 's13' ? ui.targets : ui.subjects;
  const onBoard = () => here === 's18' || (here === 's5' && ui.cardFrom === 's18') || (here === 's15' && ui.viewer !== 'timeline');

  /* ── Dialogs ─────────────────────────────────────────────────────── */
  const field = (label, inner, more) => '<div class="field"' + (more && more.wide ? ' style="grid-column:1/-1"' : '') + '><label>' + label + (more && more.need ? ' <span class="req">*</span>' : '') + (more && more.after ? ' <span class="t-hint" style="font-weight:400">' + more.after + '</span>' : '') + '</label>' + inner + (more && more.error ? '<div class="field-error">' + more.error + '</div>' : '') + (more && more.hint ? '<div class="t-hint">' + more.hint + '</div>' : '') + '</div>';
  const input = (d, key, label, more) => '<input class="input' + (more && more.bad ? ' input-invalid' : '') + '" data-f="' + key + '" aria-label="' + label + '" value="' + esc(d[key]) + '"' + (more && more.attrs ? ' ' + more.attrs : '') + ' />';
  const dayInput = (d, key, label, bad) => input(d, key, label, { bad: bad, attrs: 'data-date="1" placeholder="Choose a day" autocomplete="off"' });
  const select = (d, key, label, list) => '<select class="select" data-f="' + key + '" aria-label="' + label + '">' + options(list, d[key]) + '</select>';
  function combo(d, key, label, list, placeholder, bad) {
    const typed = d[key + 'Q'];
    const chosen = list.find((one) => one[0] === d[key]);
    const needle = d.typing !== key && chosen && same(chosen[1]) === same(typed) ? '' : same(typed);
    const found = list.filter((one) => !needle || same(one[1] + ' ' + (one[2] || '')).includes(needle));
    return '<div class="combo" data-combo-of="' + key + '"><div class="input-group"><span class="addon">' + ic('search') + '</span><input class="input' + (bad ? ' input-invalid' : '') + '" data-f="' + key + 'Q" data-opens="' + key + '" role="combobox" aria-expanded="' + (d.open === key) + '" aria-label="' + label + '" autocomplete="off" placeholder="' + placeholder + '" value="' + esc(typed) + '" />' +
      (typed ? '<button type="button" class="combo-clear" aria-label="Clear ' + label + '"' + act('clearcombo', { key: key }) + '>' + ic('x') + '</button>' : '') + '</div>' +
      (d.open === key ? '<div class="picker" role="listbox" data-scroll="' + key + '">' + (found.length ? found.map((one) => '<button type="button" class="picker-row" role="option" aria-selected="' + (one[0] === d[key]) + '"' + act('pickcombo', { key: key, v: one[0] }) + '><span class="picker-name">' + (one[3] || '') + esc(one[1]) + '</span><span class="picker-meta">' + esc(one[2] || '') + '</span></button>').join('') : '<div class="picker-empty">Nothing matches that. Clear the box to see them all.</div>') + '<div class="picker-foot">showing ' + found.length + ' of ' + list.length + '</div></div>' : '') + '</div>';
  }
  const targetList = () => store.targets.filter((one) => !one.removed).map((one) => [one.id, one.name, one.customer || 'no customer']);
  const kindList = () => store.categories.map((one) => [one.id, one.name, plural(inCategory(one.id).filter((other) => other.inUse).length, 'subject'), catMark(one)]);
  function planFromForm(d) {
    const day = readDay(d.dayQ);
    const len = /^\d+$/.test(String(d[d.unit === 'days' ? 'days' : 'mins']).trim()) ? Number(d[d.unit === 'days' ? 'days' : 'mins']) : null;
    const start = d.unit === 'min' ? readTime(d.time) : null;
    const limits = d.unit === 'days' ? [1, 250] : [5, 1440];
    const lenOk = len !== null && len >= limits[0] && len <= limits[1];
    return { subject: d.subject, unit: d.unit, day: day, len: lenOk ? len : null, start: start, whole: day !== null && lenOk && (d.unit === 'days' || start !== null) };
  }
  const periodsKey = (d) => [d.subject, readDay(d.dayQ), d.mins, d.id].join('|');
  function problems(d) {
    const plan = planFromForm(d);
    const list = {};
    if (!target(d.target)) list.target = 'Choose who the booking is for.';
    if (!plan.len) list.len = d.unit === 'days' ? 'Enter 1 to 250 working days.' : 'Enter 5 to 1440 minutes.';
    if (d.mode === 'place') {
      if (!category(d.kind)) list.kind = 'Choose a kind.';
      else if (!subject(d.subject)) list.subject = 'Choose a subject.';
      if (plan.day === null) list.day = 'Choose a start day.';
      if (d.unit === 'min' && plan.start === null) list.time = 'Enter a time, such as 09:30.';
    } else if (readDay(d.neededQ) === null) list.needed = 'Choose the day it is needed by.';
    return list;
  }
  function bookingForm(d) {
    const plan = planFromForm(d);
    const wrong = d.tried ? problems(d) : {};
    const editing = d.id ? booking(d.id) : null;
    const place = d.mode === 'place';
    const kind = category(d.kind);
    let picker = '<div class="input-group"><span class="addon">' + ic('search') + '</span><input class="input" aria-label="Subject" placeholder="Search by name" disabled /></div><div class="picker"><div class="picker-empty">Choose a kind first. The people, rooms and equipment of that kind appear here.</div></div>';
    if (kind) {
      const all = store.subjects.filter((one) => one.cat === kind.id && (one.inUse || editing && editing.subject === one.name));
      const needle = d.typing !== 'subject' && d.subject && same(d.subject) === same(d.subjectQ) ? '' : same(d.subjectQ);
      const list = all.filter((one) => !needle || same(one.name).includes(needle)).map((one) => {
        if (!place || !plan.whole) return { one: one, words: '', free: true };
        const mine = Object.assign({}, plan, { subject: one.name });
        const hit = clashes(mine, d.id)[0];
        const gone = away(mine)[0];
        const out = outWords(mine);
        return { one: one, free: !hit && !gone && !out, words: hit ? (hit.unit === 'min' ? 'busy ' + clock(hit.start) + '–' + clock(hit.start + hit.len) : 'booked ' + dSpan(hit.day, endOf(hit))) : gone ? 'unavailable' : out || 'free' };
      }).sort((left, right) => right.free - left.free);
      picker = '<div class="input-group"><span class="addon">' + ic('search') + '</span><input class="input' + (wrong.subject ? ' input-invalid' : '') + '" data-f="subjectQ" aria-label="Subject" placeholder="Search by name" autocomplete="off" value="' + esc(d.subjectQ) + '" /></div><div class="picker" role="listbox" aria-label="Subjects, free ones first" data-scroll="subject">' +
        (list.length ? list.map((row) => '<button type="button" class="picker-row" role="option" data-subject-option="' + esc(row.one.name) + '" aria-selected="' + (row.one.name === d.subject) + '"' + act('picksubject', { v: row.one.name }) + '><span class="picker-name">' + esc(row.one.name) + '</span>' + (row.words ? '<span class="badge badge-' + (row.free ? 'success' : 'neutral') + '">' + row.words + '</span>' : '') + '</button>').join('')
          : '<div class="picker-empty">' + (all.length ? 'Nothing matches that. Clear the box to see them all.' : 'Nothing of that kind is on the bookings list yet. Add one under Subjects.') + '</div>') + '</div>';
    }
    let html = editing ? '' : segmented('What to do', [['place', 'Place on timeline'], ['later', 'Save for later']], d.mode, 'formmode');
    html += '<div class="form-grid form-grid-2">' + field('Target', combo(d, 'target', 'Target', targetList(), 'Search targets', wrong.target), { need: true, error: wrong.target }) + field('Subject kind', combo(d, 'kind', 'Subject kind', kindList(), 'Search kinds', wrong.kind), { need: place, after: place ? '' : '(optional)', error: wrong.kind }) +
      field('Subject', picker, { need: place, after: place ? '' : '(optional)', error: wrong.subject }) +
      field('Duration', '<div class="row" style="flex-wrap:nowrap">' + input(d, d.unit === 'days' ? 'days' : 'mins', 'Duration', { bad: wrong.len, attrs: 'inputmode="numeric"' }) + select(d, 'unit', 'Unit', [['days', 'working days'], ['min', 'minutes']]) + '</div>', { need: true, error: wrong.len });
    if (place) {
      const ends = !plan.whole ? '' : d.unit === 'days' ? 'Ends ' + dLong(lastDay(plan.day, plan.len)) + ', ' + plural(plan.len, 'working day') + '.' : 'Ends ' + clock(plan.start + plan.len) + (plan.start + plan.len > 1440 ? ' the next day' : '') + '.';
      html += field(d.unit === 'days' ? 'Start' : 'Start date', dayInput(d, 'dayQ', d.unit === 'days' ? 'Start' : 'Start date', wrong.day), { need: true, error: wrong.day, hint: d.unit === 'days' ? ends : '' });
      if (d.unit === 'min') {
        html += field('Start time', input(d, 'time', 'Start time', { bad: wrong.time, attrs: 'placeholder="09:30"' }), { need: true, error: wrong.time, hint: ends });
        if (d.subject && plan.day !== null && plan.len) {
          const periods = freePeriods(d.subject, plan.day, plan.len, d.id);
          html += field('Free periods', periods.length ? '<div class="free-periods" data-periods="1" tabindex="-1">' + periods.map((one, index) => '<span data-period="1">' + clock(one.from) + '–' + clock(one.to) + (index < periods.length - 1 ? ',' : '') + '</span>').join(' ') + (d.allPeriods === periodsKey(d) ? '' : ' ' + button('More', 'ghost btn-sm', 'allperiods')) + '</div>'
            : '<span class="t-hint">' + (dayOff(subject(d.subject), plan.day) ? esc(d.subject) + ' does not work on ' + dLong(plan.day) : 'No free period of ' + plan.len + ' minutes on ' + dLong(plan.day)) + '.</span>', { wide: true, after: esc(d.subject) + ', ' + dLong(plan.day) + ', ' + plan.len + ' minutes', hint: !subject(d.subject).week ? 'No hours are set for ' + esc(d.subject) + ', so free periods are counted from 09:00 to 17:00.' : periods.length ? '' : 'You can still type any time above.' });
        }
      }
    } else html += field('Needed by', dayInput(d, 'neededQ', 'Needed by', wrong.needed), { need: true, error: wrong.needed });
    html += field('Note', input(d, 'note', 'Note'), { wide: d.unit === 'min' && place }) + '</div>';
    let stop = false;
    let said = '';
    if (place && d.subject && plan.whole) {
      const hits = clashes(plan, d.id);
      const gone = away(plan);
      const out = outside(plan);
      stop = hits.length > 0 && blocks(d.subject);
      said = '<div class="stack-2 modal-said" data-form-messages="1" aria-live="polite">';
      if (hits.length) said += alertBox(stop ? 'error' : 'warning', plural(hits.length, 'clash', 'clashes') + (stop ? ' — this cannot be saved' : ' — this can still be saved'), hits.map((other) => esc(clashText(d.subject, other)) + '.').join('<br>') + (stop ? ' ' + esc(catOf(d.subject).name) + ' are set to Block.' : '') +
        (d.unit === 'days' ? '<div class="row" style="margin-top:0.5rem">' + button('Show who is free, ' + dSpan(plan.day, lastDay(plan.day, plan.len)), 'outline btn-sm', 'showfree') + '</div>' : ''));
      if (gone.length) said += alertBox('warning', 'Unavailable', gone.map((one) => esc(awayText(one)) + '. This does not stop the save.').join('<br>'));
      if (out) said += alertBox('warning', 'Outside working hours', esc(out) + '. This does not stop the save.');
      if (!hits.length && !gone.length && !out) said += alertBox('info', '', 'No clashes in this window. Saving places it straight away.');
      said += '</div>';
    }
    return frame(editing ? 'Edit booking ' + editing.id : 'New booking', editing ? esc(target(editing.target).name) + (editing.subject ? ', placed ' + whenOf(editing) : ', not placed yet') : '', html, { label: 'Booking', yes: editing ? 'Save changes' : 'Save', stop: stop, keys: true, said: said });
  }
  function frame(title, under, body, more) {
    return '<div class="modal' + (more.wide ? ' modal-wide' : '') + '" role="dialog" aria-modal="true" aria-label="' + (more.label || title) + '"><div class="modal-head"><div class="t-section">' + title + '</div>' + (under ? '<p class="muted" style="margin:0.25rem 0 0">' + under + '</p>' : '') + '</div><div class="modal-body stack-4" data-scroll="body">' + body + '</div>' + (more.said || '') +
      '<div class="modal-foot">' + (more.keys ? '<span class="t-hint"><span class="kbd">⌘</span> <span class="kbd">Enter</span> to save, <span class="kbd">Esc</span> to close</span>' : '') + (more.left || '') + '<span class="grow"></span>' + button(more.no || 'Cancel', 'outline', 'closedialog') + '<button type="button" class="btn ' + (more.danger ? 'btn-destructive-outline' : 'btn-primary') + '" data-primary="1"' + act('dialogyes') + (more.stop ? ' disabled' : '') + '>' + (more.yes || 'Save') + '</button></div></div>';
  }
  function placeForm(d) {
    const one = booking(d.id);
    const own = d.type === 'move' ? subject(one.subject).cat : null;
    const plan = placePlan(d);
    const say = plan.whole ? noticeOf(plan, one.id) : null;
    const wants = one.wants ? category(one.wants) : null;
    const list = inOrder(store.subjects.filter((other) => (other.inUse || other.name === one.subject) && (!own || other.cat === own)));
    const row = (other) => {
      const mine = Object.assign({}, plan, { subject: other.name });
      const words = !plan.whole ? '' : clashes(mine, one.id).length ? ' — booked' : away(mine).length ? ' — unavailable' : ' — ' + (outWords(mine) || 'free');
      return '<option value="' + esc(other.name) + '"' + (other.name === d.subject ? ' selected' : '') + '>' + esc(other.name) + words + '</option>';
    };
    const groups = store.categories.filter((cat) => list.some((other) => other.cat === cat.id)).sort((left, right) => (right === wants) - (left === wants));
    let html = '<div class="form-grid form-grid-2">' + field('Subject', '<select class="select" data-f="subject" aria-label="Subject">' + groups.map((cat) => '<optgroup label="' + esc(cat.name) + '">' + list.filter((other) => other.cat === cat.id).map(row).join('') + '</optgroup>').join('') + '</select>', { need: true, hint: d.type === 'move' ? 'Only subjects of the same category.' : '' }) +
      field(one.unit === 'days' ? 'Start' : 'Start date', dayInput(d, 'dayQ', one.unit === 'days' ? 'Start' : 'Start date', d.tried && plan.day === null), { need: true, error: d.tried && plan.day === null ? 'Choose a day.' : '', hint: one.unit === 'days' && plan.whole ? 'Ends ' + dLong(endOf(plan)) + ', ' + plural(plan.len, 'working day') + '.' : '' });
    if (one.unit === 'min') html += field('Start time', input(d, 'time', 'Start time', { bad: d.tried && plan.start === null }), { need: true, error: d.tried && plan.start === null ? 'Enter a time, such as 09:30.' : '', hint: (plan.whole ? 'Ends ' + clock(plan.start + plan.len) + '. ' : '') + 'The length stays ' + one.len + ' minutes.' });
    else if (d.type === 'move') html += field('Length', '<div class="row" style="flex-wrap:nowrap">' + input(d, 'days', 'Length in working days', { bad: d.tried && !plan.len, attrs: 'inputmode="numeric"' }) + '<span class="t-hint">working days</span></div>', { need: true, error: d.tried && !plan.len ? 'Enter 1 to 250.' : '' });
    html += '</div>';
    const said = '<div class="modal-said" data-form-messages="1" aria-live="polite">' + (!plan.whole ? '' : say ? alertBox(say.kind === 'block' ? 'error' : 'warning', '', esc(say.text) + '. ' + (say.kind === 'block' ? esc(catOf(plan.subject).name) + ' are set to Block, so it cannot go here.' : 'It can still go here, with a warning mark.')) : alertBox('success', '', 'No conflicts.')) + '</div>';
    const who = target(one.target).short;
    return frame(d.type === 'move' ? 'Move ' + one.id : 'Place ' + esc(who) + (one.work ? ', ' + esc(one.work) : '') + ', ' + lengthOf(one), d.type === 'move' ? esc(labelOf(one)) + ', now ' + esc(one.subject) + ', ' + whenOf(one) : one.needed == null ? '' : 'Needed by ' + dPlain(one.needed) + ', ' + leftWords(one.needed),
      html, { label: d.type === 'move' ? 'Move a booking' : 'Place booking', yes: d.type === 'move' ? (draft ? 'Add to draft' : 'Move') : 'Place', stop: say && say.kind === 'block', said: said });
  }
  function placePlan(d) {
    const one = booking(d.id);
    const len = one.unit === 'days' && d.type === 'move' ? (/^\d+$/.test(d.days) && Number(d.days) > 0 && Number(d.days) <= 250 ? Number(d.days) : null) : one.len;
    const day = readDay(d.dayQ);
    const start = one.unit === 'min' ? readTime(d.time) : null;
    return { subject: d.subject, unit: one.unit, day: day, len: len, start: start, whole: day !== null && !!len && (one.unit === 'days' || start !== null) };
  }
  function awayPlan(d) {
    const from = readDay(d.fromQ);
    const to = d.covers === 'day' ? readDay(d.toQ) : from;
    const start = readTime(d.t1);
    const end = readTime(d.t2);
    let wrong = null;
    if (from === null) wrong = ['from', 'Choose a day.'];
    else if (d.covers === 'day' && (to === null || to < from)) wrong = ['to', 'Choose the same day or a later one.'];
    else if (d.covers === 'range' && start === null) wrong = ['t1', 'Enter a time, such as 12:00.'];
    else if (d.covers === 'range' && (end === null || end <= start)) wrong = ['t2', 'Enter a time after the start.'];
    return { subject: d.subject, from: from, to: to, allDay: d.covers === 'day', start: start, end: end, wrong: wrong };
  }
  function awayForm(d) {
    const plan = awayPlan(d);
    const bad = (key) => d.tried && plan.wrong && plan.wrong[0] === key ? plan.wrong[1] : '';
    const range = d.covers === 'range';
    let html = '<div class="form-grid form-grid-2">' + field('Subject', select(d, 'subject', 'Subject', inOrder(store.subjects).map((one) => one.name)), { need: true }) + field('Reason', select(d, 'reason', 'Reason', REASONS), { need: true, hint: 'Kept in Planner. Everyone else sees only “Unavailable” with the dates.' }) +
      field('Covers', segmented('Covers', [['day', 'A whole day'], ['range', 'A time range']], d.covers, 'covers')) + field(range ? 'Day' : 'From', dayInput(d, 'fromQ', range ? 'Day' : 'From', bad('from')), { need: true, error: bad('from') });
    html += range ? field('From', input(d, 't1', 'From time', { bad: bad('t1') }), { need: true, error: bad('t1') }) + field('To', input(d, 't2', 'To time', { bad: bad('t2') }), { need: true, error: bad('t2') }) : field('To', dayInput(d, 'toQ', 'To', bad('to')), { need: true, error: bad('to') });
    html += '</div>' + field('Note', input(d, 'note', 'Note', { attrs: 'maxlength="200"' }), { hint: 'At most 200 characters.' });
    let said = '';
    if (!plan.wrong) {
      const hits = hitBy(plan);
      if (hits.length) said = '<div class="modal-said" aria-live="polite">' + alertBox('warning', 'This creates ' + plural(hits.length, 'conflict'), hits.map((one) => esc(target(one.target).name + ', ' + one.id + ', ' + whenOf(one))).join('<br>') + '<br>The booking stays where it is with a warning mark; unavailability never stops a booking.') + '</div>';
    }
    return frame('Unavailability', 'Saved in Planner availability for this subject.', html, { said: said });
  }
  const hitBy = (window) => store.bookings.filter((one) => isOpen(one) && one.subject === window.subject && one.day <= window.to && endOf(one) >= window.from && (window.allDay || one.unit === 'min' && overlap(one.start, one.len, window.start, window.end - window.start)));
  function categoryForm(d) {
    const chosen = { icon: d.icon, colour: d.colour };
    const html = field('Name', input(d, 'name', 'Name', { bad: d.wrong }), { need: true, error: d.wrong }) +
      field('Icon', '<div class="row wrap">' + ICONS.map((one) => '<button type="button" class="icon-pick c-' + d.colour + '" aria-label="' + one[1] + '" title="' + one[1] + '" aria-pressed="' + (one[0] === chosen.icon) + '"' + act('pickicon', { v: one[0], k: 'icon-' + one[0] }) + '>' + ic(one[0]) + '</button>').join('') + '</div>') +
      field('Colour', '<div class="row wrap">' + COLOURS.map((one) => '<button type="button" class="colour-pick c-' + one + '" aria-label="' + one[0].toUpperCase() + one.slice(1) + '" title="' + one[0].toUpperCase() + one.slice(1) + '" aria-pressed="' + (one === chosen.colour) + '"' + act('pickcolour', { v: one, k: 'colour-' + one }) + '></button>').join('') + '</div>') +
      field('Conflict mode', select(d, 'mode', 'Conflict mode', [['default', 'Organization default (' + (store.mode === 'warn' ? 'Warn' : 'Block') + ')'], ['warn', 'Warn'], ['block', 'Block']]), { hint: 'The same setting as the category exceptions in Bookings settings.' });
    return frame(d.id ? 'Edit category' : 'New category', '', html, { yes: d.id ? 'Save' : 'Create' });
  }
  /* Leads out of Bookings, where people and items are created and changed. */
  const leads = (d, label, where) => (store.access ? '<button type="button" class="link-out"' + act('leadout', { v: where, k: 'leadout' }) + '>' + label + ' ' + ic('external') + '</button>' : '') +
    '<div class="t-hint" aria-live="polite">' + (d.led ? 'In the app, this link opens ' + esc(d.led) + ' in a new tab. That page is not part of this prototype.' : '') + '</div>';
  function subjectForm(d) {
    const one = subject(d.id);
    const from = registryName(one.registry);
    const hours = !one.week ? '<div class="muted">No hours set. Free periods are counted from 09:00 to 17:00, and nothing warns about hours.</div>'
      : '<div class="week-list" data-week="1">' + weekLines(one.week).map((line) => '<div><span>' + line.days + '</span> <span' + (line.words ? '' : ' class="muted"') + '>' + (line.words || 'Day off') + '</span></div>').join('') + '</div>';
    return frame('Edit ' + esc(d.id), '', '<div class="form-grid form-grid-2">' + field('Category', select(d, 'cat', 'Category', store.categories.map((cat) => [cat.id, cat.name]))) + field('Time zone', select(d, 'zone', 'Time zone', ZONES)) + '</div>' +
      '<div class="card-inset stack-2"><div class="t-label">Working hours</div>' + hours + '<div>' + (store.access ? '' : '<span class="muted">The name and hours are kept in ' + from + '. Ask an administrator to change them.</span>') + leads(d, 'Change name or hours in ' + from, 'the page of ' + one.name + ' in ' + from) + '</div></div>', { label: 'Edit subject' });
  }
  const leftIn = (registry) => store.registry.filter((one) => one.registry === registry && !subject(one.name));
  function pickStart() {
    const fits = store.registry.find((one) => onBoard() && ui.cat && one.cat === ui.cat && !subject(one.name) && store.sources[one.registry]);
    return { type: 'existing', tab: fits ? fits.registry : 'Staff', q: '', picked: {}, cats: {}, led: '' };
  }
  function existingForm(d) {
    const tabs = ['Staff', 'Resources'].filter((id) => store.sources[id]);
    if (!tabs.includes(d.tab)) d.tab = tabs[0] || '';
    const people = d.tab === 'Staff';
    const from = registryName(d.tab);
    const left = leftIn(d.tab);
    const list = left.filter((one) => !d.q.trim() || same(one.name + ' ' + one.type).includes(same(d.q)));
    const count = Object.keys(d.picked).filter((name) => d.picked[name]).length;
    const create = people ? 'Create them in Employees' : 'Create it in Resources';
    const ask = '<span class="muted">Ask an administrator to add ' + (people ? 'them' : 'it') + '.</span>';
    const off = (!store.sources.Staff ? '<div class="t-hint">Employees are not offered: Staff members are switched off in Bookings settings.</div>' : '') + (!store.sources.Resources ? '<div class="t-hint">Resources are not offered: they are switched off in Bookings settings.</div>' : '');
    const hoursIn = (one) => one.week ? weekLines(one.week).filter((line) => line.words).map((line) => '<div>' + line.days + ' ' + line.words + '</div>').join('') : '<span class="muted">No hours set</span>';
    const rows = list.map((one) => '<tr><td><span class="check" role="checkbox" aria-label="Add ' + esc(one.name) + '" aria-checked="' + !!d.picked[one.name] + '"' + (one.inactive ? ' aria-disabled="true" title="Inactive in ' + from + '"' : ' tabindex="0"' + act('pickexisting', { v: one.name, k: 'pick-' + one.name })) + '>' + ic('check') + '</span></td><td' + (one.inactive ? ' class="muted"' : '') + '>' + esc(one.name) + '<div class="t-hint">' + one.type + '</div></td><td>' + hoursIn(one) + '</td><td>' +
      (one.inactive ? '<span class="badge badge-neutral">Inactive in ' + from + '</span>' : '<select class="select" aria-label="Category of ' + esc(one.name) + '" data-existing-cat="' + esc(one.name) + '">' + options(store.categories.map((cat) => [cat.id, cat.name]), catFor(d, one)) + '</select>') + '</td></tr>').join('');
    const body = !tabs.length ? '' : '<div class="tabs" role="tablist">' + tabs.map((id) => '<button type="button" role="tab" aria-selected="' + (id === d.tab) + '"' + act('existingtab', { v: id }) + '>From ' + registryName(id) + ' <span class="tab-count">' + leftIn(id).length + '</span></button>').join('') + '</div>' +
      '<div class="input-group"><span class="addon">' + ic('search') + '</span>' + input(d, 'q', 'Search ' + from, { attrs: 'placeholder="Search ' + from + '"' }) + '</div>' +
      (list.length ? '<div class="dt-scroll"><table class="table table-top"><thead><tr><th style="width:2rem"></th><th>Name</th><th>Working hours</th><th>Category</th></tr></thead><tbody>' + rows + '</tbody></table></div><div>' + (people ? 'Someone' : 'Something') + ' missing? ' + (store.access ? '' : ask) + leads(d, create, from) + '</div>'
        : '<div class="empty empty-short"><div class="t-card-title">' + (left.length ? (people ? 'No one' : 'Nothing') + ' to add with this name' : (people ? 'Everyone in Employees is' : 'Everything in Resources is') + ' already in Subjects') + '</div>' + (left.length ? '<p class="muted" style="margin:0">' + (people ? 'They' : 'It') + ' may already be in Subjects, or not in ' + from + ' yet.</p>' : '') + (store.access ? '' : ask) + '<div>' + leads(d, create, from) + '</div></div>');
    return frame('Add subjects', '', body + off, { wide: true, yes: count ? 'Add ' + plural(count, 'subject') : 'Add subjects', stop: !count });
  }
  const catFor = (d, one) => [d.cats[one.name], one.cat].find((id) => id && category(id)) || store.categories[0].id;
  function targetForm(d) {
    const body = field('Name', input(d, 'name', 'Name', { bad: d.wrong }), { need: true, error: d.wrong }) + field('Customer', combo(d, 'customer', 'Customer', CUSTOMERS.map((name) => [name, name, '']), 'Search customers', d.wrongCustomer), { error: d.wrongCustomer, hint: 'Optional. Data requests (export and erasure) cover this target only while it is linked to a customer.' }) + field('Time zone', select(d, 'zone', 'Time zone', ZONES));
    return frame(d.id ? 'Edit ' + esc(target(d.id).name) : 'New target', '', body, { label: d.id ? 'Edit target' : 'New target', left: d.id ? button('Delete', 'destructive-outline', 'deletetarget', { id: d.id }) : '' });
  }
  function dialogHtml(d) {
    if (d.type === 'booking') return bookingForm(d);
    if (d.type === 'place' || d.type === 'move') return placeForm(d);
    if (d.type === 'unavail') return awayForm(d);
    if (d.type === 'category') return categoryForm(d);
    if (d.type === 'subject') return subjectForm(d);
    if (d.type === 'existing') return existingForm(d);
    if (d.type === 'target') return targetForm(d);
    return frame(esc(d.title), '', '<p style="margin:0">' + esc(d.text) + '</p>', { yes: d.yes, no: d.no, danger: true, keys: false });
  }

  /* What a dialog starts with. */
  function newBooking(more) {
    const set = Object.assign({ type: 'booking', id: null, mode: 'place', target: null, targetQ: '', kind: null, kindQ: '', subject: null, subjectQ: '', unit: 'days', days: '1', mins: '30', dayQ: dFull(nextWork(onBoard() ? ui.board.day : TODAY)), time: '', neededQ: '', note: '', open: null, tried: false }, more);
    if (set.target) set.targetQ = target(set.target).name;
    if (set.subject) { set.kind = subject(set.subject).cat; set.subjectQ = set.subject; }
    if (set.kind) set.kindQ = category(set.kind).name;
    return set;
  }
  function editBooking(id) {
    const one = booking(id);
    const chosen = one.subject || one.wish || null;
    return newBooking({ id: id, mode: one.subject ? 'place' : 'later', target: one.target, subject: chosen, kind: chosen ? null : one.wants, unit: one.unit, days: one.unit === 'days' ? String(one.len) : '1', mins: one.unit === 'min' ? String(one.len) : '30',
      dayQ: dFull(one.day || nextWork(TODAY)), time: one.start === null ? '' : clock(one.start), neededQ: one.needed == null ? '' : dFull(one.needed), note: one.note });
  }
  function placeStart(id, more) {
    const one = booking(id);
    const day = more && more.day != null ? more.day : one.unit === 'days' ? nextWork(onBoard() ? ui.board.day : TODAY + 1) : onBoard() ? ui.board.day : nextWork(TODAY + 1);
    const pool = inOrder(store.subjects.filter((other) => other.inUse && (!one.wants || other.cat === one.wants)));
    const fits = (other) => one.unit === 'days' ? !noticeOf({ subject: other.name, unit: 'days', day: day, len: one.len }) : freePeriods(other.name, day, one.len).length;
    const usual = (pool.length ? pool : store.subjects.filter((other) => other.inUse));
    const chosen = more && more.subject || (one.wish && subject(one.wish) && subject(one.wish).inUse ? one.wish : (usual.find(fits) || usual[0]).name);
    const first = one.unit === 'min' ? freePeriods(chosen, day, one.len)[0] : null;
    return { type: 'place', id: id, subject: chosen, dayQ: dFull(day), time: more && more.time ? more.time : first ? clock(first.from) : '09:00', tried: false };
  }
  const moveStart = (id) => { const one = booking(id); return { type: 'move', id: id, subject: one.subject, dayQ: dFull(one.day), days: String(one.len), time: one.start === null ? '' : clock(one.start), tried: false }; };
  function awayStart(more) {
    const day = onBoard() ? ui.board.day : nextWork(TODAY + 1);
    const usual = onBoard() && ui.board.mode === 'week' ? ui.board.subject : (inOrder(inCategory(ui.cat))[0] || store.subjects[0]).name;
    return Object.assign({ type: 'unavail', subject: usual, reason: 'Leave', covers: 'day', fromQ: dFull(day), toQ: dFull(day), t1: '12:00', t2: '12:30', note: '', tried: false }, more);
  }
  function targetStart(id, more) {
    const one = id ? target(id) : null;
    return Object.assign({ type: 'target', id: id, name: one ? one.name : '', customer: one ? one.customer : null, customerQ: one && one.customer || '', zone: one ? one.zone : ZONES[0], open: null }, more);
  }

  /* Opening and closing. A dialog opens over the screen it was asked for on,
     and closing it leaves that screen as it was. */
  function openDialog(d, options) {
    const active = document.activeElement;
    dialogs[here] = Object.assign({ back: here, from: active && active.getAttribute && active.getAttribute('data-k') }, d);
    delete pops[here];
    draw();
    if (!(options && options.quiet)) focusDialog();
  }
  function focusDialog() {
    const box = $('#' + here + ' [data-dialog] [role="dialog"]');
    if (!box) return;
    const first = $('[data-first], input:not([disabled]), select', box) || $('[data-primary]', box);
    if (first) { quietFocus = true; first.focus({ preventScroll: true }); quietFocus = false; }
  }
  let quietFocus = false;
  function closeDialog() {
    const d = dialogs[here];
    if (!d) return;
    if (d.over) { dialogs[here] = d.over; drawDialog(here); focusDialog(); return; }
    delete dialogs[here];
    const to = d.back !== here ? d.back : HOMES[here];
    if (to && to !== here) { go(to); return; }
    draw();
    const opener = d.from && $('#' + here + ' [data-k="' + CSS.escape(d.from) + '"]');
    if (opener) opener.focus({ preventScroll: true });
  }

  /* ── Saving what a dialog holds ──────────────────────────────────── */
  const DO = {
    booking(d) {
      d.tried = true;
      if (Object.keys(problems(d)).length) { d.open = null; drawDialog(here); const bad = $('#' + here + ' [data-dialog] .input-invalid'); if (bad) { quietFocus = true; bad.focus(); quietFocus = false; } return; }
      const plan = planFromForm(d);
      const place = d.mode === 'place';
      if (place && clashes(plan, d.id).length && blocks(d.subject)) return;
      const notice = place ? noticeOf(plan, d.id) : null;
      const before = snap();
      let one = d.id ? booking(d.id) : null;
      if (!one) {
        one = { id: 'BK-' + store.nextId, work: '', status: 'planned', needs: '', zone: null };
        store.nextId += 1;
        store.bookings.push(one);
      }
      const chosen = subject(d.subject);
      Object.assign(one, { target: d.target, unit: d.unit, len: plan.len, note: d.note.trim(), wants: d.kind, wish: place ? null : d.subject, subject: place ? d.subject : null, day: place ? plan.day : null, start: place ? plan.start : null });
      one.needed = place ? (d.id && before.bookings.find((other) => other.id === d.id).needed) || plan.day : readDay(d.neededQ);
      if (!place) one.needs = chosen ? chosen.name : d.kind ? category(d.kind).name : '';
      finish(one, (d.id ? 'Saved. ' : 'Booking ' + one.id + ' saved: ') + target(one.target).name + (place ? ', ' + one.subject + ', ' + whenOf(one) : ', waiting in Unplaced') + (notice ? '. ' + notice.text : ''), before, !!notice);
    },
    place(d) {
      d.tried = true;
      const plan = placePlan(d);
      if (!plan.whole) { drawDialog(here); return; }
      const notice = noticeOf(plan, d.id);
      if (notice && notice.kind === 'block') return;
      const before = snap();
      const one = booking(d.id);
      Object.assign(one, { subject: plan.subject, day: plan.day, start: plan.start, len: plan.len });
      if (one.needed == null) one.needed = plan.day;
      if (draft) { delete dialogs[here]; draw(); say('Added to the draft. Nothing is saved until you click Save changes.'); return; }
      finish(one, (d.type === 'move' ? 'Moved to ' : 'Placed on ') + one.subject + ', ' + whenOf(one) + (notice ? '. ' + notice.text : ''), before, !!notice);
    },
    unavail(d) {
      d.tried = true;
      const plan = awayPlan(d);
      if (plan.wrong) { drawDialog(here); return; }
      const before = snap();
      const hits = hitBy(plan);
      store.unavailable.push({ id: 'u' + Date.now(), subject: plan.subject, from: plan.from, to: plan.to, allDay: plan.allDay, start: plan.start, end: plan.end, reason: d.reason });
      const board = onBoard();
      delete dialogs[here];
      if (board || !plan.allDay) {
        if (!board) ui.board.mode = 'day';
        const week = ui.board.mode === 'week';
        if (!week || mondayOf(plan.from) !== mondayOf(ui.board.day)) ui.board.day = plan.from;
        if (week) ui.board.subject = plan.subject;
        if (ui.cat && subject(plan.subject).cat !== ui.cat) ui.cat = '';
        if (here !== 's18') go('s18'); else draw();
      } else {
        showDay(plan.from);
        if (HOMES[here]) go('s2'); else draw();
      }
      say(plan.subject + ' is unavailable ' + awayWhen(plan) + (hits.length ? '. This creates ' + plural(hits.length, 'conflict') + ': ' + hits.map((one) => one.id).join(', ') : ''), { warn: hits.length > 0, undo: () => { restore(before); draw(); say('Undone.'); } });
    },
    category(d) {
      const name = d.name.trim();
      if (!name) d.wrong = 'Give the category a name.';
      else if (store.categories.some((one) => one.id !== d.id && same(one.name) === same(name))) d.wrong = 'There is already a category with this name.';
      else d.wrong = null;
      if (d.wrong) { drawDialog(here); return; }
      const values = { name: name, icon: d.icon, colour: d.colour, mode: d.mode };
      delete dialogs[here];
      ui.settings = null;
      change(d.id ? name + ' saved' : name + ' created. It is in the category filter on the Timeline', () => { if (d.id) Object.assign(category(d.id), values); else store.categories.push(Object.assign({ id: 'c' + Date.now() }, values)); });
    },
    subject(d) {
      delete dialogs[here];
      change(d.id + ' saved', () => Object.assign(subject(d.id), { cat: d.cat, zone: d.zone }));
    },
    existing(d) {
      const list = store.registry.filter((one) => d.picked[one.name]).map((one) => ({ name: one.name, kind: one.registry === 'Staff' ? 'Person' : 'Thing', cat: catFor(d, one), week: one.week, inUse: true, zone: ZONES[0], registry: one.registry }));
      if (list.length) addSubjects(list, d);
    },
    target(d) {
      const name = d.name.trim();
      d.wrong = !name ? 'Give the target a name.' : store.targets.some((one) => one.id !== d.id && same(one.name) === same(name)) ? 'There is already a target with this name.' : null;
      d.wrongCustomer = d.customerQ.trim() && !d.customer ? 'Choose a customer from the list, or clear the box.' : null;
      if (d.wrong || d.wrongCustomer) { d.open = null; drawDialog(here); return; }
      const one = d.id ? target(d.id) : null;
      const linked = d.customer && (!one || one.customer !== d.customer);
      delete dialogs[here];
      change(name + (linked ? ' is linked to ' + d.customer : d.id ? ' saved' : ' added'), () => {
        const values = { name: name, customer: d.customer || null, zone: d.zone };
        if (!d.id) store.targets.push(Object.assign({ id: 't' + Date.now(), short: name, removed: false }, values));
        else { const now = target(d.id); if (now.name !== name) now.short = now.short === now.name ? name : name.split(' ').pop(); Object.assign(now, values); }
      });
    },
    confirm(d) { delete dialogs[here]; draw(); d.run(); }
  };
  DO.move = DO.place;
  function addSubjects(list, d) {
    const back = d.back !== here ? d.back : HOMES[here] || here;
    const before = snap();
    delete dialogs[here];
    store.subjects = store.subjects.concat(list);
    ui.load.s9 = null;
    ui.show = '';
    ui.added = list.length === 1 ? list[0].name : list.length + ' subjects';
    if (back !== here) go(back); else draw();
    say(list.map((one) => one.name).join(', ') + ' added', { undo: () => { restore(before); ui.added = null; draw(); say('Undone.'); } });
  }
  function finish(one, text, before, warn) {
    const d = dialogs[here];
    delete dialogs[here];
    ui.free = null;
    ui.marked = [one.id];
    const back = d && d.back !== here ? d.back : HOMES[here] || here;
    if (back !== here) go(back); else draw();
    say(text, { warn: warn, undo: () => { restore(before); ui.marked = []; draw(); say('Undone.'); } });
  }

  /* ── Moving between screens ──────────────────────────────────────── */
  const stateOf = (id) => { const chosen = $('#' + id + ' .screen-meta .states button[aria-selected="true"]'); return chosen ? chosen.getAttribute('data-state') : ''; };
  function go(id) {
    byApp = true;
    const link = $('.screen-nav a[data-goto="' + id + '"]');
    if (link) link.click();
    byApp = false;
    here = id;
    draw();
  }
  function showDay(day) {
    if (day < ui.start || day > ui.start + 6) ui.start = day - 2;
  }
  function showOnTimeline(ids) {
    const first = booking(ids[0]);
    if (ui.cat && subject(first.subject).cat !== ui.cat) ui.cat = '';
    ui.onlyConflicts = false;
    ui.free = null;
    showDay(Math.max.apply(null, ids.map((id) => booking(id).day)));
    ui.show = '';
    go('s2');
    bringIntoView('[data-bar="' + ids[0] + '"]');
  }
  function bringIntoView(selector) {
    window.__lookingAt = Date.now();
    requestAnimationFrame(() => requestAnimationFrame(() => { const node = $('#' + here + ' ' + selector); if (node) node.scrollIntoView({ block: 'center' }); }));
  }
  function openCard(id) {
    if (here === 's15') { ui.viewerCard = id; draw(); return; }
    if (here !== 's5') ui.cardFrom = here;
    ui.cardPlanner = true;
    ui.card = id;
    const one = booking(id);
    if (ui.cardFrom !== 's18' && one.subject) { showDay(one.day); if (ui.cat && subject(one.subject).cat !== ui.cat) ui.cat = ''; }
    ui.marked = [id];
    if (here === 's5') { delete pops.s5; draw(); } else go('s5');
  }
  function leaveDraft(next) {
    if (here !== 's3' || !draft || !changesNow().length) { next(); return; }
    openDialog({ type: 'confirm', title: 'Discard ' + plural(changesNow().length, 'change') + '?', text: 'The changes in this draft are not saved yet. Leaving now puts the bookings back where they were.', yes: 'Discard', no: 'Keep editing', run: next });
  }
  function dropDraft() { if (draft) { store.bookings = clone(draft.bookings); draft = null; } ui.stale = false; }
  function saveDraft() {
    const before = clone(draft.bookings);
    const list = changesNow();
    const stay = list.filter((one) => clashes(one, one.id).length && blocks(one.subject));
    const warned = list.filter((one) => !stay.includes(one) && noticeOf(one, one.id));
    const saved = list.length - stay.length;
    const undo = () => { store.bookings = clone(before); if (draft) draft = { bookings: clone(before) }; ui.notice = null; draw(); say('Undone.'); };
    if (stay.length) {
      draft = { bookings: store.bookings.map((one) => stay.includes(one) ? clone(before.find((other) => other.id === one.id)) : clone(one)) };
      ui.notice = { title: plural(saved, 'change') + ' saved, ' + stay.length + ' not saved', lines: stay.map((one) => one.id + ': ' + clashText(one.subject, clashes(one, one.id)[0]) + '. ' + catOf(one.subject).name + ' are set to Block, so it stays in your draft.') };
      draw();
      say(plural(saved, 'change') + ' saved', { undo: undo });
      return;
    }
    draft = null;
    ui.notice = warned.length ? { title: plural(saved, 'change') + ' saved, ' + warned.length + ' with a warning', lines: warned.map((one) => one.id + ': ' + noticeOf(one, one.id).text + '. The booking keeps its warning mark until someone moves it.') } : null;
    if (demo) draw(); else go('s2');
    say(plural(saved, 'change') + ' saved', { undo: undo });
  }

  /* ── What each button does ───────────────────────────────────────── */
  function setStatus(id, status, words) {
    const one = booking(id);
    ui.pair = null;
    change(one.id + ', ' + target(one.target).name + ': ' + words, () => { one.status = status; });
  }
  function patchForm(work) { const d = dialogs[here]; work(d); drawDialog(here); }
  const ACT = {
    pop(data, node) {
      const now = pops[here];
      if (now && now.kind === data.pop && now.id === data.id) { delete pops[here]; drawPop(here); return; }
      const day = onBoard() ? ui.board.day : ui.start;
      pops[here] = { kind: data.pop, id: data.id, host: here, anchor: anchorOf(node), month: dateOf(day).getMonth() + (dateOf(day).getFullYear() - 2026) * 12 };
      drawPop(here);
      const first = $('#' + here + ' [data-pop-box] button, #' + here + ' [data-pop-box] select');
      if (first) first.focus({ preventScroll: true });
    },
    closepop() { closePop(); },
    month(data) { pops[here].month += Number(data.by); drawPop(here); },
    jump(data) {
      const day = Number(data.day);
      if (onBoard()) ui.board.day = day; else showDay(day);
      closePop();
      draw();
    },
    setcat(data) {
      ui.cat = data.v;
      const list = inCategory(ui.cat);
      if (ui.board.mode === 'week' && list.length && !list.some((one) => one.name === ui.board.subject)) ui.board.subject = list[0].name;
      closePop();
      draw();
    },
    step(data) { if (onBoard()) ui.board.day += Number(data.by); else ui.start += Number(data.by); draw(); },
    today() { if (onBoard()) ui.board.day = TODAY; else ui.start = TODAY - 2; draw(); },
    onlyconflicts() { ui.onlyConflicts = !ui.onlyConflicts; draw(); },
    hideaway() { ui.hideAway = !ui.hideAway; draw(); },
    unpair() { ui.pair = null; draw(); },
    retry() { ui.show = ''; ui.board.failed = false; ui.load[here] = null; draw(); },
    view(data) {
      if (here === 's15') { ui.viewer = data.v; ui.viewerCard = null; if (data.v !== 'timeline') ui.board.mode = data.v; draw(); return; }
      leaveDraft(() => {
        if (data.v === 'timeline') { go('s2'); return; }
        ui.board.mode = data.v;
        const list = inCategory(ui.cat);
        if (data.v === 'week' && list.length && !list.some((one) => one.name === ui.board.subject)) ui.board.subject = inOrder(list)[0].name;
        if (here === 's18') draw(); else go('s18');
      });
    },
    openday(data) { leaveDraft(() => { ui.board.day = Number(data.day); ui.board.mode = 'day'; if (here === 's15') { ui.viewer = 'day'; draw(); } else go('s18'); }); },
    openvisit(data) { ui.marked = [data.id]; ui.board.day = booking(data.id).day; ui.board.mode = 'day'; go('s18'); bringIntoView('[data-visit="' + data.id + '"]'); },
    slot(data, node, event) {
      const box = node.getBoundingClientRect();
      const grid = node.closest('[data-board]');
      const from = Number(grid.getAttribute('data-from'));
      const to = Number(grid.getAttribute('data-to'));
      const start = from + Math.floor((event.clientY - box.top) / box.height * (to - from) / 15) * 15;
      openDialog(newBooking({ subject: data.subject, unit: 'min', dayQ: dFull(Number(data.day)), time: clock(start) }));
    },
    new(data) { openDialog(newBooking(data.target ? { target: data.target } : {})); },
    unavail() { openDialog(awayStart()); },
    edit() { go('s3'); },
    discard() { leaveDraft(() => go('s2')); },
    savedraft() { saveDraft(); },
    stale(data) { if (data.v === 'theirs') { const one = booking('BK-1038'); one.day = 6; const was = draft.bookings.find((other) => other.id === 'BK-1038'); was.day = 6; } ui.stale = false; draw(); },
    move(data) { openDialog(moveStart(data.id)); },
    locked(data) { say(data.id + ' is ' + STATUS[booking(data.id).status][0].toLowerCase() + ', so it cannot be moved. Reopen it from its card first.', { warn: true }); },
    place(data) { closePop(); openDialog(placeStart(data.id)); },
    card(data) { openCard(data.id); },
    closecard() { if (here === 's15') { ui.viewerCard = null; draw(); return; } const id = ui.card; go(ui.cardFrom); const node = $('#' + here + ' [data-k="bar-' + id + '"], #' + here + ' [data-k="visit-' + id + '"]'); if (node) node.focus({ preventScroll: true }); },
    pair(data) { ui.pair = [data.a, data.b]; ui.marked = []; showOnTimeline([data.a, data.b]); },
    showbooking(data) { ui.pair = null; ui.marked = [data.id]; showOnTimeline([data.id]); },
    editbooking(data) { openDialog(editBooking(data.id)); },
    complete(data) { setStatus(data.id, 'completed', 'completed'); },
    noshow(data) { setStatus(data.id, 'noshow', 'marked as a no-show'); },
    cancelbooking(data) { setStatus(data.id, 'cancelled', 'cancelled'); },
    reopen(data) {
      const one = booking(data.id);
      const hit = clashes(one, one.id)[0];
      if (hit && blocks(one.subject)) { closePop(); say('Not reopened: ' + clashText(one.subject, hit) + ', and ' + catOf(one.subject).name + ' are set to Block.', { warn: true }); return; }
      setStatus(data.id, 'planned', 'reopened, it is planned again' + (hit ? '. ' + clashText(one.subject, hit) : ''));
    },
    unplace(data) {
      const one = booking(data.id);
      ui.pair = null;
      change(one.id + ', ' + target(one.target).name + ': taken off ' + one.subject + ', now waiting in Unplaced', () => { one.wants = subject(one.subject).cat; one.needs = catOf(one.subject).name; one.subject = null; one.day = null; one.start = null; });
    },
    copyid(data) { closePop(); if (navigator.clipboard) navigator.clipboard.writeText(data.id).then(() => say(data.id + ' copied'), () => say('Copying is not allowed in this browser. The ID is ' + data.id, { warn: true })); else say('The ID is ' + data.id); },
    sort(data) { const index = Number(data.i); const now = ui.sort[here]; ui.sort[here] = now && now[0] === index ? [index, -now[1]] : [index, 1]; draw(); },
    dropfilter(data) { ui.bookings[data.v] = typeof ui.bookings[data.v] === 'boolean' ? false : ''; draw(); },
    setfilter(data) { filtersOf(here)[data.key] = data.v; draw(); },
    flipfilter(data) { filtersOf(here)[data.key] = !filtersOf(here)[data.key]; draw(); },
    clearfilters() { const want = filtersOf(here); Object.keys(want).forEach((key) => { want[key] = typeof want[key] === 'boolean' ? false : ''; }); draw(); },
    bell(data, node) { ACT.pop({ pop: 'bell' }, node); },
    firstsubject() { go('s9'); ACT.addsubject(); },
    addsubject() { openDialog(pickStart()); },
    leadout(data) { patchForm((d) => { d.led = data.v; }); },
    editsubject(data) { const one = subject(data.id); openDialog({ type: 'subject', id: one.name, cat: one.cat, zone: one.zone }); },
    outofuse(data) { change(data.id + ' is out of use. Its bookings stay, and it is no longer offered for new ones', () => { subject(data.id).inUse = false; }); },
    backinuse(data) { change(data.id + ' is back in use', () => { subject(data.id).inUse = true; }); },
    showsubject(data) { ui.cat = ''; ui.onlyConflicts = false; ui.free = null; ui.show = ''; ui.pair = null; ui.marked = []; ui.subjectMark = data.id; keepMark = true; go('s2'); keepMark = false; bringIntoView('.tl-row[data-subject="' + CSS.escape(data.id) + '"]'); },
    newtarget() { openDialog(targetStart(null)); },
    edittarget(data) { openDialog(targetStart(data.id)); },
    linktarget(data) { openDialog(targetStart(data.id, { open: 'customer', customerQ: '', customer: null }), { quiet: true }); const box = $('#' + here + ' [data-f="customerQ"]'); if (box) box.focus({ preventScroll: true }); },
    targetbookings(data) { ui.bookings = noBookingFilters(); ui.bookings.window = false; ui.bookings.target = data.id; ui.load.s8 = null; go('s8'); },
    deletetarget(data) {
      const one = target(data.id);
      const count = bookingsFor(one.id).length;
      closePop();
      if (count) { say(one.name + ' cannot be deleted: it has ' + plural(count, 'booking') + '.', { warn: true }); return; }
      openDialog({ type: 'confirm', title: 'Delete ' + one.name + '?', text: 'It has no bookings. It leaves the list of targets.', yes: 'Delete', over: dialogs[here], run: () => change(one.name + ' deleted', () => { store.targets = store.targets.filter((other) => other.id !== one.id); }) });
    },
    newcat() { openDialog({ type: 'category', id: null, name: '', icon: 'user', colour: 'blue', mode: 'default' }); },
    editcat(data) { const one = category(data.id); openDialog({ type: 'category', id: one.id, name: one.name, icon: one.icon, colour: one.colour, mode: one.mode }); },
    deletecat(data) {
      const one = category(data.id);
      const count = inCategory(one.id).length;
      if (count) { say(one.name + ' cannot be deleted: ' + (count === 1 ? '1 subject uses' : count + ' subjects use') + ' it. Move them to another category first.', { warn: true }); return; }
      openDialog({ type: 'confirm', title: 'Delete ' + one.name + '?', text: 'No subject uses this category. It leaves the list and the category filters.', yes: 'Delete', run: () => { if (ui.cat === one.id) ui.cat = ''; ui.settings = null; change(one.name + ' deleted', () => { store.categories = store.categories.filter((other) => other.id !== one.id); store.bookings.forEach((other) => { if (other.wants === one.id) other.wants = null; }); }); } });
    },
    policymode(data) { settingsNow().mode = data.v; draw(); },
    addexception() { const now = settingsNow(); const next = store.categories.find((one) => !now.rows.some((row) => row.cat === one.id)); if (next) now.rows.push({ cat: next.id, mode: now.mode === 'warn' ? 'block' : 'warn' }); draw(); },
    dropexception(data) {
      const now = settingsNow();
      const row = now.rows[Number(data.i)];
      const name = category(row.cat).name;
      openDialog({ type: 'confirm', title: 'Delete the exception for ' + name + '?', text: name + ' goes back to the default mode. Press Save policy to keep the change.', yes: 'Delete', run: () => { now.rows.splice(now.rows.indexOf(row), 1); draw(); } });
    },
    dropholiday(data, node) {
      const row = node.closest('tr');
      const box = $('input', row);
      const name = (box ? box.value : row.cells[0].textContent).trim() || 'this holiday';
      if (!data.k) { holidayKeys += 1; node.setAttribute('data-k', 'holiday-' + holidayKeys); node.focus({ preventScroll: true }); }
      openDialog({ type: 'confirm', title: 'Delete ' + name + '?', text: 'It leaves the list of holidays. Press Save calendar to keep the change.', yes: 'Delete', run: () => row.remove() });
    },
    savepolicy() { const now = settingsNow(); ui.settings = null; change('Conflict policy saved', () => { store.mode = now.mode; store.categories.forEach((one) => { const row = now.rows.find((other) => other.cat === one.id); one.mode = row ? row.mode : 'default'; }); }); },
    source(data) { const now = settingsNow(); now.sources[data.v] = !now.sources[data.v]; draw(); },
    savesources() {
      const now = settingsNow();
      const off = Object.keys(now.sources).filter((key) => !now.sources[key]).map((key) => key === 'Staff' ? 'Staff members' : key);
      ui.settings = null;
      change('Sources saved. ' + (off.length ? off.join(' and ') + ' are no longer offered when subjects are added' : 'Resources and Staff members are both in use'), () => { store.sources = clone(now.sources); });
    },
    closedialog() { closeDialog(); },
    dialogyes() { const d = dialogs[here]; const yes = $('#' + here + ' [data-dialog] [data-primary]'); if (d && yes && !yes.disabled) DO[d.type](d); },
    formmode(data) { patchForm((d) => { d.mode = data.v; d.tried = false; if (d.mode === 'later' && !d.neededQ) d.neededQ = ''; }); },
    covers(data) { patchForm((d) => { d.covers = data.v; d.tried = false; if (data.v === 'range' && d.reason === 'Leave') d.reason = 'Break'; }); },
    pickicon(data) { patchForm((d) => { d.icon = data.v; }); },
    pickcolour(data) { patchForm((d) => { d.colour = data.v; }); },
    existingtab(data) { patchForm((d) => { d.tab = data.v; d.q = ''; d.led = ''; }); },
    pickexisting(data) { patchForm((d) => { d.picked[data.v] = !d.picked[data.v]; }); },
    pickcombo(data) { patchForm((d) => { chooseIn(d, data.key, data.v); d.open = null; }); },
    clearcombo(data) { patchForm((d) => { chooseIn(d, data.key, null); d.open = data.key; }); const box = $('#' + here + ' [data-f="' + data.key + 'Q"]'); if (box) box.focus({ preventScroll: true }); },
    picksubject(data) { patchForm((d) => { d.subject = data.v; d.subjectQ = data.v; d.typing = null; firstStart(d); }); },
    allperiods() {
      patchForm((d) => { d.allPeriods = periodsKey(d); });
      $('#' + here + ' [data-periods]').focus({ preventScroll: true });
    },
    showfree() {
      const d = dialogs[here];
      const plan = planFromForm(d);
      ui.free = { cat: d.kind, from: plan.day, len: plan.len, form: Object.assign({}, d, { back: d.back !== here ? d.back : HOMES[here] || here }) };
      delete dialogs[here];
      ui.cat = '';
      ui.onlyConflicts = false;
      showDay(plan.day);
      keepFree = true;
      go('s2');
      keepFree = false;
    },
    usefree(data) {
      const form = ui.free.form;
      ui.free = null;
      if (data.name) { form.subject = data.name; form.subjectQ = data.name; }
      dialogs.s2 = form;
      draw();
      focusDialog();
    }
  };
  let keepFree = false;
  let keepMark = false;
  function chooseIn(d, key, value) {
    d[key] = value;
    d.typing = null;
    const list = key === 'target' ? targetList() : key === 'kind' ? kindList() : CUSTOMERS.map((name) => [name, name]);
    const found = list.find((one) => one[0] === value);
    d[key + 'Q'] = found ? found[1] : '';
    if (key === 'kind') { if (!d.subject || subject(d.subject).cat !== value) { d.subject = null; d.subjectQ = ''; } }
  }
  function firstStart(d) {
    if (d.unit !== 'min' || d.time || !d.subject) return;
    const plan = planFromForm(d);
    if (plan.day === null || !plan.len) return;
    const first = freePeriods(d.subject, plan.day, plan.len, d.id)[0];
    if (first) d.time = clock(first.from);
  }
  function typed(d, key, value) {
    d[key] = value;
    d.typing = key.replace(/Q$/, '');
    if (/Q$/.test(key) && ['targetQ', 'kindQ', 'customerQ'].includes(key)) {
      const name = key.slice(0, -1);
      const list = name === 'target' ? targetList() : name === 'kind' ? kindList() : CUSTOMERS.map((one) => [one, one]);
      const exact = list.find((one) => same(one[1]) === same(value));
      d[name] = exact ? exact[0] : null;
      d.open = name;
      if (name === 'kind' && d.subject && subject(d.subject).cat !== d.kind) { d.subject = null; d.subjectQ = ''; }
    }
    if (key === 'subjectQ') { const exact = store.subjects.find((one) => one.cat === d.kind && one.inUse && same(one.name) === same(value)); d.subject = exact ? exact.name : null; }
    if (key === 'unit' || key === 'dayQ' || key === 'mins') firstStart(d);
  }

  /* ── Drawing ─────────────────────────────────────────────────────── */
  function put(node, html) {
    if (!node) return;
    const active = document.activeElement;
    const inside = active && node.contains(active);
    const key = inside && (active.getAttribute('data-f') ? '[data-f="' + active.getAttribute('data-f') + '"]' : active.getAttribute('data-k') ? '[data-k="' + CSS.escape(active.getAttribute('data-k')) + '"]' : active.getAttribute('data-act') ? '[data-act="' + active.getAttribute('data-act') + '"]' + ['v', 'id', 'key'].filter((name) => active.hasAttribute('data-' + name)).map((name) => '[data-' + name + '="' + CSS.escape(active.getAttribute('data-' + name)) + '"]').join('') : null);
    const caret = inside && active.tagName === 'INPUT' ? [active.selectionStart, active.selectionEnd] : null;
    const scrolls = {};
    $$('[data-scroll]', node).forEach((one) => { scrolls[one.getAttribute('data-scroll')] = [one.scrollLeft, one.scrollTop]; });
    node.innerHTML = html;
    $$('[data-scroll]', node).forEach((one) => { const was = scrolls[one.getAttribute('data-scroll')]; if (was) { one.scrollLeft = was[0]; one.scrollTop = was[1]; } });
    const again = key && $(key, node);
    if (again && again !== document.activeElement) {
      quietFocus = true;
      again.focus({ preventScroll: true });
      quietFocus = false;
      if (caret && again.tagName === 'INPUT') again.setSelectionRange(caret[0], caret[1]);
    }
  }
  function pageHtml(id) {
    if (id === 's18') return boardPage(id, ui.board.mode, false);
    if (id === 's5' && ui.cardFrom === 's18') return boardPage(id, ui.board.mode, false);
    if (id === 's15' && ui.viewer !== 'timeline') return boardPage(id, ui.viewer, true);
    if (id === 's8') return bookingsPage();
    if (id === 's9' || id === 's11') return subjectsPage();
    if (id === 's12') return categoriesPage();
    if (id === 's13') return targetsPage();
    return timelinePage(id);
  }
  function drawScreen(id) {
    if (id === 's1') drawSettings();
    else put($('#' + id + ' [data-app="page"]'), pageHtml(id));
    drawDialog(id);
    drawPop(id);
  }
  function draw() {
    freeCache = {};
    if (document.body.classList.contains('proto-focus')) drawScreen(here);
    else $$('.screen').forEach((screen) => drawScreen(screen.id));
    const count = notifications().length;
    $$('[data-notification-count]').forEach((node) => { node.textContent = count; node.style.display = count ? '' : 'none'; });
    if (window.__fitBarLabels) window.__fitBarLabels();
  }
  function layerFor(id, name) {
    const app = $('#' + id + ' .app');
    if (!app) return null;
    let layer = $(':scope > [' + name + ']', app);
    if (!layer) { layer = document.createElement('div'); layer.setAttribute(name, '1'); app.appendChild(layer); }
    return layer;
  }
  function inSight(app) {
    const bar = $('.doc-toolbar');
    const box = app.getBoundingClientRect();
    const top = Math.max(0, (bar ? Math.max(0, bar.getBoundingClientRect().bottom) : 0) - box.top);
    return { top: top, height: Math.max(320, window.innerHeight - Math.max(box.top, bar ? bar.getBoundingClientRect().bottom : 0)) };
  }
  function drawDialog(id) {
    const layer = layerFor(id, 'data-dialog');
    if (!layer) return;
    const app = layer.parentElement;
    const d = dialogs[id];
    if (!d && !layer.hasAttribute('data-at')) return;
    if (!d) { layer.innerHTML = ''; layer.removeAttribute('data-at'); app.classList.remove('modal-scrim'); app.style.minHeight = ''; return; }
    put(layer, dialogHtml(d));
    const box = layer.firstElementChild;
    app.classList.add('modal-scrim');
    if (!layer.hasAttribute('data-at')) { const sight = inSight(app); layer.setAttribute('data-at', sight.top + ' ' + sight.height); }
    const at = layer.getAttribute('data-at').split(' ').map(Number);
    box.style.top = at[0] + 24 + 'px';
    box.style.maxHeight = Math.max(at[1] - 48, 360) + 'px';
    app.style.minHeight = at[0] + box.offsetHeight + 48 + 'px';
    fitPeriods(id);
  }
  /* Free periods take two lines at most; a button shows the rest. */
  function fitPeriods(id) {
    const more = $('#' + id + ' [data-periods] [data-act="allperiods"]');
    if (!more) return;
    const list = $$('[data-period]', more.parentElement);
    list.forEach((one) => { one.hidden = false; });
    more.hidden = true;
    const middle = (node) => { const box = node.getBoundingClientRect(); return (box.top + box.bottom) / 2; };
    const under = (node, other) => middle(node) - middle(other) > 6;
    const second = list.find((one) => under(one, list[0]));
    if (!second || !under(list[list.length - 1], second)) return;
    more.hidden = false;
    let last = list.length;
    while (last > 1 && under(more, second)) { last -= 1; list[last].hidden = true; }
    more.textContent = '+' + (list.length - last) + ' more';
  }
  const anchorOf = (node) => node.getAttribute('data-k') ? '[data-k="' + CSS.escape(node.getAttribute('data-k')) + '"]' : '[data-act="' + node.getAttribute('data-act') + '"]' + (node.hasAttribute('data-pop') ? '[data-pop="' + node.getAttribute('data-pop') + '"]' : '');
  function drawPop(id) {
    const layer = layerFor(id, 'data-pop-box');
    if (!layer) return;
    const pop = pops[id];
    if (!pop) { layer.innerHTML = ''; return; }
    const app = layer.parentElement;
    const anchor = $(pop.anchor, app);
    if (!anchor) { delete pops[id]; layer.innerHTML = ''; return; }
    const wide = { filters: '24rem', bell: '24rem', cat: '16rem', calendar: 'auto' }[pop.kind] || '13rem';
    put(layer, '<div class="popover pop-' + pop.kind + '" role="' + (['filters', 'calendar', 'bell'].includes(pop.kind) ? 'group' : 'menu') + '" aria-label="' + ({ filters: 'Filters', calendar: 'Choose a date', bell: 'Notifications', cat: 'Categories' }[pop.kind] || 'Actions') + '" style="position:absolute;width:' + wide + ';max-width:calc(100% - 1rem)">' + popHtml(pop) + '</div>');
    const box = layer.firstElementChild;
    const outer = app.getBoundingClientRect();
    const from = anchor.getBoundingClientRect();
    const rightSide = ['booking', 'subject', 'target', 'bell'].includes(pop.kind);
    let left = (rightSide ? from.right - box.offsetWidth : from.left) - outer.left;
    left = Math.max(8, Math.min(left, app.clientWidth - box.offsetWidth - 8));
    let top = from.bottom - outer.top + 4;
    if (rightSide && pop.kind !== 'bell' && from.bottom + box.offsetHeight + 8 > window.innerHeight && from.top - box.offsetHeight - 8 > 60) top = from.top - outer.top - box.offsetHeight - 4;
    box.style.left = left + 'px';
    box.style.top = top + 'px';
  }
  function closePop() {
    const pop = pops[here];
    if (!pop) return;
    delete pops[here];
    drawPop(here);
    const anchor = $('#' + here + ' ' + pop.anchor);
    if (anchor) anchor.focus({ preventScroll: true });
  }

  /* ── The states drawn for reviewers, on the bar above a screen ───── */
  const forKind = (more) => newBooking(Object.assign({ target: 't1', days: '3', dayQ: dFull(5) }, more));
  const showDialog = (id, d) => { dialogs[id] = Object.assign({ back: id }, d); };
  const showPop = (id, pop) => { pops[id] = Object.assign({ host: id, month: 10 }, pop); };
  const STATES = {
    s1(key) {
      if (key === 'sources') { ui.settings = null; settingsNow().sources.Staff = false; ui.settings.shown = true; }
      else if (key === 'first' || (ui.settings && ui.settings.shown)) ui.settings = null;
    },
    s2(key) {
      if (key === 'conflicts') ui.onlyConflicts = true;
      if (key === 'noplanner') ui.planner = false;
      if (['empty', 'nosettings', 'loading', 'error'].includes(key)) ui.show = key;
      if (key === 'free') ui.free = { cat: 'c1', from: 5, len: 3, form: Object.assign(forKind({ kind: 'c1' }), { back: 's2' }) };
    },
    s3(key) {
      if (key === 'keyboard') showDialog('s3', moveStart('BK-1038'));
      if (key === 'changed') { booking('BK-1038').day = 4; ui.stale = true; }
      if (key === 'refused') { demo = snap(); booking('BK-1047').len = 1; saveDraft(); }
    },
    s4(key) {
      const d = { place: () => forKind({ subject: 'Dr Hanna Mazur' }), job: () => forKind({ kind: 'c1' }), warn: () => forKind({ subject: 'Dr Piotr Zaręba' }), block: () => forKind({ subject: 'Michał Sowa' }), later: () => forKind({ mode: 'later', kind: 'c1', neededQ: dFull(13) }), edit: () => editBooking('BK-1038'),
        fresh: () => newBooking(), fromgap: () => forKind({ subject: 'Dr Hanna Mazur' }), minutes: () => forKind({ subject: 'Dr Piotr Zaręba', unit: 'min', mins: '60', dayQ: dFull(10), time: '11:30' }), outside: () => forKind({ subject: 'Dr Piotr Zaręba', unit: 'min', mins: '60', dayQ: dFull(10), time: '17:30' }), unavail: () => forKind({ subject: 'Dr Piotr Zaręba', unit: 'min', mins: '30', dayQ: dFull(9), time: '13:00' }) }[key]();
      showDialog('s4', d);
    },
    s5(key) {
      ui.card = { planned: 'BK-1044', active: 'BK-1031', conflict: 'BK-1038', completed: 'BK-1029', noshow: 'BK-1041', cancelled: 'BK-1049', unavail: 'BK-1047', unavailnop: 'BK-1047', visit: 'BK-1073', removed: 'BK-1062' }[key];
      ui.cardFrom = 's2';
      ui.cardPlanner = key !== 'unavailnop';
      if (key === 'unavailnop') ui.planner = false;
      ui.marked = [ui.card];
      ui.start = 4;
    },
    s6(key) {
      ui.start = 4;
      if (key === 'visit') showDialog('s6', placeStart('BK-1056', { day: 9, subject: 'Kasia Lis', time: '14:00' }));
      else if (key === 'placed' || key === 'visitplaced') {
        demo = snap();
        const one = booking(key === 'placed' ? 'BK-1052' : 'BK-1056');
        Object.assign(one, key === 'placed' ? { subject: 'Theatre A', day: 6 } : { subject: 'Kasia Lis', day: 9, start: 840 });
        ui.marked = [one.id];
      } else showDialog('s6', placeStart('BK-1052', { day: 6, subject: 'Theatre A' }));
    },
    s7(key) { showDialog('s7', awayStart(key === 'range' ? { subject: 'Dr Anna Nowak', reason: 'Break', covers: 'range', fromQ: dFull(9), toQ: dFull(9) } : key === 'conflict' ? { subject: 'Kasia Lis', reason: 'Leave', fromQ: dFull(9), toQ: dFull(9) } : { subject: 'Theatre A', reason: 'Cleaning', fromQ: dFull(12), toQ: dFull(12) })); },
    s8(key) { listState('s8', key, { kind: 'booking', id: 'BK-1038', anchor: '[data-k="dots-BK-1038"]' }); },
    s9(key) { listState('s9', key, { kind: 'subject', id: 'Dr Hanna Mazur', anchor: '[data-k="dots-Dr\\ Hanna\\ Mazur"]' }); },
    s11(key) { if (key === 'staffoff' || key === 'noaccess') demo = snap(); if (key === 'staffoff') store.sources.Staff = false; if (key === 'noaccess') store.access = false; showDialog('s11', Object.assign(pickStart(), key === 'missing' ? { q: 'Marek Lis' } : {})); },
    s12(key) { if (key === 'new') showDialog('s12', { type: 'category', id: null, name: '', icon: 'user', colour: 'blue', mode: 'default' }); else if (key === 'edit') { const one = category('c4'); if (one) showDialog('s12', { type: 'category', id: one.id, name: one.name, icon: one.icon, colour: one.colour, mode: one.mode }); } else if (key === 'refused') setTimeout(() => ACT.deletecat({ id: 'c4' }), 0); else listState('s12', key); },
    s13(key) { if (key === 'edit') showDialog('s13', targetStart('t2')); else if (key === 'new') showDialog('s13', targetStart(null)); else if (key === 'refused') setTimeout(() => ACT.deletetarget({ id: 't1' }), 0); else listState('s13', key, { kind: 'target', id: 't1', anchor: '[data-k="dots-t1"]' }); },
    s14() { showPop('s14', { kind: 'bell', anchor: '.topbar [data-act="bell"]' }); },
    s15(key) { ui.viewer = key; ui.viewerCard = null; if (key !== 'timeline') ui.board = Object.assign(ui.board, { mode: key, day: 9 }); },
    s18(key) {
      if (key === 'week' || key === 'weekempty') { ui.board.mode = 'week'; if (key === 'weekempty') { ui.cat = ''; ui.board.subject = 'Dr Hanna Mazur'; } } else if (ui.board.mode === 'week') ui.board.mode = 'day';
      if (key === 'jump') showPop('s18', { kind: 'calendar', anchor: '[data-k="calendar"]' });
      if (key === 'move') { ui.board.day = 9; showDialog('s18', moveStart('BK-1061')); }
      if (key === 'emptycat') ui.cat = 'c7';
      if (key === 'error') ui.board.failed = true;
    }
  };
  function listState(id, key, menu) {
    ui.load[id] = ['loading', 'empty', 'error'].includes(key) ? key : null;
    if (key === 'filters') showPop(id, { kind: 'filters', anchor: '[data-k="filters"]' });
    if (key === 'actions' && menu) showPop(id, menu);
  }
  function arrive(id, key) {
    const leaving = here;
    if (demo) { restore(demo); demo = null; draft = null; }
    if (leaving === 's3' && draft) dropDraft();
    if (!HOMES[leaving] || leaving !== id) delete dialogs[leaving];
    delete dialogs[id];
    delete pops[leaving];
    delete pops[id];
    if (leaving !== id) { if (id !== 's2' && id !== 's3') ui.notice = null; if (id !== 's9') ui.added = null; if (leaving === 's1') ui.settings = null; }
    here = id;
    if (id === 's3') { ui.notice = null; ui.free = null; draft = { bookings: clone(store.bookings) }; }
    if (!keepFree) ui.free = null;
    if (!keepMark) ui.subjectMark = null;
    if (!byApp) {
      $$('.proto-toast').forEach((node) => node.remove());
      ui.show = '';
      ui.planner = true;
      ui.pair = null;
      ui.marked = [];
      ui.board.failed = false;
      if (id === 's2') { ui.onlyConflicts = false; ui.notice = null; }
      freeCache = {};
      if (HOMES[id] === 's9') delete ui.load.s9;
      if (STATES[id]) STATES[id](key);
    }
    draw();
    setTimeout(() => {
      if (here !== id) return;
      const layer = layerFor(id, 'data-dialog');
      if (layer && dialogs[id]) layer.removeAttribute('data-at');
      draw();
    }, 0);
  }
  document.addEventListener('om-prototype:state', (event) => arrive(event.detail.screenId, event.detail.state));

  /* ── Listening ───────────────────────────────────────────────────── */
  const commenting = () => document.body.classList.contains('proto-comment');
  const screenOf = (node) => { const screen = node.closest && node.closest('.screen'); return screen ? screen.id : null; };
  let swallow = false;
  document.addEventListener('click', (event) => {
    if (swallow) { swallow = false; event.preventDefault(); event.stopImmediatePropagation(); return; }
    if (commenting()) return;
    const inApp = event.target.closest && event.target.closest('.frame [data-goto]');
    if (inApp && here === 's3' && draft && changesNow().length && screenOf(inApp) === 's3') {
      event.preventDefault();
      event.stopImmediatePropagation();
      const to = inApp.getAttribute('data-goto');
      leaveDraft(() => go(to));
    }
  }, true);
  document.addEventListener('click', (event) => {
    if (commenting() || !event.target.closest || !event.target.isConnected) return;
    const id = screenOf(event.target);
    if (id && id !== here && $('#' + id + ' .frame').contains(event.target)) here = id;
    const node = event.target.closest('[data-act]');
    const box = event.target.closest('[data-pop-box]');
    if (pops[here] && !box && !event.target.closest('.screen-meta, .doc-toolbar') && !(node && ['pop', 'bell'].includes(node.getAttribute('data-act')))) { delete pops[here]; drawPop(here); }
    const d = dialogs[here];
    if (d && d.open && !event.target.closest('[data-combo-of="' + d.open + '"]') && !event.target.closest('[data-opens]')) { d.open = null; if (!node) drawDialog(here); }
    if (!node || !node.closest('.frame')) return;
    if (node.disabled || node.getAttribute('aria-disabled') === 'true') return;
    event.preventDefault();
    const name = node.getAttribute('data-act');
    if (box && !['month', 'setfilter', 'flipfilter', 'clearfilters', 'closepop', 'jump', 'setcat'].includes(name)) { delete pops[here]; drawPop(here); }
    if (!['pair', 'card', 'openvisit', 'showbooking', 'pop', 'bell', 'month'].includes(name) && !dialogs[here]) ui.marked = here === 's5' ? [ui.card] : [];
    ACT[name](Object.assign({}, node.dataset), node, event);
  });
  document.addEventListener('click', (event) => {
    if (!commenting() && event.target.closest && event.target.closest('#s1 .frame [data-goto="s1"][data-goto-state="saved"]')) setTimeout(() => say('Time zone saved.'), 0);
  });
  document.addEventListener('focusin', (event) => {
    if (quietFocus || commenting()) return;
    const opens = event.target.getAttribute && event.target.getAttribute('data-opens');
    const d = dialogs[here];
    if (!d || !event.target.closest('[data-dialog]')) return;
    const next = opens || (event.target.closest('[data-combo-of]') ? d.open : null);
    if (d.open !== next && next) { d.open = next; d.typing = null; drawDialog(here); }
  });
  document.addEventListener('mousedown', (event) => {
    const box = event.target.closest && event.target.closest('[data-opens]');
    const d = dialogs[here];
    if (box && d && document.activeElement === box && d.open !== box.getAttribute('data-opens')) { d.open = box.getAttribute('data-opens'); d.typing = null; drawDialog(here); }
  });
  document.addEventListener('input', (event) => {
    const node = event.target;
    if (!node.closest || !node.closest('.frame')) return;
    if (node.hasAttribute('data-list-search')) { filtersOf(node.getAttribute('data-list-search')).q = node.value; draw(); return; }
    if (node.tagName !== 'INPUT' || !node.hasAttribute('data-f') || !dialogs[here]) return;
    typed(dialogs[here], node.getAttribute('data-f'), node.value);
    drawDialog(here);
  });
  document.addEventListener('change', (event) => {
    const node = event.target;
    if (!node.closest || !node.closest('.frame')) return;
    if (node.hasAttribute('data-pick-subject')) { ui.board.subject = node.value; draw(); return; }
    if (node.hasAttribute('data-filter-key')) { const key = node.getAttribute('data-filter-key'); filtersOf(here)[key] = key === 'window' ? !!node.value : node.value; draw(); return; }
    if (node.hasAttribute('data-exception')) { settingsNow().rows[Number(node.getAttribute('data-exception'))][node.getAttribute('data-part')] = node.value; draw(); return; }
    if (node.hasAttribute('data-existing-cat')) { dialogs[here].cats[node.getAttribute('data-existing-cat')] = node.value; return; }
    if (node.hasAttribute('data-f') && dialogs[here] && (node.tagName === 'SELECT' || event.detail === 'calendar')) { typed(dialogs[here], node.getAttribute('data-f'), node.value); drawDialog(here); }
  });
  document.addEventListener('keydown', (event) => {
    if (commenting() || event.defaultPrevented) return;
    const inPanel = event.target.closest && event.target.closest('.anno-panel');
    if (inPanel) return;
    if (event.key === 'Escape') {
      if (window.__closeDatePicker && window.__closeDatePicker()) return;
      if (drag) { stopDrag(false); return; }
      if (pops[here]) { closePop(); return; }
      const d = dialogs[here];
      if (d && d.open) { d.open = null; drawDialog(here); return; }
      if (d) { closeDialog(); return; }
      const still = $('#' + here + ' [data-layer="modal"]:not(.is-off) .modal-foot .btn-outline');
      if (still) still.click();
      return;
    }
    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey) && dialogs[here]) { event.preventDefault(); if (window.__closeDatePicker) window.__closeDatePicker(); ACT.dialogyes(); return; }
    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) { const yes = $('#' + here + ' [data-layer="modal"]:not(.is-off) .modal-foot .btn-primary'); if (yes) { event.preventDefault(); yes.click(); } return; }
    if (event.key === 'Enter' && event.target.hasAttribute && event.target.hasAttribute('data-opens')) {
      const row = $('#' + here + ' [data-combo-of="' + event.target.getAttribute('data-opens') + '"] .picker-row');
      event.preventDefault();
      if (row) row.click();
      return;
    }
    if (event.key === 'ArrowDown' && pops[here] || event.key === 'ArrowUp' && pops[here]) {
      const list = $$('#' + here + ' [data-pop-box] .menu-item');
      if (list.length) { event.preventDefault(); const at = list.indexOf(document.activeElement) + (event.key === 'ArrowDown' ? 1 : -1); list[(at + list.length) % list.length].focus(); }
      return;
    }
    const node = event.target;
    if (event.key === 'Enter' && node.matches && node.matches('.cal-slot.can-drag')) { event.preventDefault(); ACT.move({ id: node.getAttribute('data-visit') }); return; }
    if ((event.key === 'Enter' || event.key === ' ') && node.hasAttribute && (node.hasAttribute('data-act') || node.hasAttribute('data-chip-toggle')) && !['BUTTON', 'A', 'INPUT', 'SELECT'].includes(node.tagName)) { event.preventDefault(); node.click(); }
  });
  window.addEventListener('resize', () => { drawPop(here); fitPeriods(here); });

  /* ── Dragging: on the Timeline after Edit, on Day and Week at any time ─
     Every drop on Day and Week is saved, so there a finger has to hold a booking
     first; a quick swipe scrolls the page. */
  const HOLD = 300;
  let drag = null;
  document.addEventListener('pointerdown', (event) => {
    if (event.button !== 0 || commenting() || !event.target.closest || drag) return;
    const id = screenOf(event.target);
    if (id !== here || dialogs[here]) return;
    if (event.target.closest('button')) return;
    const bar = event.target.closest('.tl-row.editing [data-bar]');
    const visit = event.target.closest('.cal-slot.can-drag');
    const item = event.target.closest('.unplaced-item.can-drag');
    const node = bar || visit || item;
    if (!node) return;
    const one = booking(node.getAttribute('data-bar') || node.getAttribute('data-visit') || node.getAttribute('data-unplaced'));
    if (!isOpen(one)) return;
    const box = node.getBoundingClientRect();
    let edge = null;
    if (bar && one.unit === 'days') { if (event.clientX - box.left < 8) edge = 'left'; else if (box.right - event.clientX < 8) edge = 'right'; }
    drag = { node: node, one: one, edge: edge, x: event.clientX, y: event.clientY, dy: event.clientY - box.top, moving: false, plan: null, words: node.innerHTML, grid: $('#' + here + ' [data-timeline], #' + here + ' [data-board]'), day: null };
    if (bar) drag.day = dayAt(event.clientX);
    if (event.pointerType === 'touch' && node.classList.contains('by-hold')) {
      drag.held = false;
      drag.timer = setTimeout(() => { drag.held = true; node.classList.add('is-held'); }, HOLD);
    }
  });
  function dayAt(x) {
    const cells = $$('.tl-head .tl-day', drag.grid);
    const index = cells.findIndex((cell) => x < cell.getBoundingClientRect().right);
    return ui.start + (index === -1 ? 6 : index);
  }
  function whereNow(event) {
    const one = drag.one;
    if (drag.grid.hasAttribute('data-timeline')) {
      const row = $$('.tl-row[data-subject]', drag.grid).find((other) => { const box = other.getBoundingClientRect(); return event.clientY >= box.top && event.clientY < box.bottom; });
      const box = drag.grid.getBoundingClientRect();
      if (event.clientX < box.left || event.clientX > box.right) return null;
      const day = dayAt(event.clientX);
      if (drag.edge) {
        const end = endOf(one);
        const from = drag.edge === 'left' ? Math.min(day, end) : one.day;
        const to = drag.edge === 'right' ? Math.max(day, one.day) : end;
        let len = 0;
        for (let at = from; at <= to; at += 1) if (!isFree(at)) len += 1;
        return { row: row, plan: planOf(one, { day: nextWork(from), len: Math.max(1, len) }) };
      }
      if (!row) return null;
      const next = drag.day === null ? day : one.day + day - drag.day;
      return { row: row, plan: planOf(one, { subject: row.getAttribute('data-subject'), day: one.unit === 'days' ? nextWork(next) : next, start: one.start }), needsTime: one.unit === 'min' && one.start === null };
    }
    const column = $$('.cal-col', drag.grid).find((other) => { const box = other.getBoundingClientRect(); return event.clientX >= box.left && event.clientX < box.right; });
    if (!column) return null;
    const box = column.getBoundingClientRect();
    if (event.clientY < box.top - 60 || event.clientY > box.bottom + 20) return null;
    const from = Number(drag.grid.getAttribute('data-from'));
    const to = Number(drag.grid.getAttribute('data-to'));
    const plan = planOf(one, { subject: column.getAttribute('data-subject'), day: Number(column.getAttribute('data-day')) });
    if (one.unit === 'min') {
      const top = event.clientY - (drag.node.classList.contains('cal-slot') ? drag.dy : 0);
      const raw = from + Math.round((top - box.top) / box.height * (to - from) / 15) * 15;
      plan.start = Math.max(from, Math.min(raw, to - Math.min(one.len, to - from)));
    } else plan.day = nextWork(plan.day);
    return { plan: plan };
  }
  document.addEventListener('pointermove', (event) => {
    if (!drag) return;
    if (!drag.moving) {
      if (Math.abs(event.clientX - drag.x) + Math.abs(event.clientY - drag.y) < 5) return;
      if (drag.held === false) { stopDrag(false); return; }
      drag.moving = true;
      document.body.classList.add('proto-dragging');
      drag.node.classList.add('is-dragged');
      drag.flag = document.createElement('div');
      drag.flag.className = 'drag-flag';
      document.body.appendChild(drag.flag);
    }
    event.preventDefault();
    const found = whereNow(event);
    drag.found = found;
    drag.node.style.transform = drag.edge ? '' : 'translate(' + (event.clientX - drag.x) + 'px,' + (event.clientY - drag.y) + 'px)';
    $$('.tl-day.drop', drag.grid).forEach((cell) => cell.classList.remove('drop'));
    $$('.drop-hint', drag.grid).forEach((row) => row.classList.remove('drop-hint'));
    let bad = null;
    let words = 'Nowhere to drop here';
    if (found) {
      const plan = found.plan;
      const wrongKind = drag.one.subject && subject(plan.subject).cat !== subject(drag.one.subject).cat;
      const out = !subject(plan.subject).inUse && plan.subject !== drag.one.subject;
      bad = wrongKind ? 'Only within ' + catOf(drag.one.subject).name : out ? plan.subject + ' is not in use' : null;
      found.refused = bad;
      const notice = bad || found.needsTime ? null : noticeOf(plan, drag.one.id);
      words = bad || (plan.subject + ', ' + (found.needsTime ? dLong(plan.day) : whenOf(plan)) + (notice ? '. ' + notice.text : ''));
      bad = bad || notice;
      if (found.row) {
        const row = drag.edge ? drag.node.closest('.tl-row') : found.row;
        row.classList.add('drop-hint');
        $$('[data-cell]', row).forEach((cell) => { const day = Number(cell.getAttribute('data-cell')); if (day >= plan.day && day <= endOf(plan)) cell.classList.add('drop'); });
      }
    }
    drag.flag.textContent = words;
    drag.flag.classList.toggle('is-bad', !!bad || !found);
    drag.flag.style.left = Math.min(event.clientX + 14, window.innerWidth - drag.flag.offsetWidth - 8) + 'px';
    drag.flag.style.top = event.clientY + 18 + 'px';
  });
  function stopDrag(drop) {
    const state = drag;
    drag = null;
    if (!state) return;
    clearTimeout(state.timer);
    state.node.classList.remove('is-held');
    document.body.classList.remove('proto-dragging');
    if (state.flag) state.flag.remove();
    if (!state.moving) return;
    swallow = true;
    setTimeout(() => { swallow = false; }, 0);
    const found = state.found;
    if (!drop || !found) { draw(); return; }
    if (found.refused) { draw(); say('Not moved: ' + found.refused.charAt(0).toLowerCase() + found.refused.slice(1) + '.', { warn: true }); return; }
    const one = state.one;
    if (found.needsTime) { draw(); openDialog(placeStart(one.id, { day: found.plan.day, subject: found.plan.subject })); return; }
    if (!moved(one, Object.assign({}, one, found.plan))) { draw(); return; }
    const notice = noticeOf(found.plan, one.id);
    if (notice && notice.kind === 'block') { draw(); say('Not moved: ' + notice.text + ', and ' + catOf(found.plan.subject).name + ' are set to Block. ' + (one.subject ? 'It is back on ' + one.subject + ', ' + whenOf(one) + '.' : 'It stays in Unplaced.'), { warn: true }); return; }
    if (draft) { Object.assign(one, found.plan); if (one.needed == null) one.needed = one.day; draw(); return; }
    ui.marked = [one.id];
    change(() => 'Moved to ' + one.subject + ', ' + whenOf(one) + (notice ? '. ' + notice.text : ''), () => { Object.assign(one, found.plan); if (one.needed == null) one.needed = one.day; }, { warn: !!notice });
  }
  document.addEventListener('pointerup', () => stopDrag(true));
  document.addEventListener('pointercancel', () => stopDrag(false));
  document.addEventListener('touchmove', (event) => { if (drag && drag.held) event.preventDefault(); }, { passive: false });
  document.addEventListener('contextmenu', (event) => { if (drag && drag.held !== undefined) event.preventDefault(); });
  document.addEventListener('dragstart', (event) => { if (event.target.closest && event.target.closest('.frame')) event.preventDefault(); }, true);

  /* First drawing: every screen as its first state shows it. */
  document.addEventListener('DOMContentLoaded', () => {
    $$('.screen').forEach((screen) => { if (HOMES[screen.id] || screen.id === 's14') { const first = stateOf(screen.id); here = screen.id; STATES[screen.id](first); drawScreen(screen.id); } });
    const current = $('.screen.is-current');
    here = current ? current.id : 's1';
    draw();
    let focused = document.body.classList.contains('proto-focus');
    new MutationObserver(() => {
      const now = document.body.classList.contains('proto-focus');
      if (now === focused) return;
      focused = now;
      draw();
    }).observe(document.body, { attributes: true, attributeFilter: ['class'] });
  });
})();
