const MINUTES_PER_HOUR = 60;
const MINUTES_PER_DAY = 24 * MINUTES_PER_HOUR;
const MINUTES_PER_MONTH = 30 * MINUTES_PER_DAY;

const formatUnit = (value, singular, plural) => `${value} ${value === 1 ? singular : plural}`;

const formatWatchTime = (totalMinutes = 0) => {
  const total = Math.max(0, Math.floor(Number(totalMinutes) || 0));

  const months = Math.floor(total / MINUTES_PER_MONTH);
  let remaining = total % MINUTES_PER_MONTH;

  const days = Math.floor(remaining / MINUTES_PER_DAY);
  remaining %= MINUTES_PER_DAY;

  const hours = Math.floor(remaining / MINUTES_PER_HOUR);
  const minutes = remaining % MINUTES_PER_HOUR;

  const parts = [];
  if (months > 0) parts.push(formatUnit(months, 'month', 'months'));
  if (days > 0) parts.push(formatUnit(days, 'day', 'days'));
  if (hours > 0) parts.push(formatUnit(hours, 'hour', 'hours'));
  if (minutes > 0 || parts.length === 0) parts.push(formatUnit(minutes, 'min', 'mins'));

  return {
    totalMinutes: total,
    months,
    days,
    hours,
    minutes,
    label: parts.join(' '),
  };
};

module.exports = { formatWatchTime };
