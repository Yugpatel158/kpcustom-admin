const BUSINESS_NAME = 'KPCustom Detailing Studio';

// Tokens kept fully upper-case inside car names (brands, trims, fuel types).
const VEHICLE_UPPER_TOKENS = new Set([
  'BMW', 'MG', 'VW', 'BYD', 'AMG', 'GT', 'GTI', 'RS', 'SUV', 'MUV', 'XUV', 'WRV', 'BRV', 'CRV', 'HRV',
  'VXI', 'ZXI', 'LXI', 'SX', 'EX', 'GX', 'VX', 'ZX', 'LX', 'GLS', 'AMT', 'CVT', 'DCT', 'CNG', 'EV',
  'AT', 'MT', 'HSE', 'TDI', 'TSI', 'TFSI', 'GLA', 'GLC', 'GLE', 'CLA', 'XL', 'XLI',
]);

function cleanText(val) {
  return String(val ?? '').replace(/\s+/g, ' ').trim();
}

function capitalizeWord(part, { vehicle = false } = {}) {
  if (!/[a-z]/i.test(part)) return part;
  if (vehicle) {
    if (/^i\d{2}$/i.test(part)) return `i${part.slice(1)}`; // Hyundai i10 / i20
    if (/\d/.test(part)) return part.toUpperCase(); // X5, A4, 3008
    if (VEHICLE_UPPER_TOKENS.has(part.toUpperCase())) return part.toUpperCase();
  }
  // Keep deliberate mixed case such as "McLaren" or "DeSouza".
  if (/[a-z]/.test(part) && /[A-Z]/.test(part.slice(1))) {
    return part.charAt(0).toUpperCase() + part.slice(1);
  }
  return part.charAt(0).toUpperCase() + part.slice(1).toLowerCase();
}

function titleCase(val, opts) {
  const s = cleanText(val);
  if (!s) return '';
  return s
    .split(' ')
    .map((word) =>
      word
        .split(/([-'.\/])/)
        .map((part) => capitalizeWord(part, opts))
        .join('')
    )
    .join(' ');
}

function formatCustomerName(name) {
  return titleCase(name);
}

function formatCarName(vehicle) {
  return titleCase(vehicle, { vehicle: true });
}

// "gj01ab1234" -> "GJ 01 AB 1234", "22bh1234ab" -> "22 BH 1234 AB"; anything else is upper-cased as typed.
function formatCarNumber(plate) {
  const raw = cleanText(plate).toUpperCase();
  if (!raw) return '';
  const compact = raw.replace(/[\s.-]/g, '');
  const std = compact.match(/^([A-Z]{2})(\d{1,2})([A-Z]{0,3})(\d{1,4})$/);
  if (std) {
    const [, state, district, series, num] = std;
    return [state, district.padStart(2, '0'), series, num.padStart(4, '0')].filter(Boolean).join(' ');
  }
  const bh = compact.match(/^(\d{2})BH(\d{4})([A-Z]{1,2})$/);
  if (bh) return `${bh[1]} BH ${bh[2]} ${bh[3]}`;
  return raw;
}

function formatDisplayDate(iso) {
  return new Intl.DateTimeFormat('en-IN', {
    timeZone: 'UTC',
    day: '2-digit',
    month: 'short',
    year: 'numeric',
  }).format(new Date(iso + 'T00:00:00Z'));
}

function shiftDaysIso(isoDate, offsetDays) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(isoDate || ''))) return '';
  const d = new Date(`${isoDate}T00:00:00Z`);
  if (!Number.isFinite(d.getTime())) return '';
  d.setUTCDate(d.getUTCDate() + offsetDays);
  return d.toISOString().slice(0, 10);
}

/**
 * Date a maintenance reminder should be queued for: 7 days before the visit.
 * If that day has already passed but the visit is still upcoming, send it today.
 * Returns '' when the visit date itself is already in the past (no stale reminders).
 */
function reminderQueueDate(maintenanceDueIso, todayIso) {
  const sendOn = shiftDaysIso(maintenanceDueIso, -7);
  if (!sendOn) return '';
  if (todayIso && maintenanceDueIso < todayIso) return '';
  return todayIso && sendOn < todayIso ? todayIso : sendOn;
}

