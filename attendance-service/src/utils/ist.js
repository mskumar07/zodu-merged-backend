// Calendar days are kept in India time (Asia/Kolkata), whatever zone the server runs in.

/** Today's date in India as "YYYY-MM-DD". */
const istToday = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });

const CLOCK_FORMAT = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Kolkata', weekday: 'short', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});

/**
 * A moment on the India clock: { date: "YYYY-MM-DD", weekday: "mon".."sun", minutes: minutes since midnight }.
 * What the attendance rules compare against (weekly off by weekday, late by minutes into the day).
 */
function istClock(date = new Date()) {
  const p = Object.fromEntries(CLOCK_FORMAT.formatToParts(date).map((x) => [x.type, x.value]));
  return {
    date: `${p.year}-${p.month}-${p.day}`,
    weekday: p.weekday.toLowerCase().slice(0, 3),
    minutes: Number(p.hour) * 60 + Number(p.minute),
  };
}

module.exports = { istToday, istClock };