function greeting(name) {
  const n = formatCustomerName(name);
  return n ? `Hello ${n},` : 'Hello,';
}

function carLines(vehicle, plate) {
  const lines = [];
  const car = formatCarName(vehicle);
  const number = formatCarNumber(plate);
  if (car) lines.push(`• *Car:* ${car}`);
  if (number) lines.push(`• *Car Number:* ${number}`);
  return lines;
}

function carPhrase(vehicle, plate) {
  const car = formatCarName(vehicle);
  const number = formatCarNumber(plate);
  if (car && number) return `your ${car} (${number})`;
  if (car) return `your ${car}`;
  if (number) return `your car (${number})`;
  return 'your car';
}

function signOff() {
  return [`Warm regards,`, `*Team ${BUSINESS_NAME}*`];
}

// NOTE: the title "Annual Maintenance Reminder" is matched elsewhere — keep it.
function buildReminderText({ name, vehicle, plate, serviceLabel, years, yearNum, due }) {
  const lines = [
    `*${BUSINESS_NAME} — Annual Maintenance Reminder*`,
    ``,
    greeting(name),
    ``,
    `This is a friendly reminder that the *Annual Maintenance Service* for ${carPhrase(vehicle, plate)} is due on *${formatDisplayDate(due)}*.`,
    ``,
    ...carLines(vehicle, plate),
  ];
  if (serviceLabel) lines.push(`• *Service:* ${serviceLabel}`);
  lines.push(
    `• *Annual Maintenance Visit:* Year ${yearNum} of ${years}`,
    `• *Due Date:* ${formatDisplayDate(due)}`,
    ``,
    `Please reply to this message or call us to book your annual maintenance service slot.`,
    ``,
    `Thank you for choosing *${BUSINESS_NAME}*!`,
    ``,
    ...signOff()
  );
  return lines.join('\n');
}

// NOTE: titles "Service Completion & Care Summary" / "One-Time Service Summary" are matched elsewhere — keep them.
function buildWelcomeText({ name, vehicle, plate, serviceLabel, date, years, note, endDate, firstDue }) {
  const startLabel = formatDisplayDate(date);
  if (!years) {
    const lines = [
      `*${BUSINESS_NAME} — One-Time Service Summary*`,
      ``,
      greeting(name),
      ``,
      `Your one-time *${serviceLabel}* service for ${carPhrase(vehicle, plate)} is complete.`,
      ``,
      ...carLines(vehicle, plate),
      `• *Service:* ${serviceLabel}`,
      `• *Completion Date:* ${startLabel}`,
    ];
    if (note) lines.push(`• *Studio Note:* ${note}`);
    lines.push(``, `Thank you for choosing *${BUSINESS_NAME}*!`, ``, ...signOff());
    return lines.join('\n');
  }

  const lines = [
    `*${BUSINESS_NAME} — Service Completion & Care Summary*`,
    ``,
    greeting(name),
    ``,
    `The detailing service for ${carPhrase(vehicle, plate)} is now complete. Here are your service & annual maintenance details:`,
    ``,
    ...carLines(vehicle, plate),
    `• *Service:* ${serviceLabel}`,
    `• *Completion Date:* ${startLabel}`,
    `• *Annual Maintenance Plan:* ${years} Year${years === 1 ? '' : 's'} (${years} annual maintenance service${years === 1 ? '' : 's'})`,
    `• *Coverage Period:* ${startLabel} to ${formatDisplayDate(endDate)}`,
    `• *First Annual Maintenance Due:* ${formatDisplayDate(firstDue)}`,
  ];
  if (note) lines.push(`• *Studio Note:* ${note}`);
  lines.push(
    ``,
    `We will send you a reminder 7 days before each annual maintenance service.`,
    ``,
    `Thank you for choosing *${BUSINESS_NAME}* and trusting us with your car.`,
    ``,
    ...signOff()
  );
  return lines.join('\n');
}

module.exports = {
  BUSINESS_NAME,
  cleanText,
  formatCustomerName,
  formatCarName,
  formatCarNumber,
  formatDisplayDate,
  shiftDaysIso,
  reminderQueueDate,
  greeting,
  carLines,
  carPhrase,
  signOff,
  buildReminderText,
  buildWelcomeText,
};
